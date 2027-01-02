import { hasLineCorrection } from "../conversation-line-correction.ts";
import type { DriveInbox } from "../drive-inbox.ts";
import { acceptPhoneReport, type LibraryReport, type PhoneBackupReport } from "../backup-coverage.ts";
import { DirectPulls } from "./direct-pulls.ts";
import { WatchPairing, watchAddresses } from "./watch-pairing.ts";
import { WatchInbox } from "./watch-inbox.ts";
import type { WatchWorker } from "./watch-worker.ts";
import { flushPendingReceipts, receiptTransaction, receiptWritten } from "../history-durability.ts";
import { writeShared } from "./shared-write.ts";
import { SegmentDeleteSync, type SegmentDeleteOptions } from "./segment-delete-sync.ts";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { AgentReads } from "../agent.ts";
import { agentOperation } from "../agent-device.ts";
import { AudioStore } from "../audio.ts";
import { linkedAudioProof } from "../linked-audio-proof.ts";
import { conversationRelistenMembers, conversationsIn, saveSummary, selfSummarizingDevices, setSelfSummarizing, storedSummary, SUMMARY_MAX_POINTS } from "../conversations.ts";
import { relistenCapability, relistenMembersOp, relistenSetOp, setConversationRelisten } from "../conversation-relisten.ts";
import { ingestLocalAudio } from "../record-sources.ts";
import { ingestStatus } from "../db.ts";
import { deviceKnownTerms, localTranscriptionTerms } from "../distill/known-terms.ts";
import type { HubDB } from "../db.ts";
import { InputError } from "../input-error.ts";
import { setParticipantAlias } from "../conversation-participant-alias-write.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { logFailure } from "../diagnostics.ts";
import { readGeneral } from "../general-settings.ts";
import { deviceKeychain, relayKeychain, type DeviceKeyStorage, type RelayKeyStorage } from "../keys.ts";
import { base64url, deviceID, identityFromRaw, invalidEnvelope, object,
  openRequest, readEnvelope, responseSealer, suite, unpaired, validateRequest, WireError } from "./envelope.ts";
import { allocateDeviceID, deviceAccess, deviceList, enrollRemoteAgent, registerLocalDevices, registerLocalWindowsDevice, removeDevice, renameDevice, updateDeviceRole } from "./store.ts";
import { acknowledgeDeviceChanges, androidAudioOwners, enqueueRepairedAndroidDeletions, enqueueSummaryExclusions, ownedSummaryExclusions,
  registerAndroidPairingProof, verifyAndroidPairingProof } from "./summary-exclusions.ts";
import { QuoteMarks, quoteMarkWrite } from "../quote-marks.ts";
import { historyImportOps, auditOp, devicePermissionDenied, freshRecordReads, isPairingRole, operationAccess, projectionReads, projectionRoles, type DeviceRole, type PairingRole } from "./permissions.ts";
import { historyImport } from "./history-import.ts";
import { auditSecurity, remoteDeleteLimit, reserveRemoteDelete } from "../security-audit.ts";
import { correctTimelineSegment, deleteTimelineSegment } from "../timeline.ts";
import { DistillStore } from "../distill/store.ts";
import { DistillRequests } from "../distill/requests.ts";
import { organizeNowCooldown } from "../distill/cooldown.ts";
import { excludeTimelineSegment } from "../distill/segment-exclusion.ts";
import { RelayService } from "./relay.ts";
import { Projection, type ThreadVisibility } from "./projection.ts";
import { refreshHistoricalDraftDays, refreshHistoricalDraftsAfterZoneSwitch } from "./historical-drafts.ts";
import { directProjectionBytes, flushProjectionDraft, historicalDraftDate, projectionHead, relayProjectionBytes, touchProjectionDay } from "./projection-store.ts";
import { localDateString, localDayStart, localDayStartAt } from "../local-date.ts";
import { viewerOperation, viewerOperationNeedsRelayLock, type ViewerActor, type ViewerOperation } from "./viewer-operations.ts";
import { hubStatus } from "../status.ts";
import { dayMs, type RelayConfig, type RelayRequest } from "./relay-store.ts";
import { currentOperation, inOperation, OperationLog, type OperationContext } from "../operation-log.ts";
import { recentOperationCapabilities } from "../recent-operation-events.ts";
import { journalPublisher, publishOperations, startUploadBatch, takeOperationContext } from "./operation-publisher.ts";

import { httpOrigin } from "./http-origin.ts";
import { pairReceiptKey, pairRequestHash, prunePairReceipts, recoverPairReceipt, savePairReceipt } from "./pair-receipt.ts";

/** Everything another process (the device CLI) can change that the running service must react to. */
export function deviceState(sql: HubDB["db"]) {
  return JSON.stringify([
    sql.prepare("SELECT id,role,role_revision,local_only,projection_reset FROM devices ORDER BY id").all(),
    sql.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?").get(inviteKey)?.v ?? null,
    sql.prepare("SELECT space,url,state,retire_at FROM relay_spaces ORDER BY space").all(),
    sql.prepare("SELECT space,up,device,state,expires_at FROM relay_mailboxes ORDER BY space,up").all(),
  ]);
}

const invitationMs = 10 * 60_000;
/** Same interval as the Mac and Windows windows (TimelineCatchUp). */
const timelineCatchUpInterval = 30 * 60_000;
const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const identityKey = "device_hub_id";
const inviteKey = "device_pairing_invite";
type Identity = Awaited<ReturnType<typeof identityFromRaw>>;
type Invitation = { code: Buffer; expires: number; relay: RelayConfig | null; role: PairingRole };
type EventSocket = { local?: boolean; lastSeq?: number; device?: string; revision?: number; authenticating?: boolean; timer?: ReturnType<typeof setTimeout> };
type Result = { status: number; body: object };
// Replies for these operations never enter the persistent relay receipts.
const uncachedReads = new Set(["settings.copy", "runtime.call", "audio.sample.get", "operations.trace", "operations.list", "diagnostic.case.get"]);
const historyWithdrawalReads = new Set(["history.import.changes", "history.import.verify", relistenMembersOp]);
const ok = (body: object): Result => ({ status: 200, body });
const fail = (status: number, error: string): Result => ({ status, body: { error } });

class RemoteDeleteLimited extends WireError {
  constructor(readonly count: number) { super(429, remoteDeleteLimit); }
}

function json(result: Result) {
  return Response.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
}
function computerName() {
  if (process.platform === "darwin") {
    const result = spawnSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
      encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    if (result.stdout?.trim()) return result.stdout.trim();
  }
  return hostname();
}

function ipv4() {
  return Object.values(networkInterfaces()).flatMap(interfaces =>
    (interfaces ?? []).filter(item => item.family === "IPv4" && !item.internal).map(item => item.address));
}
function cursorOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new InputError("cursor 必须是非负整数");
  return value;
}

export interface DeviceDeps {
  watchWorker?: WatchWorker;
  segmentDelete?: Pick<SegmentDeleteOptions, "keys" | "planKey">;
  onCommitted?: (seq: number) => void;
  /** Explicit scene injection for isolated synthetic recordings only. */
  segmentDeleteTestOnly?: SegmentDeleteOptions;
  keys?: DeviceKeyStorage;
  relayKeys?: RelayKeyStorage;
  defaultSyncURL?: string;
  now?: () => number;
  name?: string;
  addresses?: () => string[];
  /** server 模式下设备端口始终监听，不在无设备时关闭，绑定失败直接抛出。 */
  alwaysListen?: boolean;
  /** status.get 设备操作回调，提供与 GET /v1/status 一致的状态快照。 */
  getStatus?: (role: DeviceRole) => object;
  backupReport?: () => LibraryReport | undefined;
  driveInbox?: DriveInbox;
}

export class DeviceService {
  private readonly directPulls: DirectPulls;
  private readonly watchPairing: WatchPairing;
  private readonly watchInbox: WatchInbox;
  private expiry?: ReturnType<typeof setTimeout>;
  private retry?: ReturnType<typeof setTimeout>;
  private listener?: Bun.Server<EventSocket>;
  private projectionTimer?: ReturnType<typeof setInterval>;
  private devicePoll?: ReturnType<typeof setInterval>;
  private projectionSeen?: ReturnType<typeof projectionHead>;
  private readonly subscribers = new Set<Bun.ServerWebSocket<EventSocket>>();
  private identity?: Promise<Identity | null>;
  private creatingIdentity?: Promise<Identity>;
  private stopped = false;
  // This describes the most recent direct observation in this process. A
  // restart, permission revision, disconnect or missing report means unknown.
  private readonly phoneBackups = new Map<string, { revision: number; report: PhoneBackupReport }>();
  private readonly phoneVersions = new Map<string, boolean>();
  private restartAfterRelayReply?: () => void;
  private viewerStatus?: (sourceDevice: string) => ReturnType<typeof hubStatus>;
  private viewerHandler?: (route: ViewerOperation, actor: ViewerActor) => Promise<Response>;
  readonly relay: RelayService;
  private readonly audio: AudioStore;
  readonly segmentDelete?: SegmentDeleteSync;
  private readonly clock: () => number;
  private readonly keys: DeviceKeyStorage;
  /** When each device last asked to catch up today; in memory, so a restart only allows one early repeat. */
  private readonly catchUps = new Map<string, number>();

  constructor(private readonly hub: HubDB, private readonly port: number, private readonly deps: DeviceDeps = {}) {
    this.directPulls = new DirectPulls(hub.db);
    this.audio = new AudioStore(hub);
    this.clock = deps.now ?? Date.now;
    this.watchPairing = new WatchPairing(hub.db, this.clock, () => this.reconcile());
    this.watchInbox = new WatchInbox(hub, this.audio, this.clock, deps.watchWorker);
    this.keys = deps.keys ?? deviceKeychain;
    const cut = deps.segmentDeleteTestOnly ?? deps.segmentDelete;
    if (cut) this.segmentDelete = new SegmentDeleteSync(hub, cut, this.clock, deps.onCommitted);
    this.relay = new RelayService(hub, deps.relayKeys ?? relayKeychain, this.clock,
      (request, context) => this.receive(request, context),
      async (publicKey, id, payload) => {
        const identity = await this.activeIdentity();
        if (!identity) throw unpaired();
        const seal = await responseSealer(identity.keys, await suite.kem.deserializePublicKey(publicKey), id);
        return await seal(payload);
      }, id => this.phoneVersions.get(id) === true, deps.defaultSyncURL);
  }

