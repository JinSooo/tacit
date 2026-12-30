import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { HubDB } from "../db.ts";
import { receiptTransaction, receiptWritten } from "../history-durability.ts";
import { DEFAULT_LAN_PORT } from "../hub-json.ts";
import { auditSecurity } from "../security-audit.ts";
import { base64url, WireError } from "./envelope.ts";
import { allocateDeviceID } from "./store.ts";

type Identity = { hubID: string; publicKey: Buffer };
interface Pending {
  session: string; expires: number; hubID: string; pk: string; addrs: string[];
  peer?: { key: Buffer; commitment: Buffer; challenge: string; started: number; code?: string; approved?: boolean; device?: string };
}

// Only offer local Wi-Fi or Ethernet candidates. The regular phone pairing
// list may include overlay networks that a standalone watch cannot reach.
export function watchAddresses(interfaces: Record<string, readonly { address: string; internal: boolean }[] | undefined> = networkInterfaces()) {
  const addresses = new Set<string>();
  for (const [name, items] of Object.entries(interfaces)) {
    if (/^(?:utun|tun|tap|ppp|wg|ipsec|awdl|llw|bridge|veth|vmnet|vbox|gif|stf)|vpn|tunnel|tailscale|wireguard|zerotier|virtual|hyper-v/i.test(name)) continue;
    for (const item of items ?? []) {
      if (item.internal || !isIPv4(item.address)) continue;
      const [a, b] = item.address.split(".").map(Number);
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) addresses.add(item.address);
    }
  }
  return [...addresses];
}

const mismatch = () => new WireError(409, "请重新连接手表");
const digest = (value: string) => createHash("sha256").update(value, "ascii").digest();

/** An in-person comparison, never a short password accepted over the network.
 * Only the desktop can open this window. Both ends commit to one transcript:
 * a fresh key + random commitment from the watch, then a fresh challenge from
 * the computer. The watch reveals its nonce only inside the HPKE channel.
 * Retries reuse the same challenge; no negotiation state survives a restart. */
export class WatchPairing {
  private pending?: Pending;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly sql: HubDB["db"], private readonly now: () => number,
    private readonly changed: () => void) {}

  private live() {
    const p = this.pending;
    // If the watch went to sleep between the two discovery messages,
    // never hold the invitation for its full ten minutes.
    if (p?.peer && !p.peer.code && this.now() - p.peer.started >= 30_000) p.peer = undefined;
    return p && p.expires > this.now() ? p : undefined;
  }

  get active() { return !!this.live(); }

  stop() {
    clearTimeout(this.timer);
    this.pending = undefined;
  }

  create(identity: Identity, addresses: string[]) {
    const addrs = addresses.map(address => address.replace(new RegExp(":" + DEFAULT_LAN_PORT + "$"), ""));
    if (!addrs.length) throw new WireError(409, "请先连接局域网");
    this.stop();
    const session = randomBytes(16).toString("base64url");
    const ttl = 10 * 60_000;
    this.pending = { session, hubID: identity.hubID, pk: identity.publicKey.toString("base64url"), addrs,
      expires: this.now() + ttl };
    this.timer = setTimeout(() => { this.stop(); this.changed(); }, ttl);
    this.timer.unref();
    auditSecurity(this.sql, "pair.create", { ok: true, code: "watch", now: this.now() });
    return this.status();
  }

  hello(identity: Identity) {
    const p = this.live();
    if (!p || p.hubID !== identity.hubID || p.peer?.device) return;
    return { session: p.session, pk: p.pk };
  }

  status() {
    const p = this.live();
    if (!p) return { state: "idle" };
    const common = { session: p.session, expires_at: new Date(p.expires).toISOString(), addrs: p.addrs };
    if (p.peer?.device) {
      if (!this.registered(p.peer.device, p.peer.key)) return { state: "idle" };
      return { ...common, state: "paired", device_id: p.peer.device };
    }
    if (p.peer?.code) return { ...common, state: p.peer.approved ? "approved" : "verify", code: p.peer.code };
    return { ...common, state: "waiting" };
  }

  approve(input: Record<string, unknown>) {
    const p = this.live();
    if (!p || input.session !== p.session || !p.peer?.code || input.code !== p.peer.code) throw mismatch();
    p.peer.approved = true;
    return this.status();
  }

  cancel(input: Record<string, unknown>) {
    const p = this.live();
    if (p && p.session === input.session && !p.peer?.device) { this.stop(); this.changed(); }
    return { ok: true };
  }

  private registered(device: string, key: Buffer) {
    return this.sql.prepare("SELECT 1 FROM devices WHERE id=? AND public_key=? AND platform='watch' AND role='collect'")
      .get(device, key);
  }

  // Called only after validating the envelope, nonce, expiry and hub identity.
  exchange(op: string, body: Record<string, unknown>, key: Buffer, hubID: string) {
    const p = this.live();
    if (!p || p.hubID !== hubID || body.session !== p.session) throw mismatch();
    if (op === "watch.begin") {
      const commitment = base64url(body.commitment, 32);
      if (!commitment) throw mismatch();
      p.peer ??= { key, commitment, challenge: randomBytes(32).toString("base64url"), started: this.now() };
      if (!key.equals(p.peer.key) || !commitment.equals(p.peer.commitment)) throw mismatch();
      return { challenge: p.peer.challenge };
    }
    const peer = p.peer;
    const salt = body.salt;
    if (!peer || !key.equals(peer.key) || body.challenge !== peer.challenge ||
        typeof salt !== "string" || !base64url(salt, 32) || !timingSafeEqual(digest(salt), peer.commitment)) throw mismatch();
    if (op === "watch.cancel") {
      if (peer.device) throw mismatch();
      p.peer = undefined;
      return { state: "cancelled" };
    }
    if (op === "watch.prove") {
      // All fields are fixed-width, canonical base64url. Only display the result locally.
      const proof = ["tacit-watch-v1", p.session, p.pk, key.toString("base64url"), peer.challenge, salt].join("/");
      peer.code = String(digest(proof).readUInt32BE(0) % 100_000_000).padStart(8, "0");
      return { state: peer.approved ? "approved" : "verify" };
    }
    if (op !== "watch.finish" || !peer.code) throw mismatch();
    if (!peer.approved) return { state: "verify" };
    if (!peer.device) {
      const now = this.now(), at = new Date(now).toISOString();
      const id = receiptTransaction(this.sql, () => {
        if (this.sql.prepare("SELECT 1 FROM devices WHERE public_key=?").get(key)) throw mismatch();
        const device = allocateDeviceID(this.sql, "watch");
        this.sql.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,'watch',?,?,?,'collect')")
          .run(device, "Apple Watch", key, at, at);
        auditSecurity(this.sql, "pair.complete", { actor: device, target: device, code: "watch", now });
        receiptWritten(this.sql);
        return device;
      });
      peer.device = id;
    }
    if (!this.registered(peer.device, key)) throw mismatch();
    return { state: "paired", device_id: peer.device, hub_id: hubID };
  }
}
