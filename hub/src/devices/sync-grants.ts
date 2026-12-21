import { createHash, randomBytes } from "node:crypto";
import type { HubDB } from "../db.ts";
import { clockWindowMs } from "./envelope.ts";
import { projectionHead } from "./projection-store.ts";
import { dayMs, type Space } from "./relay-store.ts";

type Member = {
  device: string; box: string; token_id: string; platform: string; public_key: Buffer; role_revision: number;
};
type State = { epoch: number; fingerprint?: string; expires?: number };
const stateKey = (space: string) => "sync_grants:" + space;
// Even a slow recipient must see at most seven days left on a fresh grant.
export const syncGrantLifetimeMs = 7 * dayMs - clockWindowMs;

/** Only the hub decides who can seal or open a copy. Its encrypted store
 * records consent separately for each space, never inferred from the URL. */
export class SyncGrants {
  constructor(private readonly sql: HubDB["db"], private readonly now: () => number,
              private readonly seal: (key: Buffer, id: string, payload: object) => Promise<object>,
              private readonly publish: (space: Space, data: object) => Promise<void>) {}

  private read(space: string): State | undefined {
    const row = this.sql.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?").get(stateKey(space));
    return row && JSON.parse(row.v);
  }

  private write(space: string, state: State) {
    this.sql.prepare("INSERT INTO distill_state(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(stateKey(space), JSON.stringify(state));
  }

  enabled(space: string) { return !!this.read(space); }

  forget(space: string) { this.sql.prepare("DELETE FROM distill_state WHERE k=?").run(stateKey(space)); }

  private plan(space: Space, retire: boolean) {
    const members = retire ? [] : this.sql.prepare<[string, string], Member>(`
      SELECT d.id device,b.down box,b.token_id,d.platform,d.public_key,d.role_revision
      FROM relay_mailboxes b JOIN devices d ON d.id=b.device
      WHERE b.space=? AND b.state=? AND b.token_id IS NOT NULL AND d.local_only=0 AND
       ((d.platform='android' AND d.role IN ('collect','view')) OR (d.platform IN ('mac','windows') AND d.role='admin'))
      ORDER BY d.id`).all(space.space, space.state === "staging" ? "staging" : "active");
    const { epoch, urgent } = projectionHead(this.sql);
    // A withdrawal, reset, role change or membership change invalidates
    // the entire temporary layer. There is no permanent second history.
    const fingerprint = createHash("sha256").update(JSON.stringify([retire, epoch, urgent, members])).digest("hex");
    return { members, fingerprint };
  }

  /** Called on the serialized relay queue. Persist a new epoch BEFORE the
   * network write so a lost response cannot accidentally reuse it. */
  async refresh(space: Space, action: "enable" | "refresh" | "retire" = "refresh") {
    const last = this.read(space.space);
    if (!last && action !== "enable") return;
    const { members, fingerprint } = this.plan(space, action === "retire");
    if (last?.fingerprint === fingerprint && (last.expires ?? 0) > this.now() + dayMs) return;
    const epoch = (last?.epoch ?? 0) + 1, generation = randomBytes(16).toString("base64url");
    const expires = this.now() + syncGrantLifetimeMs;
    this.write(space.space, { epoch });
    const grants = [];
    for (const member of members) {
      const { device, box, token_id, platform, public_key } = member;
      const send = platform === "android";
      const peers = members.filter(m => (m.platform === "android") !== send)
        .map(m => ({ device: m.device, box: m.box, key: m.public_key.toString("base64url") }));
      const grant = await this.seal(public_key, generation, {
        kind: "sync.grant", space: space.space, epoch, generation, device, box, expires, peers,
      });
      grants.push({ box, token_id, send, grant });
    }
    await this.publish(space, { epoch, generation, expires, members: grants });
    this.write(space.space, { epoch, fingerprint, expires });
    // Permissions may have changed in another connection during signing or I/O.
    if (action !== "retire" && this.plan(space, false).fingerprint !== fingerprint) await this.refresh(space);
  }
}