  setViewerHandlers(handler: NonNullable<DeviceService["viewerHandler"]>, status: (sourceDevice: string) => ReturnType<typeof hubStatus>, restart?: () => void) {
    this.viewerHandler = handler;
    this.viewerStatus = status;
    this.restartAfterRelayReply = restart;
  }

  get open() { return this.listener !== undefined; }
  get lanPort() { return this.listener?.port ?? this.port; }
  private get sql() { return this.hub.db; }
  private get name() { return this.deps.name ?? computerName(); }
  private get addresses() { return [...new Set((this.deps.addresses ?? ipv4)())].map(ip => `${ip}:${this.lanPort}`); }

  private loadStoredInvite(): Invitation | null {
    const row = this.sql.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?").get(inviteKey);
    if (!row) return null;
    try {
      const parsed = object(JSON.parse(row.v));
      const code = base64url(parsed?.code, 16);
      const expires = parsed?.expires;
      const role = parsed?.role;
      if (!code || typeof expires !== "number" || !Number.isFinite(expires) || !isPairingRole(role)) return null;
      const relay = parsed?.relay === null || parsed?.relay === undefined ? null : parsed.relay as RelayConfig;
      return { code, expires, relay, role };
    } catch { return null; }
  }

  private currentInvite(now = this.clock()): Invitation | null {
    const stored = this.loadStoredInvite();
    return stored && stored.expires > now ? stored : null;
  }

  start() {
    if (this.deps.alwaysListen) this.listen();
    else this.reconcile();
    this.relay.start();
    this.reconcileProjectionEvents();
    // The local device CLI writes through another connection. data_version also moves on every
    // record the collector or distill worker writes, so only react when device state itself changed:
    // each reaction is a full relay round (2026-11-25: ~24 mailbox polls a minute, the daily quota).
    let version = this.sql.pragma("data_version", { simple: true });
    let state = deviceState(this.sql);
    this.devicePoll = setInterval(() => {
      try {
        prunePairReceipts(this.sql, this.clock());
        const next = this.sql.pragma("data_version", { simple: true });
        if (next === version) return;
        version = next;
        const nextState = deviceState(this.sql);
        if (nextState === state) return;
        state = nextState;
        this.devicePermissionsChanged();
      } catch (error) { if (!isDatabaseBusy(error)) logFailure("devices.reconcile", error); }
    }, 1_000);
    this.devicePoll.unref();
  }

  private devicePermissionsChanged() {
    this.deps.driveInbox?.invalidate(id => deviceAccess(this.sql, id));
    for (const [device, phone] of this.phoneBackups) {
      if (deviceAccess(this.sql, device)?.role_revision !== phone.revision) this.phoneBackups.delete(device);
    }
    this.watchInbox.sweep();
    this.reconcile();
    this.reconcileProjectionEvents();
    this.relay.kick(true);
    this.relay.kickProjection();
  }

  private reconcileProjectionEvents() {
    for (const socket of this.subscribers) {
      if (!socket.data.device) continue;
      const access = deviceAccess(this.sql, socket.data.device);
      if (access?.role_revision === socket.data.revision) continue;
      if (access?.projection_reset) {
        const { epoch, seq } = projectionHead(this.sql);
        socket.send(JSON.stringify({ epoch, seq, urgent: true }));
      }
      socket.close(1008, "设备权限已变更");
    }
    if (!this.sql.prepare("SELECT 1 FROM devices WHERE role IN ('view','admin','agent') LIMIT 1").get()) {
      clearInterval(this.projectionTimer);
      this.projectionTimer = undefined;
      this.projectionSeen = undefined;
      return;
    }
    if (this.projectionTimer) return;
    this.projectionTimer = setInterval(() => {
      try { this.notifyProjection(); }
      catch (error) { if (!isDatabaseBusy(error)) logFailure("projection.notify", error); }
    }, 250);
    this.projectionTimer.unref();
  }

  async stop(force = false) {
    this.stopped = true;
    this.watchPairing.stop();
    this.watchInbox.stop();
    this.deps.driveInbox?.stop();
    this.directPulls.stop();
    clearTimeout(this.expiry);
    clearTimeout(this.retry);
    clearInterval(this.projectionTimer);
    clearInterval(this.devicePoll);
    for (const socket of this.subscribers) socket.close(1001, "后台服务正在关闭");
    const listener = this.listener;
    this.listener = undefined;
    await Promise.all([listener?.stop(force), this.relay.stop()]);
  }

  private reconcile() {
    if (this.stopped) return;
    try {
      if (this.deps.alwaysListen || this.currentInvite() || this.watchPairing.active || this.sql.prepare("SELECT 1 FROM devices WHERE local_only=0 LIMIT 1").get()) {
        this.listen();
      } else {
        const listener = this.listener;
        this.listener = undefined;
        void listener?.stop();
      }
      clearTimeout(this.retry);
      this.retry = undefined;
    } catch (error) {
      if (this.retry) return;
      logFailure("devices.listen", error);
      this.retry = setTimeout(() => { this.retry = undefined; this.reconcile(); }, 5_000);
      this.retry.unref();
    }
  }

  private listen() {
    this.listener ??= Bun.serve({
      hostname: "0.0.0.0", port: this.port,
      // 由 readEnvelope 按流限长，保证超限返回契约指定的 JSON 413。
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      websocket: this.events,
      fetch: (request, server) => {
        const routed = this.route(request, server);
        return routed === null ? this.lanRequest(request) : routed;
      },
    });
  }

  private async activeIdentity(): Promise<Identity | null> {
    if (this.identity) {
      const cached = await this.identity;
      if (cached && this.boundHubID() === cached.hubID) return cached;
      this.identity = undefined;
    }
    const pending = Promise.resolve().then(async () => {
      const raw = this.keys.read();
      if (raw === null) return null;
      const identity = await identityFromRaw(raw);
      return this.boundHubID() === identity.hubID ? identity : null;
    });
    this.identity = pending;
    try {
      const resolved = await pending;
      if (!resolved && this.identity === pending) this.identity = undefined;
      return resolved;
    } catch (error) {
      if (this.identity === pending) this.identity = undefined;
      throw error;
    }
  }

  private boundHubID(): string | undefined {
    return this.sql.prepare<[string], { id: string }>("SELECT json_extract(v,'$') AS id FROM distill_state WHERE k=?").get(identityKey)?.id;
  }

  private ensureIdentity() {
    this.creatingIdentity ??= this.createIdentity().finally(() => { this.creatingIdentity = undefined; });
    return this.creatingIdentity;
  }

  private async createIdentity() {
    const raw = this.keys.read();
    const hex = raw ?? randomBytes(32).toString("hex");
    const identity = await identityFromRaw(hex);
    receiptTransaction(this.sql, () => {
      if (this.boundHubID() !== identity.hubID) {
        this.sql.prepare("DELETE FROM device_changes").run();
        this.sql.prepare("DELETE FROM android_audio_pairing_keys").run();
        this.relay.revokeDevice();
        for (const { id } of this.sql.prepare<[], { id: string }>("SELECT id FROM devices").all()) {
          auditSecurity(this.sql, "device.remove", { target: id, code: "hub_identity_changed", now: this.clock() });
        }
        this.sql.prepare("DELETE FROM devices").run();
        this.sql.prepare("DELETE FROM distill_state WHERE k GLOB 'collector_status:*'").run();
        this.sql.prepare("INSERT INTO distill_state(k,v) VALUES (?,json_quote(?)) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
          .run(identityKey, identity.hubID);
        receiptWritten(this.sql);
      }
      if (raw === null) this.keys.write(hex);
    });
    this.identity = Promise.resolve(identity);
    this.reconcileProjectionEvents();
    return identity;
  }

  /** 创建配对邀请并持久化到数据库，供本机 HTTP 接口与 CLI `pair` 共用。 */
  async createPairing(options: { role?: unknown; viewer?: unknown; relayUrl?: string; address?: string; openListener?: boolean; actor?: ViewerActor } = {}): Promise<{ uri: string; expires_at: string; role: PairingRole }> {
    if (options.viewer !== undefined && options.viewer !== true && options.viewer !== false) throw new InputError("viewer 必须是布尔值");
    const address = httpOrigin(options.address);
    if (options.address !== undefined && !address) throw new InputError("--address 必须是 http 或 https origin");
    const role = options.role === undefined ? options.viewer === true ? "view" : "collect" : options.role;
    if (!isPairingRole(role)) throw new InputError("设备角色无效");
    const openListener = options.openListener ?? true;
    const audit = (success: boolean, code: string = role) =>
      auditSecurity(this.sql, "pair.create", { actor: options.actor?.device, ok: success, code, now: this.clock() });
    return await this.withRelayLock(options.actor, async () => {
      const identity = await this.ensureIdentity();
      if (this.stopped) throw new WireError(503, "后台服务正在关闭");
      if (openListener) {
        try { this.listen(); }
        catch { audit(false, "listen_failed"); throw new WireError(409, "局域网端口无法监听"); }
      }
      if (options.relayUrl !== undefined) {
        try { await this.relay.configureDirect(options.relayUrl); }
        catch (error) {
          if (openListener) this.reconcile();
          logFailure("relay.invite", error);
          audit(false, "relay_failed");
          if (error instanceof WireError) throw error;
          throw new WireError(502, "无法配置配对信箱");
        }
      }
      const code = randomBytes(16), expires = this.clock() + (role === "admin" ? 5 * 60_000 : invitationMs);
      let relay: RelayConfig | null;
      try { relay = await this.relay.provisionInvite(expires); }
      catch (error) {
        if (openListener) this.reconcile();
        logFailure("relay.invite", error);
        audit(false, "relay_failed");
        throw new WireError(502, "无法创建配对信箱");
      }
      this.clearInvite();
      this.sql.prepare("INSERT INTO distill_state(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(inviteKey, JSON.stringify({ code: code.toString("base64url"), expires, relay, role }));
      if (openListener) {
        this.expiry = setTimeout(() => {
          void this.relay.run(() => {
            if (!this.currentInvite()) this.clearInvite();
            this.reconcile();
          }).catch(error => { if (!this.stopped) logFailure("devices.invite", error); });
        }, Math.max(0, expires - this.clock()));
        this.expiry.unref();
      }
      const expires_at = new Date(expires).toISOString();
      const payload = {
        v: 1, hub_id: identity.hubID, name: this.name, pk: identity.publicKey.toString("base64url"),
        code: code.toString("base64url"),
        addrs: address ? [address, ...this.addresses.filter(addr => httpOrigin("http://" + addr) !== address)] : this.addresses,
        expires_at, role, ...(relay ? { relay } : {}),
      };
      audit(true);
      return { uri: `tacit://pair?d=${Buffer.from(JSON.stringify(payload)).toString("base64url")}`, expires_at, role };
    });
  }

  private async withRelayLock<T>(actor: ViewerActor | undefined, run: () => T | Promise<T>) {
    return actor?.relayLocked ? await run() : await this.relay.run(run);
  }

  async settings(method: string, path: string, readJSON?: () => Promise<unknown>, loopbackEndpoint?: string, actor?: ViewerActor): Promise<Response | null> {
    const root = "/v1/settings/devices";
    const watch = root + "/watch";
    if (path === watch || path.startsWith(watch + "/")) {
      // Only an authenticated local desktop may start or approve a direct recipient.
      if (!loopbackEndpoint || actor || this.deps.alwaysListen || this.hub.frozen) return json(fail(403, devicePermissionDenied));
      if (path === watch && method === "GET") return json(ok(this.watchPairing.status()));
      if (method !== "POST") return json(fail(404, "接口不存在"));
      const body = readJSON ? object(await readJSON()) : {};
      if (!body) throw new InputError("配对请求无效");
      if (path === watch + "/cancel") return json(ok(this.watchPairing.cancel(body)));
      if (path === watch + "/approve") return json(ok(this.watchPairing.approve(body)));
      if (path !== watch) return json(fail(404, "接口不存在"));
      if (this.boundHubID() && !await this.activeIdentity()) return json(fail(409, "请检查本机设备密钥"));
      const identity = await this.ensureIdentity();
      if (this.stopped) return json(fail(503, "后台服务正在关闭"));
      try { this.listen(); }
      catch { return json(fail(409, "局域网端口无法监听")); }
      const candidates = this.deps.addresses ?? watchAddresses;
      try { return json(ok(this.watchPairing.create(identity, candidates().map(ip => `${ip}:${this.lanPort}`)))); }
      finally { this.reconcile(); }
    }
    if (method === "GET" && path === root) {
      const invite = this.currentInvite();
      if (!invite && this.loadStoredInvite()) {
        await this.withRelayLock(actor, () => {
          if (!this.currentInvite()) this.clearInvite();
          this.reconcile();
        });
      }
      const report = !actor?.fromRelay && !this.hub.frozen ? this.deps.backupReport?.() : undefined;
      const main = this.sql.prepare<[], { id: string }>(
        "SELECT id FROM devices WHERE platform IN ('mac','windows') AND local_only=1 ORDER BY paired_at DESC, id DESC LIMIT 1",
      ).get()?.id;
      return json(ok({
        hub_id: this.boundHubID() ?? null,
        lan: { open: this.open, port: this.lanPort, addrs: this.addresses },
        pairing: invite ? { expires_at: new Date(invite.expires).toISOString(), role: invite.role } : null,
        current_device_id: actor?.device ?? main ?? null,
        library_backup: report?.status,
        devices: deviceList(this.hub, !actor?.remote).filter(d => d.platform !== "watch" || (!!loopbackEndpoint && !actor)).map(d => {
          const phone = !actor?.fromRelay && d.platform === "android" ? this.phoneBackups.get(d.id) : undefined;
          const canGrant = !!loopbackEndpoint && !actor && report?.status.target === "drive";
          const access = phone || canGrant ? deviceAccess(this.sql, d.id) : undefined;
          return {
            ...d, ...(this.phoneVersions.get(d.id) === false ? { update_required: true } : {}),
            ...(main === d.id ? { main_computer: true } : {}),
            backup_records: report?.counts?.get(d.id),
            phone_backup: phone && phone.revision === access?.role_revision ? phone.report : undefined,
            drive_backup: canGrant ? this.deps.driveInbox?.describe(d.id, access) : undefined,
          };
        }),
      }));
    }
    if (method === "POST" && path === root + "/local-windows") {
      if (!loopbackEndpoint) return json(fail(403, "设备登记仅允许从 127.0.0.1 调用"));
      const input = readJSON && object(await readJSON());
      const key = base64url(input?.windows_pk, 32), id = input?.device_id;
      if (!input || Object.keys(input).length !== 2 || !key || typeof id !== "string" || !/^win-[a-z2-7]{8}$/.test(id)) {
        throw new InputError("Windows 设备号或公钥无效");
      }
      return await this.relay.run(async () => {
        if (this.stopped) return json(fail(503, "后台服务正在关闭"));
        const identity = await this.ensureIdentity();
        try { await responseSealer(identity.keys, await suite.kem.deserializePublicKey(key), ""); }
        catch { throw new InputError("X25519 公钥无效"); }
        const registered = registerLocalWindowsDevice(this.sql, id, key, this.clock());
        if (!registered) return json(fail(409, "公钥已属于其他设备或登记不完整"));
        this.devicePermissionsChanged();
        return json(ok({ ...registered, hub_id: identity.hubID, hub_pk: identity.publicKey.toString("base64url"), endpoint: loopbackEndpoint }));
      });
    }
    if (method === "POST" && (path === root + "/local-bootstrap" || path === root + "/local-agent")) {
      if (!loopbackEndpoint) return json(fail(403, "设备登记仅允许从 127.0.0.1 调用"));
      const bootstrap = path.endsWith("/local-bootstrap");
      const input = readJSON && object(await readJSON());
      const agentKey = base64url(input?.agent_pk, 32), macKey = bootstrap ? base64url(input?.mac_pk, 32) : null;
      if (!agentKey || (bootstrap && !macKey) || agentKey.equals(macKey ?? Buffer.alloc(0)) ||
          !input || Object.keys(input).length !== (bootstrap ? 2 : 1)) throw new InputError("需要不同的 X25519 公钥");
      return await this.relay.run(async () => {
        if (this.stopped) return json(fail(503, "后台服务正在关闭"));
        const identity = await this.ensureIdentity();
        try {
          for (const key of macKey ? [agentKey, macKey] : [agentKey]) {
            await responseSealer(identity.keys, await suite.kem.deserializePublicKey(key), "");
          }
        } catch { throw new InputError("X25519 公钥无效"); }
        const ids = registerLocalDevices(this.sql, agentKey, macKey, this.clock());
        if (!ids) return json(fail(409, "公钥已属于其他设备或登记不完整"));
        this.devicePermissionsChanged();
        return json(ok({ ...ids, hub_id: identity.hubID, hub_pk: identity.publicKey.toString("base64url"), endpoint: loopbackEndpoint }));
      });
    }
    if (method === "POST" && path === root + "/pairing") {
      const input = readJSON ? object(await readJSON()) : {};
      if (!input) throw new InputError("配对邀请必须是 JSON 对象");
      try {
        const { uri, expires_at } = await this.createPairing({ role: input.role, viewer: input.viewer, openListener: true, actor });
        return json(ok({ uri, expires_at }));
      } catch (error) {
        if (error instanceof WireError) return json(fail(error.status, error.message));
        throw error;
      }
    }
    if (method === "DELETE" && path === root + "/pairing") {
      await this.withRelayLock(actor, () => {
        this.clearInvite();
        this.reconcile();
      });
      return json(ok({ ok: true }));
    }
    if (!path.startsWith(root + "/")) return null;
    const [id, suffix, extra] = path.slice(root.length + 1).split("/");
    if (!id || !deviceID.test(id) || extra !== undefined) return null;
    if (id.startsWith("watch-") && (actor || !loopbackEndpoint || this.deps.alwaysListen)) return json(fail(403, devicePermissionDenied));
    if (method === "PUT" && suffix === "backup") {
      if (actor || !loopbackEndpoint || !this.deps.driveInbox || this.hub.frozen) return json(fail(403, devicePermissionDenied));
      const input = readJSON ? object(await readJSON()) : null;
      try {
        return json(ok(this.deps.driveInbox.configure(id, deviceAccess(this.sql, id), input)));
      } catch (error) {
        if (error instanceof WireError) return json(fail(error.status, error.message));
        throw error;
      }
    }
    if (method === "PUT" && suffix === "name") {
      const input = readJSON && object(await readJSON());
      if (!input || Object.keys(input).length !== 1) throw new InputError("设备名称无效");
      return json(ok(await this.withRelayLock(actor, () => renameDevice(this.sql, id, input.name))));
    }
    if (method === "PUT" && suffix === "role") {
      const input = readJSON && object(await readJSON());
      return await this.relay.run(async () => {
        const updated = updateDeviceRole(this.sql, id, input && input.role, { actor: actor?.device, now: this.clock(), manageShared: input?.manage_shared });
        this.devicePermissionsChanged();
        await this.relay.refreshSync();
        return json(ok(updated));
      });
    }
    if (method !== "DELETE" || suffix !== undefined) return null;
    return await this.relay.run(async () => {
      const removed = removeDevice(this.sql, id, { now: this.clock() });
      this.devicePermissionsChanged();
      await this.relay.refreshSync();
      await this.relay.flushRevocations(id);
      return json(ok(removed));
    });
  }

  private clearInvite() {
    const existing = this.loadStoredInvite();
    this.relay.revokeInvite(existing?.relay);
    this.sql.prepare("DELETE FROM distill_state WHERE k=?").run(inviteKey);
    clearTimeout(this.expiry);
  }

  /** The loopback listener checks its Host header before routing here. */
  route(request: Request, server: Bun.Server<EventSocket>, local = false) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/v1/device") {
      // Encrypted settings operations can take up to 60 seconds to test a model; ask may call the model three times.
      server.timeout(request, 240);
      return this.lanRequest(request, local);
    }
    if (request.method === "GET" && path === "/v1/device/hello") return this.lanRequest(request, local);
    if (request.method === "GET" && path === "/v1/device/events") {
      return server.upgrade(request, { data: { local } }) ? undefined : json(fail(400, "需要 WebSocket"));
    }
    return null;
  }

  readonly events: Bun.WebSocketHandler<EventSocket> = {
    maxPayloadLength: 16 * 1024,
    idleTimeout: 120,
    sendPings: true,
    open: socket => {
      socket.data.timer = setTimeout(() => socket.close(1008, "鉴权超时"), 5_000);
      socket.data.timer.unref();
      this.subscribers.add(socket);
    },
    message: (socket, message) => {
      if (socket.data.authenticating || socket.data.device || typeof message !== "string") {
        socket.close(1008, "需要鉴权信封");
        return;
      }
      socket.data.authenticating = true;
      void this.subscribe(socket, message).catch(() => socket.close(1008, "设备无法订阅"));
    },
    close: socket => {
      clearTimeout(socket.data.timer);
      this.subscribers.delete(socket);
    },
  };

  private denied(device: string, op: string) {
    auditSecurity(this.sql, "auth.denied", { actor: device, code: auditOp(op), ok: false, now: this.clock() });
    return fail(403, devicePermissionDenied);
  }

  private projectionEvent(role: DeviceRole, head: ReturnType<typeof projectionHead>) {
    if (role !== "agent") return head;
    return this.sql.prepare<[], { seq: number; urgent: number }>(`SELECT
      COALESCE(MAX(seq),0) AS seq, COALESCE(MAX(urgent_seq),0) AS urgent
      FROM projection_changes WHERE kind='project_context'`).get()!;
  }

  private async subscribe(socket: Bun.ServerWebSocket<EventSocket>, message: string) {
    const envelope = await readEnvelope(new Response(message, { headers: { "Content-Type": "application/json" } }));
    const device = envelope.device;
    if (!device) throw unpaired();
    const identity = await this.activeIdentity();
    const registered = this.sql.prepare<[string], { public_key: Buffer; local_only: number; platform: string }>("SELECT public_key, local_only, platform FROM devices WHERE id=?").get(device);
    if (!identity || !registered || (registered.local_only && !socket.data.local)) throw unpaired();
    const sender = await suite.kem.deserializePublicKey(registered.public_key);
    const input = await openRequest(envelope, identity.keys, sender);
    if (registered.platform === "android" && input?.op === "phone/1/events.subscribe") input.op = "events.subscribe";
    else if (registered.platform === "android") throw invalidEnvelope();
    const { op } = validateRequest(input, this.clock());
    if (op !== "events.subscribe" || this.stopped || !this.subscribers.has(socket)) throw unpaired();
    const { access, denied } = this.sql.transaction(() => {
      if (!this.sql.prepare("INSERT OR IGNORE INTO device_nonces VALUES (?,?,?)").run(device, input!.nonce, this.clock()).changes) {
        throw invalidEnvelope();
      }
      this.touch(device, registered.public_key);
      const access = deviceAccess(this.sql, device)!;
      const denied = operationAccess(access.role, op) === "deny" ? this.denied(device, op) : null;
      return { access, denied };
    }).immediate();
    if (denied) {
      const seal = await responseSealer(identity.keys, sender, input!.nonce as string);
      socket.send(JSON.stringify(await seal(denied)));
      socket.close(1008, devicePermissionDenied);
      return;
    }
    clearTimeout(socket.data.timer);
    socket.data.device = device;
    socket.data.revision = access.role_revision;
    const head = projectionHead(this.sql);
    const { seq } = this.projectionEvent(access.role, head);
    socket.send(JSON.stringify({ seq, epoch: head.epoch, urgent: false }));
    socket.data.lastSeq = seq;
  }

  private notifyProjection() {
    const now = this.clock();
    // Also seed upgraded hubs whose already-paired viewers have a nonzero cursor.
    refreshHistoricalDraftDays(this.sql, now, true);
    // The distillation worker has a separate database connection.
    const today = localDateString(now);
    const marker = today + "/" + localDayStartAt(now);
    const previous = this.sql.prepare<[], { v: string }>("SELECT v FROM distill_state WHERE k='projection_today'").get()?.v;
    if (previous !== marker) this.sql.transaction(() => {
      // Earlier versions stored only the date. A zone switch can change today's window without changing its name.
      const oldDate = previous?.slice(0, 10);
      if (oldDate && oldDate !== today) touchProjectionDay(this.sql, oldDate);
      touchProjectionDay(this.sql, today);
      refreshHistoricalDraftsAfterZoneSwitch(this.sql, previous, now);
      this.sql.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES ('projection_today',?)").run(marker);
    }).immediate();
    flushProjectionDraft(this.sql, now, today, () => refreshHistoricalDraftDays(this.sql, now));
    const next = projectionHead(this.sql);
    const seen = this.projectionSeen;
    if (seen?.seq === next.seq && seen.epoch === next.epoch) return;
    this.projectionSeen = next;
    this.relay.kickProjection();
    this.reconcileProjectionEvents();
    for (const socket of this.subscribers) {
      const device = socket.data.device;
      if (!device) continue;
      const access = deviceAccess(this.sql, device);
      if (!access || access.role === "collect" || access.role_revision !== socket.data.revision) continue;
      const { seq, urgent } = this.projectionEvent(access.role, next);
      if (seq === socket.data.lastSeq && next.epoch === seen?.epoch) continue;
      socket.send(JSON.stringify({ seq, epoch: next.epoch, urgent: next.epoch !== seen?.epoch || urgent > (socket.data.lastSeq ?? 0) }));
      socket.data.lastSeq = seq;
    }
  }

  private async lanRequest(request: Request, local = false) {
    const path = new URL(request.url).pathname;
    try {
      if (request.method === "GET" && path === "/v1/device/hello") {
        // This computer's own recorder may ask before anything was paired. As at the Mac's start, that creates the
        // identity: deleting part of a recording needs it. A hello from the network never does.
        const identity = await this.activeIdentity() ?? (local ? await this.relay.run(() => this.ensureIdentity()) : null);
        if (!identity) throw unpaired();
        return json(ok({ hub_id: identity.hubID, v: 1, watch: this.watchPairing.hello(identity) }));
      }
      if (request.method === "POST" && path === "/v1/device") return json(ok((await this.receive(request, undefined, local))!));
      return json(fail(404, "接口不存在"));
    } catch (error) {
      if (error instanceof WireError) return json(fail(error.status, error.message));
      if (isDatabaseBusy(error)) return json(fail(503, "数据库忙，稍后再试"));
      logFailure("devices.request", error);
      return json(fail(500, "存储操作失败"));
    }
  }

  private async receive(request: Request | Response, context?: RelayRequest, local = false) {
    const envelope = await readEnvelope(request, context !== undefined);
    const { device } = envelope;
    if (context && device !== (context.mailbox.state === "active" ? context.mailbox.device : null)) throw unpaired();
    const identity = await this.activeIdentity();
    if (this.stopped) throw new WireError(503, "后台服务正在关闭");
    if (!identity) throw unpaired();
    const registered = device === null ? null : this.sql.prepare<[string], { public_key: Buffer; local_only: number; platform: string }>("SELECT public_key, local_only, platform FROM devices WHERE id=?").get(device);
    if (device !== null && (!registered || (registered.local_only && !local))) throw unpaired();
    const sender = registered && await suite.kem.deserializePublicKey(registered.public_key);
    const input = await openRequest(envelope, identity.keys, sender ?? undefined);
    const pairKey = device === null ? base64url(object(input?.body)?.device_pk, 32) : null;
    if (device === null && !pairKey) throw invalidEnvelope();
    if (!base64url(input?.nonce, 16)) {
      if (device !== null) this.touch(device, registered!.public_key);
      throw invalidEnvelope();
    }
    const nonce = input!.nonce as string;
    if (context && nonce !== context.id) throw invalidEnvelope();
    // 先确认回复能加密，再消耗邀请或执行设备写入。
    let seal: Awaited<ReturnType<typeof responseSealer>>;
    try {
      seal = await responseSealer(identity.keys, sender ?? await suite.kem.deserializePublicKey(pairKey!), nonce);
    } catch {
      throw invalidEnvelope();
    }
    // A distinct operation name makes an old hub refuse the request BEFORE performing a write.
    // Decode only inside the authenticated phone channel, before classifying reads and receipts.
    const phone = device === null ? object(input?.body)?.platform === "android" : registered?.platform === "android";
    const currentPhone = phone && typeof input?.op === "string" && input.op.startsWith("phone/1/");
    if (currentPhone) input!.op = (input!.op as string).slice("phone/1/".length);
    if (phone && !currentPhone) {
      // A disconnected phone may have handed the mailbox its only copy of a deletion and leave.
      // Run these through all normal ownership, nonce and receipt checks.
      if (!context || (input?.op !== "delete" && input?.op !== "leave")) {
        if (device && (!context || !this.phoneVersions.has(device))) this.phoneVersions.set(device, false);
        return seal(fail(426, "phone_update_required"));
      }
    } else if (currentPhone && device) {
      this.phoneVersions.set(device, true);
    }
    const reading = device !== null && typeof input?.op === "string" &&
      (this.segmentDelete?.supports(input.op) && input.op !== "audio.cut.commit" || input.op === "projection.pull" || input.op === "diagnostic.case.create" ||
        historyWithdrawalReads.has(input.op) || uncachedReads.has(input.op) || projectionReads.has(input.op) ||
        input.op === "conversations");
    const queuedPull = !context && device !== null && input?.op === "projection.pull";
    const snapshot = () => ({ before: projectionHead(this.sql), revision: deviceAccess(this.sql, device!)?.role_revision });
    let guard = reading && !queuedPull ? snapshot() : null;
    const execute = async () => {
      if (this.stopped) throw new WireError(503, "后台服务正在关闭");
      if (this.boundHubID() !== identity.hubID) throw unpaired();
      // Direct projection pages always claim a nonce before dispatch. Recheck the
      // device key in that same transaction instead of syncing the disk twice.
      // Relay receipts and other operations can return before this transaction.
      const touch = device === null ? undefined : () => {
        this.touch(device, registered!.public_key);
        // Queue time is outside the read. Use the same permissions and
        // withdrawal boundary as the page being sealed.
        if (queuedPull) guard = snapshot();
      };
      const page = !context && typeof input?.op === "string" &&
        (projectionReads.has(input.op) || input.op === "projection.pull" || input.op === "projection.ack" ||
          // Macs ask about pending cuts every second while a window is open.
          input.op === "audio.cut.pull");
      if (!page) touch?.();
      return await this.execute(input, nonce, device, pairKey, identity, envelope.ct.length - suite.aead.tagSize, context,
        context && createHash("sha256").update(envelope.enc).update(envelope.ct).digest("hex"), local, page ? touch : undefined);
    };
    // 邮件取信和设置已经在同一队列里，直连配对也在此队列里分配信箱。
    const serialized = !context && (device === null || input?.op === "leave" || typeof input?.op === "string" && viewerOperationNeedsRelayLock(input.op));
    const result = await inOperation(null, () => serialized ? this.relay.run(execute) : execute());
    if (!result) return null;
    const sealed = await seal(currentPhone && result.status === 400 && object(result.body)?.error === "设备操作无效" ? { ...result, phone_sync: 1 } : result);
    const delivered = result.status >= 200 && result.status < 300;
    if (guard && delivered) {
      const { before, revision } = guard;
      const current = deviceAccess(this.sql, device!);
      if (!current) throw unpaired();
      if (current.role_revision !== revision) {
        const reseal = await responseSealer(identity.keys, sender!, nonce);
        const op = input!.op as string;
        // A phone treats 403 on history and original reads as loss of the
        // entire view cache. A shared editing change only invalidates this reply.
        if ((op === "projection.pull" || (phone && projectionReads.has(op))) && operationAccess(current.role, op) === "allow")
          return await reseal(fail(409, "设备权限已更新，请重试"));
        return await reseal(this.denied(device!, op));
      }
      const after = projectionHead(this.sql);
      if (before.epoch !== after.epoch || before.urgent !== after.urgent) {
        const retry = fail(409, "读取期间内容已撤下，请重试");
        const reseal = await responseSealer(identity.keys, sender!, nonce);
        return await reseal(retry);
      }
    }
    // Empty polls carry nothing that could later require mailbox withdrawal.
    const { known_terms, conversations } = result.body as { known_terms?: unknown[]; conversations?: unknown[] };
    if (context && guard && delivered && (input?.op !== "conversations" || known_terms?.length || conversations?.length)) {
      context.projectionRead = { ...guard.before, revision: guard.revision! };
    }
    if (context && input?.op === "settings.hub.put" && result.status === 200 &&
        "restarting" in result.body && result.body.restarting === true) {
      context.replyDelivered = this.restartAfterRelayReply;
    }
    return sealed;
  }

  private touch(device: string, publicKey: Buffer) {
    // HPKE 会让出事件循环，执行前要再次确认设备没有被移除。
    const updated = this.sql.prepare("UPDATE devices SET last_seen=? WHERE id=? AND public_key=?")
      .run(new Date(this.clock()).toISOString(), device, publicKey);
    if (!updated.changes) throw unpaired();
  }

  private async execute(input: Record<string, unknown> | null, nonce: string, device: string | null,
                        pairKey: Buffer | null, identity: Awaited<ReturnType<typeof identityFromRaw>>, requestBytes: number,
                        context?: RelayRequest, hash?: string, local = false, touchOnRead?: () => void): Promise<Result | null> {
    const { hubID } = identity;
    // A cached relay or pairing receipt can bypass the normal write transaction.
    flushPendingReceipts(this.sql);
    const space = context?.mailbox.space, up = context?.mailbox.up;
    const liveRead = typeof input?.op === "string" &&
      (freshRecordReads.has(input.op) || historyWithdrawalReads.has(input.op) || input.op === "conversations");
    let retryRead = false;
    if (context) {
      const receipt = this.sql.prepare<[string, string, string], { request_hash: string; result: string }>(
        "SELECT request_hash, result FROM relay_receipts WHERE space=? AND up=? AND id=?",
      ).get(space!, up!, nonce);
      if (receipt) {
        if (receipt.request_hash !== hash) throw invalidEnvelope();
        if (device && input?.op === "diagnostic.case.create" && deviceAccess(this.sql, device)?.role !== "admin") {
          return this.denied(device, input.op);
        }
        if (receipt.result !== "null") {
          if (!liveRead) return JSON.parse(receipt.result) as Result;
          // Older hubs kept a full reply. Drop the superseded content but
          // retain the nonce and hash so the same read can be redelivered.
          this.sql.prepare("UPDATE relay_receipts SET result='null' WHERE space=? AND up=? AND id=?")
            .run(space!, up!, nonce);
        }
        retryRead = true;
      }
    }
    const now = this.clock();
    const saveReceipt = (result: string) => {
      if (context) this.sql.prepare("INSERT INTO relay_receipts VALUES (?,?,?,?,?,?)")
        .run(space, up, nonce, hash, result, now);
    };
    const replaceReceipt = (result: Result) => {
      if (!context) return result;
      // A deletion or permission change can withdraw the pending reply.
      // Never recreate it with the result of an operation already in flight.
      const replaced = this.sql.prepare("UPDATE relay_receipts SET result=? WHERE space=? AND up=? AND id=?")
        .run(JSON.stringify(result), space, up, nonce);
      return replaced.changes ? result : fail(409, "回复已撤下，请刷新状态后再试");
    };
    const limitReply = (result: Result) => context && Buffer.byteLength(JSON.stringify(result)) > relayProjectionBytes
      ? fail(413, "响应超过信箱大小上限，请缩小查询范围或改用直连") : result;
    const remember = (result: Result) => {
      const limited = limitReply(result);
      if (context && liveRead) {
        // Recheck access and current evidence when the mailbox redelivers a live read.
        if (!retryRead) saveReceipt("null");
        return limited;
      }
      if (retryRead) return replaceReceipt(limited);
      if (context) saveReceipt(JSON.stringify(limited));
      return limited;
    };
    let operation: OperationContext | undefined;
    let batch: ReturnType<typeof startUploadBatch>;
    const finish = (result: Result | null) => {
      if (result) batch?.finishResponse(result.status,result.body);
      if (result) operation?.finishResponse(result.status, result.body);
      return result;
    };
    try {
      const { op, body } = validateRequest(input, now, context ? 30 * dayMs : undefined);
      const claim = () => this.sql.prepare("INSERT OR IGNORE INTO device_nonces VALUES (?,?,?)")
        .run(device ?? "", nonce, now).changes > 0;
      const replay = () => context ? null : fail(400, "请求 nonce 已使用");
      if (device === null && op.startsWith("watch.")) {
        if (context || this.deps.alwaysListen || this.hub.frozen) return fail(403, devicePermissionDenied);
        if (!this.watchPairing.active || !claim()) return fail(409, "请重新连接手表");
        try { return ok(this.watchPairing.exchange(op, body, pairKey!, hubID)); }
        catch (error) {
          if (error instanceof WireError) return fail(error.status, error.message);
          throw error;
        }
      }
      // A watch is a write-only recording source. Never pass one of its
      // operations through phone sync, ordinary ingest, or the viewer router.
      if (device?.startsWith("watch-")) {
        if (!claim()) return replay();
        if (context || this.deps.alwaysListen || this.hub.frozen) return this.denied(device, op);
        try {
          if (op === "watch.policy") return ok(this.watchInbox.policy(device));
          if (op === "watch.sync") return ok(this.watchInbox.handle(device, body));
          return this.denied(device, op);
        }
        catch (error) {
          if (error instanceof WireError) return fail(error.status, error.message);
          throw error;
        }
      }
      if (device === null && op === "pair") {
        return await this.pair(body, pairKey!, hubID, nonce, context, claim, remember, identity.keys);
      }
      if (context?.mailbox.state === "pair_reply") return null;
      // H owns the outermost immediate transaction. Claim the transport nonce separately.
      // Never persist a plan or decision in relay receipts. A redelivery rechecks the
      // role and reads the durable op; a fresh nonce also recovers a lost commit reply.
      if (device && this.segmentDelete?.supports(op)) {
        const claimed = this.sql.transaction(() => {
          touchOnRead?.();
          if (!retryRead && !claim()) return false;
          if (!retryRead) saveReceipt("null");
          return true;
        }).immediate();
        if (!claimed) return replay();
        return limitReply(this.segmentDelete.execute(device, op, body, !!context));
      }
      const memoryOnly = uncachedReads.has(op);
      const directPull = device && !context && op === "projection.pull";
      const dispatch = (batchedPull = false, inputs?: ThreadVisibility) => {
        // A queued pull may run after an identity change. The device key,
        // nonce and role are checked separately inside each request below.
        if (directPull && this.stopped) throw new WireError(503, "后台服务正在关闭");
        if (directPull && this.boundHubID() !== hubID) throw unpaired();
        touchOnRead?.();
        if (!retryRead && !claim()) return replay();
        try {
          const name = auditOp(op);
          // Viewing diagnostics must not generate more entries in the report being viewed.
          if (device && !name.startsWith("operations.") && !name.startsWith("diagnostic.") && name !== "diagnostics.get") {
            const origin = takeOperationContext(name,body,journalPublisher(device,false));
            const transport = context ? "relay" : "direct";
            if (!origin && name === "ingest") batch = startUploadBatch(this.hub,device,body,transport);
            if (!batch) operation = new OperationLog(this.hub).start(name,{transport},{device,component:"device",root:true,origin,batchedPull});
          }
          // Journal writes are best effort, but a disk error can roll back
          // SQLite's entire transaction. Never write page state in autocommit.
          if (directPull && !this.sql.inTransaction) throw new Error("Pull transaction interrupted");
          const dispatched = device === null ? fail(400, "配对信封只允许 pair") :
            inOperation(operation, () => this.dispatch(device, op, body, !!context, hubID, requestBytes, local, inputs));
          if (typeof dispatched !== "function") return finish(remember(dispatched));
          // An interrupted async mutation must never be replayed. Keep a reply
          // for the caller even if the process stops before the result is recorded.
          if (!retryRead && context) {
            if (memoryOnly) saveReceipt("null");
            else remember(fail(409, "上次操作结果未确认，请刷新状态后再试"));
          }
          return dispatched;
        } catch (error) {
          if (error instanceof InputError) return finish(remember(fail(400, error.message)));
          if (error instanceof RemoteDeleteLimited) {
            auditSecurity(this.sql, "remote.delete", { actor: device, ok: false, code: String(error.count), now });
          }
          if (error instanceof WireError) return finish(remember(fail(error.status, error.message)));
          throw error;
        }
      };
      const result = directPull ? await this.directPulls.run(dispatch) : receiptTransaction(this.sql, dispatch);
      // Network and file settings may await. Keep SQLite transactions synchronous and
      // claim the authenticated nonce before running an async operation.
      if (typeof result === "function") {
        const reply = limitReply(await inOperation(operation,result));
        return finish(memoryOnly ? reply : replaceReceipt(reply));
      }
      if (result?.status === 200 && (op === "devices.role.update" || op === "devices.remove" || op === "leave")) {
        this.devicePermissionsChanged();
        try { await this.relay.refreshSync(); }
        catch (error) {
          if (error instanceof WireError && op !== "leave") return replaceReceipt(fail(error.status, error.message));
        }
      }
      return result;
    } catch (error) {
      batch?.fail(error);
      if (operation && !context && operation.span.operation === "projection.pull") {
        // The group rolled back this pull's intent and any prepared result.
        // Recreate both in the journal after rollback, even for earlier pages.
        new OperationLog(this.hub).start("projection.pull", { transport: "direct" }, { device, component: "device", root: true }).fail(error);
      } else operation?.fail(error);
      if (touchOnRead && error instanceof WireError && (error.status === 401 || error.status === 503)) throw error;
      if (error instanceof InputError || error instanceof WireError) return remember(fail(400, error.message));
      if (isDatabaseBusy(error)) throw error;
      logFailure("devices.operation", error);
      return fail(500, "存储操作失败");
    }
  }

  private async pair(body: Record<string, unknown>, publicKey: Buffer, hubID: string, nonce: string, context: RelayRequest | undefined,
                     claim: () => boolean, remember: (result: Result) => Result, hubKeys: CryptoKeyPair) {
    const now = this.clock(), invite = this.currentInvite(now), code = base64url(body.code, 16);
    const key = code && pairReceiptKey(code);
    const platform = body.platform;
    const name = typeof body.name === "string" && body.name.length <= 200 && body.name.trim();
    const validDevice = (platform === "mac" || platform === "windows" || platform === "android") && name;
    const request = validDevice ? pairRequestHash(publicKey, platform, body.name as string) : null;
    if (key && request) {
      const recovered = this.sql.transaction(() => {
        const reply = recoverPairReceipt(this.sql, key, request, hubID, this.clock(), context);
        if (!reply) return null;
        claim();
        return remember(ok(reply));
      }).immediate();
      if (recovered) return recovered;
    }
    if (context?.mailbox.state === "pair_reply") return null;
    if (this.sql.prepare("SELECT 1 FROM device_nonces WHERE device='' AND nonce=?").get(nonce)) {
      return context ? null : fail(400, "请求 nonce 已使用");
    }
    const valid = invite && code && timingSafeEqual(code, invite.code) &&
      (!context || invite.relay?.space === context.mailbox.space && invite.relay.up === context.mailbox.up);
    const commitError = (result: Result, code: string) => this.sql.transaction(() => {
      if (!claim()) return context ? null : fail(400, "请求 nonce 已使用");
      auditSecurity(this.sql, "pair.complete", { ok: false, code, now: this.clock() });
      return remember(result);
    }).immediate();
    if (!valid) return commitError(fail(403, "配对邀请无效或已过期"), "invite_invalid");
    if (!validDevice) return commitError(fail(400, "设备名称或平台无效"), "platform_or_name_invalid");
    if (platform === "android" && invite.role === "admin") return commitError(fail(403, devicePermissionDenied), "platform_role");
    const continuityKey = platform === "android"
      ? await verifyAndroidPairingProof(body.audio_continuity, hubKeys, code.toString("base64url"), publicKey) ?? publicKey : null;
    const conflictingKey = () => this.sql.prepare("SELECT 1 FROM devices WHERE public_key=? AND (local_only=1 OR role='agent')").get(publicKey);
    if (conflictingKey()) return commitError(fail(409, "公钥已用于其他设备"), "key_conflict");
    const device_id = allocateDeviceID(this.sql, platform);
    let provisioned: Awaited<ReturnType<RelayService["provisionDevice"]>>;
    try { provisioned = await this.relay.provisionDevice(device_id); }
    catch (error) {
      logFailure("relay.pair", error);
      return commitError(fail(503, "无法创建设备信箱，稍后再试"), "relay_failed");
    }
    const latest = this.currentInvite();
    if (!latest || !timingSafeEqual(latest.code, invite.code) || this.stopped) {
      if (provisioned) this.relay.revokeDevice(device_id);
      return commitError(fail(403, "配对邀请无效或已过期"), "invite_invalid");
    }
    const at = new Date(this.clock()).toISOString();
    try {
      const result = receiptTransaction(this.sql, () => {
        if (!claim()) return context ? null : fail(400, "请求 nonce 已使用");
        const active = this.currentInvite();
        if (!active || !timingSafeEqual(active.code, invite.code)) {
          auditSecurity(this.sql, "pair.complete", { ok: false, code: "invite_invalid", now: this.clock() });
          return remember(fail(403, "配对邀请无效或已过期"));
        }
        if (conflictingKey()) {
          auditSecurity(this.sql, "pair.complete", { ok: false, code: "key_conflict", now: this.clock() });
          return remember(fail(409, "公钥已用于其他设备"));
        }
        this.sql.prepare("DELETE FROM distill_state WHERE k=?").run(inviteKey);
        if (!provisioned) this.relay.firstPairing();
        this.sql.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES(?,?,?,?,?,?,?)")
          .run(device_id, name, platform, publicKey, at, at, invite.role);
        if (continuityKey) registerAndroidPairingProof(this.sql, device_id, continuityKey);
        auditSecurity(this.sql, "pair.complete", { actor: device_id, target: device_id, code: invite.role, now: this.clock() });
        if (projectionRoles(invite.role)) touchProjectionDay(this.sql, localDateString(this.clock()));
        if (provisioned) this.relay.setState(provisioned.box, "active");
        // A lost direct reply can be recovered through the original temporary mailbox.
        const mailbox = context?.mailbox ?? invite.relay;
        if (mailbox) this.relay.retainPairReply(mailbox, device_id);
        const reply = { device_id, hub_id: hubID, hub_name: this.name, name, role: invite.role,
          ...(platform === "android" ? { initial_voiceprint: this.audio.initialVoiceprint() } : {}),
          ...(provisioned ? { relay: provisioned.relay } : {}) };
        receiptWritten(this.sql);
        savePairReceipt(this.sql, key!, request!, invite.expires, reply, invite.relay);
        return remember(ok(reply));
      });
      if (result?.status !== 200) {
        if (provisioned) this.relay.revokeDevice(device_id);
        return result;
      }
      clearTimeout(this.expiry);
      if (projectionRoles(invite.role)) this.reconcileProjectionEvents();
      // Pairing is already committed. A transient publication failure must
      // neither invalidate its receipt nor grant any new mailbox access.
      if (provisioned?.relay.sync) await this.relay.refreshSync().catch(() => {});
      if (!provisioned) this.relay.kick(true);
      return result;
    } catch (error) {
      if (provisioned) this.relay.revokeDevice(device_id);
      throw error;
    }
  }

  /** Legacy polls can read existing summaries for this device's own conversations. */
  private conversations(device: string, body: Record<string, unknown>, deviceLocal: boolean) {
    const from = body.from, to = body.to;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || (from as number) > (to as number) ||
      (to as number) - (from as number) > 32 * 86_400_000) throw new InputError("from/to 必须是不超过 32 天的毫秒时间范围");
    if (deviceLocal) return [];
    return conversationsIn(this.hub, from as number, to as number, device).flatMap(g => {
      const summary = storedSummary(this.hub, g);
      return summary ? [{ id: g.id, record_ids: g.record_ids, start_ms: g.start_ms, end_ms: g.end_ms, ...summary }] : [];
    });
  }

  private conversationTerms(device: string, hash: unknown) {
    if (typeof hash !== "string" || (hash !== "" && !/^[a-f0-9]{64}$/.test(hash)) ||
        !selfSummarizingDevices(this.hub).has(device)) return {};
    const terms = deviceKnownTerms(this.hub, this.clock());
    const current = terms.length ? createHash("sha256").update(terms.join("\n")).digest("hex") : "";
    return hash === current ? {} : { known_terms: terms };
  }

  // Keep the previous maximum work per request (50 × 500), shared by all
  // summaries. A single long recording must not invalidate the entire queue.
  private static readonly summaryBatchRoots = 50 * 500;

  /** 手机自己写好的对话总结：组成和中枢按同一规则分出的那一场完全一致才采用，否则算过期，等下一次同步。 */
  private putConversations(device: string, body: Record<string, unknown>, android: boolean) {
    if (typeof body.summarizing !== "boolean") throw new InputError("summarizing 必须是布尔值");
    const list = body.summaries ?? [];
    if (!Array.isArray(list) || list.length > 50) throw new InputError("summaries 必须是最多 50 项的数组");
    const text = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
    let remaining = DeviceService.summaryBatchRoots;
    const items = list.map(item => {
      const it = object(item) ?? {};
      const ids = it.record_ids, points = it.points ?? [];
      if (!text(it.id, 26) || !idPattern.test(it.id as string) || !Array.isArray(ids) || ids.length < 1 || ids.length > remaining ||
        !ids.every(id => typeof id === "string" && idPattern.test(id)) || !text(it.title, 80) || !text(it.summary, 700) ||
        !Array.isArray(points) || points.length > SUMMARY_MAX_POINTS || !points.every(p => typeof p === "string" && p.length <= 200)) throw new InputError("对话总结格式无效");
      remaining -= ids.length;
      const kept = (points as string[]).map((point, index) => ({ text: point.trim(), index })).filter(point => point.text);
      const sources = it.point_sources;
      return { id: it.id as string, record_ids: ids as string[], title: (it.title as string).trim(), summary: (it.summary as string).trim(),
        points: kept.map(point => point.text), record_revisions: it.record_revisions, uploaded_spellings: it.name_spellings,
        alias_revisions: it.participant_alias_revisions,
        ...(Array.isArray(sources) && sources.length === points.length ? { point_sources: kept.map(point => sources[point.index]) } : {}) };
    });
    const first = this.sql.prepare<[string, string], { t_start_ms: number }>("SELECT t_start_ms FROM records WHERE id=? AND device=? AND source='android.audio'");
    return this.sql.transaction(() => {
      setSelfSummarizing(this.hub, device, body.summarizing as boolean);
      const saved: string[] = [], stale: string[] = [];
      for (const item of items) {
        const row = android && first.get(item.record_ids[0]!, device);
        const g = row && conversationsIn(this.hub, row.t_start_ms, row.t_start_ms, device).find(g => g.record_ids.includes(item.record_ids[0]!));
        const ids = new Set(item.record_ids);
        const same = g && g.record_ids.length === item.record_ids.length && g.record_ids.every(id => ids.has(id));
        if (!g || !same || item.id !== g.id ||
            !saveSummary(this.hub, g, item, undefined, {
              device, revisions: item.record_revisions, spellings: item.uploaded_spellings, aliases: item.alias_revisions,
            })) { stale.push(item.id); continue; }
        saved.push(item.id);
      }
      const excluded = ownedSummaryExclusions(this.sql, androidAudioOwners(this.sql, device), items.flatMap(item => item.record_ids));
      return { saved, stale, summary_max_points: SUMMARY_MAX_POINTS, ...(excluded.length ? { excluded_record_ids: excluded } : {}) };
    }).immediate();
  }

  private saveCollectorStatus(device: string, body: Record<string, unknown>) {
    const allowed = new Set(["time", "transcription", "outbox_bytes", "outbox_dropped", "outbox_degraded", "hub_busy", "queue_peak"]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) throw new InputError("采集状态包含未知字段");
    }
    const time = body.time;
    if (typeof time !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(time) || !Number.isFinite(Date.parse(time))) {
      throw new InputError("采集状态 time 无效");
    }
    const nonneg = (value: unknown, field: string) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new InputError(`采集状态 ${field} 无效`);
      return value;
    };
    let transcription: { pending: number; failed: number } | null;
    if (body.transcription === null) {
      transcription = null;
    } else {
      const t = object(body.transcription);
      if (!t || Object.keys(t).some(k => k !== "pending" && k !== "failed")) throw new InputError("采集状态 transcription 无效");
      transcription = { pending: nonneg(t.pending, "transcription.pending"), failed: nonneg(t.failed, "transcription.failed") };
    }
    const outbox_bytes = nonneg(body.outbox_bytes, "outbox_bytes");
    const outbox_dropped = nonneg(body.outbox_dropped, "outbox_dropped");
    if (typeof body.outbox_degraded !== "boolean") throw new InputError("采集状态 outbox_degraded 无效");
    const hub_busy = nonneg(body.hub_busy, "hub_busy");
    const queue_peak = nonneg(body.queue_peak, "queue_peak");
    const payload = {
      time, transcription, outbox_bytes, outbox_dropped, outbox_degraded: body.outbox_degraded, hub_busy, queue_peak,
    };
    this.sql.prepare("INSERT INTO distill_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(`collector_status:${device}`, JSON.stringify(payload));
    currentOperation(this.sql)?.event("state","running",{pending_transcripts:transcription?.pending,
      failed_transcripts:transcription?.failed, queue_peak, dropped:outbox_dropped});
    return { ok: true };
  }

  private deleteRecords(device: string, ids: string[], ownOnly: boolean, local: boolean) {
    // A re-paired phone that proved it is the same phone still owns what it uploaded under its earlier IDs (docs/contracts.md 6.4, 6.6).
    const owners = androidAudioOwners(this.sql, device);
    return this.hub.deleteMany(ids, ownOnly ? owners : undefined, rows => {
      if (!rows.length) return;
      if (local) { auditSecurity(this.sql, "local.delete", { actor: device, code: String(rows.length), now: this.clock() }); return; }
      // 远程设备删自己采集的记录不计入：密钥泄露时也只波及这台设备自己的数据，且手机等采集端的删除不能占用共享额度被拦下（6.11.4）。
      const requested = new Set(ids);
      const cross = new Set(rows.filter(row => !owners.includes(row.device) && requested.has(row.id)).map(row => row.id));
      const corrections = new Map<string, string[]>();
      for (const row of rows) {
        for (const parent of [row.corrects, row.previous]) {
          if (typeof parent !== "string") continue;
          const children = corrections.get(parent) ?? [];
          children.push(row.id);
          corrections.set(parent, children);
        }
      }
      // Set iteration includes the newly reached children, including deeper corrections.
      for (const id of cross) for (const child of corrections.get(id) ?? []) cross.add(child);
      const count = cross.size;
      if (count && !reserveRemoteDelete(this.sql, device, count, this.clock())) throw new RemoteDeleteLimited(count);
    });
  }

  /**
   * Opening today's timeline on a phone catches it up, as the Mac window does (docs/rules/timeline.md). The phone
   * applies the shared admission rule (schema/fixtures/timeline-catch-up.json); the hub only accepts today's date and
   * at most one request per device every 30 minutes. The distill queue keeps deduplication, cooldown and execution.
   */
  private catchUpToday(device: string, body: Record<string, unknown>) {
    if (typeof body.date !== "string" || localDayStart(body.date) === null) throw new InputError("date 必须是 YYYY-MM-DD");
    const now = this.clock(), last = this.catchUps.get(device);
    if (body.date !== localDateString(now)) return { request: null };
    if (last !== undefined && now >= last && now - last < timelineCatchUpInterval) return { request: null };
    const { request } = new DistillRequests(this.hub).create({ kind: "regen_days", from: body.date, to: body.date }, now);
    this.catchUps.set(device, now);
    return { request: { id: request.id, status: request.status } };
  }

  /**
   * "Organize now" on the phone's home page is the same request as the Mac button (POST /v1/distill/requests
   * organize_now), open to view devices: one per device every 5 minutes, merged while today's request is open.
   * The body carries nothing; extra fields are ignored so a newer phone never loses the action to a 400.
   */
  private organizeToday(device: string): Result {
    const now = this.clock();
    const { request, created, already_organizing } = new DistillRequests(this.hub).organizeNow(now, device);
    return { status: created ? 202 : 200,
      body: { request, already_organizing, cooldown: organizeNowCooldown(new DistillStore(this.hub), now) } };
  }

  /**
   * The phone follows its "organize now" request until it finishes, so a queue held by a model pause does not look
   * like it quietly gave up. Only organize_now requests are visible here.
   */
  private organizeStatus(body: Record<string, unknown>) {
    if (typeof body.request !== "string" || !body.request) throw new InputError("request 必须是请求编号");
    const request = new DistillRequests(this.hub).get(body.request);
    if (!request || request.kind !== "organize_now") return { request: null };
    const { id, status, created_at, error, unfinished_drafts } = request;
    return { request: { id, status, created_at, ...(error ? { error } : {}), ...(unfinished_drafts !== undefined ? { unfinished_drafts } : {}) },
      cooldown: organizeNowCooldown(new DistillStore(this.hub), this.clock()) };
  }

  private async runViewerOperation(route: ViewerOperation, actor: ViewerActor): Promise<Result> {
    const response = await this.viewerHandler!(route, actor);
    if (route.binary && response.ok) {
      const data = Buffer.from(await response.arrayBuffer()).toString("base64");
      return { status: response.status, body: { mime: response.headers.get("content-type"), data_base64: data } };
    }
    return { status: response.status, body: await response.json() as object };
  }

  private dispatch(device: string, op: string, body: Record<string, unknown>, fromRelay: boolean, hubID: string, requestBytes: number,
                   local: boolean, inputs?: ThreadVisibility): Result | (() => Promise<Result>) {
    const access = deviceAccess(this.sql, device);
    if (!access) throw unpaired();
    const { role, projection_reset, local_only } = access;
    if (op.startsWith("devices.") && typeof body.id === "string" && body.id.startsWith("watch-")) {
      return this.denied(device, op);
    }
    // AI 工具身份只直连（6.12.2），不分配信箱，也不接受经信箱转来的任何操作。
    if (fromRelay && role === "agent") return this.denied(device, op);
    // Former viewers can pull the withdrawal control message, with no data or usable cursor.
    if (op === "projection.pull" && role === "collect" && projection_reset) {
      return ok({ kind: "projection.reset", epoch: projectionHead(this.sql).epoch, reset: true,
        changes: [], cursor: 0, more: false, server_time: new Date(this.clock()).toISOString() });
    }
    const permission = operationAccess(role, op, !!access.manage_shared && body.shared_revision === access.role_revision);
    if (permission === "deny" || (op === "settings.copy" && local_only)) return this.denied(device, op);
    if (permission === "unknown") return fail(400, "设备操作无效");
    if (op === "backup.transfer") {
      if (fromRelay || this.hub.frozen || !this.deps.driveInbox) return this.denied(device, op);
      const result = this.deps.driveInbox.transfer(device, access, body, this.clock(),
        through => linkedAudioProof(this.sql, device, access.platform, this.audio.explicitCleanup(device),
          this.clock(), this.audio.settings().retention_days, through));
      if (typeof result === "function") return async () => {
        // The nonce is already claimed. Recheck the live pairing, slot and
        // recording proof after reading the prefix, before accepting any bytes.
        try {
          await result();
          if (this.stopped || this.boundHubID() !== hubID) throw unpaired();
          return receiptTransaction(this.sql, () => {
            const retry = this.dispatch(device, op, body, fromRelay, hubID, requestBytes, local);
            return typeof retry === "function" ? fail(409, "备份位置或文件已变化，请重新确认") : retry;
          });
        } catch (error) {
          if (error instanceof WireError) return fail(error.status, error.message);
          throw error;
        }
      };
      // A linked viewer cannot list devices. Give it just the library receipt
      // for its own text, even when no recording upload is authorized.
      if (body.action === "status" && access.platform !== "android") {
        const snapshot = this.deps.backupReport?.();
        if (snapshot) return ok({ ...result, library_backup: { ...snapshot.status, records: snapshot.counts?.get(device) } });
      }
      return ok(result);
    }
    if (op === "shared.write") {
      return ok(writeShared(this.hub, device, body, this.clock(), ids => this.deleteRecords(device, ids, false, false)));
    }
    if (op === "operations.capabilities") return Object.keys(body).length ? fail(400, "设备操作无效") : ok(recentOperationCapabilities);
    if (op === "operations.publish") {
      const publisher = journalPublisher(device,false);
      return publisher ? ok(publishOperations(this.hub,publisher,body)) : this.denied(device,op);
    }
    const isDesktop = access.platform === "mac" || access.platform === "windows";
    if (op === "projection.pull" || op === "projection.ack" || projectionReads.has(op)) {
      const projection = new Projection(this.hub, this.clock(), inputs);
      const max = fromRelay ? relayProjectionBytes : directProjectionBytes;
      if (op === "projection.pull") {
        const page = projection.pull(device, body, max, role === "agent");
        if (isDesktop && role === "admin") {
          const request = !local_only && !fromRelay && object(body.desktop_history);
          const history = request ? projection.desktopHistory(request, page, max) : undefined;
          return ok({ ...page, write_guard: true, ...(history && { desktop_history: history }) });
        }
        return ok(access.platform === "android" ? {
          ...page, ...(access.manage_shared ? { shared_revision: access.role_revision } : {}),
          ...(!fromRelay ? { original_prefetch: true, ...(body.shared_history === 1 ? { shared_history: 1 } : {}) } : {}),
        } : page);
      }
      if (op === "history.shared") {
        if (fromRelay || access.platform !== "android" || role !== "view" || body.include_private !== undefined)
          return this.denied(device, op);
        return ok(projection.sharedHistory(body, max));
      }
      if (op === "projection.ack") return ok(projection.ack(device, body));
      const includePrivate = body.include_private === true;
      if (includePrivate && (role !== "admin" || fromRelay)) return this.denied(device, op);
      if (body.include_private !== undefined && (typeof body.include_private !== "boolean" ||
          !["records.get", "records.list", "records.sources", "history.segments", "conversations.detail", "timeline.locate", "days.active"].includes(op))) {
        throw new InputError("include_private 无效");
      }
      if (op === "quote-marks.selection") return ok({ can_mark: role === "admin" || !!access.manage_shared, ...new QuoteMarks(this.hub).selection(body) });
      return ok(projection.read(op, body, max, includePrivate));
    }
    // The legacy desktop bridge silently dropped these preconditions. Never
    // fill them from the current row: that is not the version the user saw.
    // Per-line edits have their own revision, ordinary capture uses ingest.
    if (isDesktop && role === "admin" && !local_only) {
      const edit = op === "records.create" && body.source === "manual.correction" && !hasLineCorrection(body);
      const removeOne = op === "delete" && Array.isArray(body.ids) && body.ids.length === 1;
      const segment = op === "segment.correct" || op === "segment.delete";
      if (((edit || removeOne) && body.expected_version_id === undefined) ||
          (segment && (body.t_start === undefined || body.expected_description === undefined || body.record_ids === undefined)))
        return fail(428, "请更新这台电脑上的 Tacit 后再改写或删除");
    }
    if (op === quoteMarkWrite) return ok(new QuoteMarks(this.hub).set(body));
    if (op === "agent.enroll") {
      if (!isDesktop || local_only) return this.denied(device, op);
      const device_id = enrollRemoteAgent(this.sql, device, body.agent_pk, this.clock());
      return ok({ device_id, hub_id: this.boundHubID()! });
    }
    if (historyImportOps.has(op)) {
      if (local_only || !isDesktop) return this.denied(device, op);
      if (op === "history.import.batch" && requestBytes > (fromRelay ? relayProjectionBytes : 4 * 1024 * 1024)) {
        return { status: 413, body: { error: "batch_too_large" } };
      }
      return historyImport(this.hub, device, hubID, this.clock(), op, body);
    }
    if (op.startsWith("agent.")) {
      if (fromRelay || op === "agent.import" && !local_only) return this.denied(device, op);
      return agentOperation(new AgentReads(this.hub), device, op.slice(6), body);
    }
    const route = viewerOperation(op, body);
    if (route && !route.native && this.viewerHandler) {
      return () => this.runViewerOperation(route, { device, remote: local_only === 0, fromRelay, relayLocked: fromRelay || viewerOperationNeedsRelayLock(op) });
    }
    const remove = (ids: string[]) => this.deleteRecords(device, ids, role !== "admin", local_only === 1);
    switch (op) {
      case "ingest": {
        const records = body.records;
        if (!Array.isArray(records) || records.length > 200) throw new InputError("records 必须是最多 200 条的数组");
        const ingest = () => this.hub.ingest(records, device, access.platform, {
          crossDeviceCorrections: isDesktop && role === "admin", verifyAudioDuplicate: body.verify_audio_duplicate === true,
          fromRelay, publicLineCorrections: fromRelay || !isDesktop || role !== "admin",
        });
        const result = local && local_only && access.platform === "mac" ? ingestLocalAudio(this.hub, device, ingest) : ingest();
        return { status: ingestStatus(result, records.length), body: result };
      }
      case "delete":
        if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100 ||
          !body.ids.every(id => typeof id === "string" && idPattern.test(id))) throw new InputError("每次删除需要 1–100 个有效记录 id");
        if (body.expected_version_id !== undefined) {
          if (!isDesktop || role !== "admin") return this.denied(device, op);
          if (body.ids.length !== 1) throw new InputError("只能核对一条记录");
          const ids = body.ids;
          return ok({ deleted: this.hub.withRecordVersion(ids[0], body.expected_version_id, () => remove(ids)) });
        }
        return ok({ deleted: remove(body.ids) });
      case "privacy.forget.preview": return ok(this.hub.previewRecentDeletion(body.minutes, this.clock()));
      case "privacy.forget": return ok(this.hub.forgetRecent(body, this.clock(), remove));
      case "segment.correct":
      case "segment.delete": {
        // The registry has already checked the path parameters.
        const date = body.date as string, id = body.id as string, now = this.clock();
        const options = local_only ? { now, historicalDrafts: true } : new Projection(this.hub, now).segmentWriteOptions(date);
        const store = new DistillStore(this.hub);
        const result = op === "segment.correct" ? correctTimelineSegment(store, date, id, body, options)
          : deleteTimelineSegment(store, date, id, body, remove, options);
        return result ? ok(result) : fail(404, "内容不存在");
      }
      case "segment.exclude": {
        if (!isDesktop) return this.denied(device, op);
        if (typeof body.date !== "string" || typeof body.id !== "string") throw new InputError("缺少日期或段编号");
        const now = this.clock();
        return ok(excludeTimelineSegment(new DistillStore(this.hub), body.date, body.id, body, now,
          { historicalDrafts: historicalDraftDate(body.date, now) }));
      }
      case "devices.rename": return ok(renameDevice(this.sql, body.id, body.name));
      case "devices.role.update":
        try { return ok(updateDeviceRole(this.sql, body.id, body.role, { actor: device, now: this.clock(), manageShared: body.manage_shared })); }
        catch (error) {
          if (error instanceof WireError && error.status === 403) return this.denied(device, op);
          throw error;
        }
      case "devices.remove": return ok(removeDevice(this.sql, body.id, { actor: device, now: this.clock() }));
      // 手机上点“断开连接”。电脑切回本机时要保留登记，不走这里。
      case "leave":
        if (access.platform !== "android") return this.denied(device, op);
        return ok(removeDevice(this.sql, device, { actor: device, now: this.clock() }));
      case "relay": return ok({ relay: this.relay.config(device), role,
        ...(access.platform === "android" && role === "view" && !fromRelay && !this.hub.frozen && this.deps.backupReport
          ? { backup_status: 1 } : {}),
        ...(access.manage_shared ? { shared_revision: access.role_revision } : {}) });
      case "conversation.alias.set":
        return setParticipantAlias(this.hub, body, { device, platform: access.platform, admin: role === "admin", relay: fromRelay });
      case relistenMembersOp: {
        const result = conversationRelistenMembers(this.hub, body.record_id, {
          device, platform: access.platform, privateRead: role === "admin" && !fromRelay,
        });
        if (Buffer.byteLength(JSON.stringify(result)) > (fromRelay ? relayProjectionBytes : directProjectionBytes)) {
          return fail(413, "转写超过响应上限");
        }
        return ok(result);
      }
      case relistenSetOp:
        if (access.platform !== "mac" && access.platform !== "windows" && access.platform !== "android") return this.denied(device, op);
        return setConversationRelisten(this.hub, body, {
          device, platform: access.platform, privateRead: role === "admin" && !fromRelay,
        });
      case "sync": {
        const cursor = cursorOf(body.cursor);
        const includeExclusions = access.platform === "android" && body.summary_exclusions === true;
        if (includeExclusions && !this.hub.frozen) {
          const owners = androidAudioOwners(this.sql, device);
          this.sql.transaction(() => {
            enqueueSummaryExclusions(this.hub, device, owners, this.clock());
            enqueueRepairedAndroidDeletions(this.sql, device, owners);
          }).immediate();
        }
        const aliases = access.platform === "android" && body.participant_aliases === 1;
        let library;
        if (access.platform === "android" && !fromRelay && !this.hub.frozen && this.deps.backupReport) {
          const report = acceptPhoneReport(body.phone_backup, this.clock());
          if (role === "view" && report) {
            this.phoneBackups.set(device, { revision: access.role_revision, report });
            // Only a viewer may learn the last writer status and its own
            // record count. Never expose another device's counts or the path.
            const snapshot = this.deps.backupReport();
            const join = snapshot?.status.target === "drive" ? this.deps.driveInbox?.describe(device, access, true)?.join : undefined;
            if (snapshot) library = { ...snapshot.status, records: snapshot.counts?.get(device), ...(join ? { join } : {}) };
          } else this.phoneBackups.delete(device);
        }
        return ok({ ...this.hub.deviceChanges(device, cursor, includeExclusions, aliases), language: readGeneral(this.hub).language,
          ...(library ? { library_backup: library } : {}),
          ...(aliases ? { participant_aliases: 1 } : {}),
          ...(access.platform === "android" && !this.hub.frozen && body.conversation_relisten === 1 ? relistenCapability : {}) });
      }
      case "sync.ack":
        acknowledgeDeviceChanges(this.sql, device, cursorOf(body.cursor),
          access.platform === "android", access.platform === "android" && body.summary_exclusions === true,
          access.platform === "android" && body.participant_aliases === 1);
        return ok({ ok: true });
      case "audio.sync": return ok(access.platform === "android" && body.device_local_audio === true
        ? this.audio.explicitCleanup(device) : {
          ...this.audio.sync(device),
          ...(local && local_only && access.platform === "mac" && !this.hub.frozen && body.local_terms === 1
            ? { transcription_terms: localTranscriptionTerms(this.hub, this.clock()) } : {}),
          ...((access.platform === "mac" || access.platform === "windows") && !this.hub.frozen && body.conversation_relisten === 1 ? relistenCapability : {}),
        });
      case "audio.sync.ack": return ok(this.audio.ack({ ...body, device }));
      case "audio.embeddings": return ok(this.audio.embeddings({ ...body, device }, device));
      case "audio.skipped": return ok(this.audio.skipped(body.conversation_ref, device));
      case "audio.samples": return ok(this.audio.uploadSamples(body, device));
      case "audio.lines": return ok(this.audio.lines({ ...body, device }, device));
      case "conversations": return ok({ conversations: this.conversations(device, body, access.platform === "android" && body.device_local_summary === true), summary_max_points: SUMMARY_MAX_POINTS,
        ...(access.platform === "android" && body.device_local_summary === true ? { summary_max_records: DeviceService.summaryBatchRoots } : {}),
        ...(access.platform === "android" ? this.conversationTerms(device, body.known_terms_hash) : {}) });
      case "conversations.put": return ok(this.putConversations(device, body, access.platform === "android"));
      case "collector.status": return ok(this.saveCollectorStatus(device, body));
      case "timeline.catch-up": return ok(this.catchUpToday(device, body));
      case "timeline.organize-now": return this.organizeToday(device);
      case "timeline.organize-status": return ok(this.organizeStatus(body));
      case "status.get": {
        if (this.deps.getStatus) return ok(this.deps.getStatus(role));
        const snapshot = this.viewerStatus?.(device) ?? hubStatus(this.hub, { sourceDevice: device, port: null, lanPort: this.open ? this.lanPort : null, now: this.clock(), relay: this.relay.status() });
        return ok(role === "admin" ? snapshot : { ...snapshot, database: { ...snapshot.database, file: null } });
      }
      default: return fail(400, "设备操作无效");
    }
  }
}
