import { normalizeDeviceName } from "../../../packages/record/device-name.ts";
import { receiptTransaction, receiptWritten } from "../history-durability.ts";
import { createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from "node:crypto";
import type { HubDB } from "../db.ts";
import { auditSecurity } from "../security-audit.ts";
import { base32, base64url, deviceID, WireError } from "./envelope.ts";
import { devicePermissionDenied, isPairingRole, projectionRoles, type DeviceRole } from "./permissions.ts";
import { touchProjectionDay } from "./projection-store.ts";
import { localDateString } from "../local-date.ts";
import { rememberAndroidPairing } from "./summary-exclusions.ts";

type SQL = HubDB["db"];
type Actor = { actor?: string; force?: boolean; now?: number };
const lastAdmin = "不能移除最后一台管理设备";

export const deviceSchema = `
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, public_key BLOB NOT NULL,
  paired_at TEXT NOT NULL, last_seen TEXT NOT NULL
);
-- 只留分配过的 ID，防止重新配对复用已移除设备的身份。
CREATE TABLE IF NOT EXISTS issued_device_ids (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS device_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, kind TEXT NOT NULL,
  record_id TEXT NOT NULL, source TEXT, source_ref TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS device_changes_device_seq ON device_changes(device, seq);
CREATE INDEX IF NOT EXISTS records_device ON records(device);
PRAGMA user_version=13;
`;

// A separate grant keeps the wire role at "view" for existing phones. Pin it to
// this permission revision so a demotion, restore or re-grant cannot revive old writes.
export const sharedManagementSchema = `
  CREATE TABLE IF NOT EXISTS device_shared_management (
    device TEXT PRIMARY KEY, role_revision INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS device_shared_writes (
    device TEXT NOT NULL, revision INTEGER NOT NULL, mutation_id TEXT NOT NULL,
    PRIMARY KEY(device,revision,mutation_id)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS shared_management_forget AFTER DELETE ON device_shared_management BEGIN
    DELETE FROM device_shared_writes WHERE device=OLD.device;
  END;
  CREATE TRIGGER IF NOT EXISTS shared_management_revoke AFTER DELETE ON devices BEGIN
    DELETE FROM device_shared_management WHERE device=OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS shared_management_revision AFTER UPDATE OF role_revision, role ON devices
    WHEN NEW.role_revision<>OLD.role_revision OR NEW.role<>OLD.role BEGIN
    DELETE FROM device_shared_management WHERE device=OLD.id;
  END;
`;

const sharedGrant = `d.role='view' AND d.platform='android' AND d.role_revision>0 AND EXISTS (
  SELECT 1 FROM device_shared_management g WHERE g.device=d.id AND g.role_revision=d.role_revision)`;

export function deviceList(hub: HubDB, local = true) {
  return hub.db.prepare<[], {
    id: string; name: string; platform: string; paired_at: string; last_seen: string | null;
    records: number; pending_changes: number; role: DeviceRole; granted: number;
  }>(`
    SELECT d.id, d.name, d.platform, d.paired_at, d.last_seen, (${sharedGrant}) AS granted,
      (SELECT COUNT(*) FROM records r WHERE r.device=d.id) AS records,
      (SELECT COUNT(*) FROM device_changes c WHERE c.device=d.id) AS pending_changes, d.role
    FROM devices d ORDER BY d.paired_at, d.id
  `).all().map(({ granted, ...d }) => d.platform === "android" && (local || granted)
    ? { ...d, manage_shared: !!granted } : d);
}

export function deviceAccess(sql: SQL, id: string) {
  return sql.prepare<[string], { role: DeviceRole; role_revision: number; projection_reset: number; platform: string; local_only: number; manage_shared: number }>(
    `SELECT role,role_revision,projection_reset,platform,local_only,(${sharedGrant}) AS manage_shared FROM devices d WHERE d.id=?`,
  ).get(id);
}

export function allocateDeviceID(sql: SQL, platform: "mac" | "windows" | "android" | "agent" | "watch") {
  const prefix = platform === "windows" ? "win" : platform;
  const allocate = sql.prepare("INSERT OR IGNORE INTO issued_device_ids VALUES(?)");
  let id: string;
  do { id = `${prefix}-${base32(randomBytes(5))}`; } while (!allocate.run(id).changes);
  return id;
}

export function registerLocalWindowsDevice(sql: SQL, id: string, key: Buffer, now: number) {
  return receiptTransaction(sql, () => {
    const existing = sql.prepare<[string, Buffer], { id: string; public_key: Buffer; platform: string; role: DeviceRole; local_only: number }>(
      "SELECT id, public_key, platform, role, local_only FROM devices WHERE id=? OR public_key=? LIMIT 2",
    ).all(id, key);
    const [device] = existing;
    if (existing.length === 1 && device?.id === id && device.platform === "windows" &&
        device.role === "admin" && device.local_only === 1 && device.public_key.equals(key)) return { windows_device_id: id };
    if (existing.length || !sql.prepare("INSERT OR IGNORE INTO issued_device_ids VALUES(?)").run(id).changes) {
      auditSecurity(sql, "device.local_register", { ok: false, code: "key_conflict", now });
      return null;
    }
    const at = new Date(now).toISOString();
    sql.prepare(`INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only)
      VALUES(?, 'Tacit Windows', 'windows', ?, ?, ?, 'admin', 1)`).run(id, key, at, at);
    receiptWritten(sql);
    auditSecurity(sql, "device.local_register", { target: id, code: "admin", now });
    touchProjectionDay(sql, localDateString(now));
    return { windows_device_id: id };
  });
}

export function registerLocalDevices(sql: SQL, agentKey: Buffer, macKey: Buffer | null, now: number) {
  return receiptTransaction(sql, () => {
    const find = sql.prepare<[Buffer], { id: string; platform: string; role: DeviceRole; local_only: number; bootstrap_agent_id: string | null }>(
      "SELECT id, platform, role, local_only, bootstrap_agent_id FROM devices WHERE public_key=? ORDER BY id LIMIT 2");
    const agents = find.all(agentKey), macs = macKey ? find.all(macKey) : [];
    const [agent] = agents, [mac] = macs;
    const usableAgent = agents.length === 1 && agent?.platform === "agent" && agent.role === "agent" && agent.local_only === 1;
    const existingPair = usableAgent && macs.length === 1 && mac?.platform === "mac" &&
      mac.local_only === 1 && mac.bootstrap_agent_id === agent.id;
    const agentAlreadyPaired = usableAgent && macKey && !macs.length &&
      sql.prepare("SELECT 1 FROM devices WHERE platform='mac' AND bootstrap_agent_id=?").get(agent.id);
    if ((agents.length && !usableAgent) || (macs.length && !existingPair) || agentAlreadyPaired) {
      auditSecurity(sql, "device.local_register", { ok: false, code: "key_conflict", now });
      return null;
    }
    if (existingPair) return { mac_device_id: mac.id, agent_device_id: agent.id };
    if (usableAgent && !macKey) return { agent_device_id: agent.id };

    receiptWritten(sql);
    const at = new Date(now).toISOString();
    const insert = sql.prepare(`INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only,bootstrap_agent_id)
      VALUES(?,?,?,?,?,?,?,1,?)`);
    const agentId = agent?.id ?? allocateDeviceID(sql, "agent");
    if (!agent) {
      insert.run(agentId, "Tacit AI", "agent", agentKey, at, at, "agent", null);
      auditSecurity(sql, "device.local_register", { target: agentId, code: "agent", now });
    }
    if (!macKey) return { agent_device_id: agentId };
    const macId = allocateDeviceID(sql, "mac");
    insert.run(macId, "Tacit Mac", "mac", macKey, at, at, "admin", agentId);
    auditSecurity(sql, "device.local_register", { target: macId, code: "admin", now });
    touchProjectionDay(sql, localDateString(now));
    return { mac_device_id: macId, agent_device_id: agentId };
  });
}

/** 低阶点（全零等）协商出全零密钥，OpenSSL 会拒绝；这里同步试一次，避免登记出无法通信的僵尸设备。 */
function usableX25519(raw: Buffer) {
  try {
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") }, format: "jwk" });
    diffieHellman({ privateKey: generateKeyPairSync("x25519").privateKey, publicKey });
    return true;
  } catch { return false; }
}

/** Called in the authenticated operation transaction, including the mailbox receipt if present. */
export function enrollRemoteAgent(sql: SQL, parent: string, agentPK: unknown, now: number) {
  const key = base64url(agentPK, 32);
  if (!key || !usableX25519(key)) throw new WireError(400, "Agent 公钥无效");
  const existing = sql.prepare<[Buffer], { id: string; platform: string; role: DeviceRole; local_only: number; bootstrap_agent_id: string | null }>(
    "SELECT id, platform, role, local_only, bootstrap_agent_id FROM devices WHERE public_key=? LIMIT 2",
  ).all(key);
  const [agent] = existing;
  if (existing.length) {
    if (existing.length === 1 && agent?.platform === "agent" && agent.role === "agent" &&
        agent.local_only === 0 && agent.bootstrap_agent_id === parent) return agent.id;
    throw new WireError(409, "公钥已用于其他设备");
  }

  // Local bootstrap keeps its Mac -> Agent link; remote Agent rows use the field for their parent Mac.
  const id = allocateDeviceID(sql, "agent"), at = new Date(now).toISOString();
  sql.prepare(`INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only,bootstrap_agent_id)
    VALUES(?, 'Tacit AI', 'agent', ?, ?, ?, 'agent', 0, ?)`).run(id, key, at, at, parent);
  receiptWritten(sql);
  return id;
}

function targetDevice(sql: SQL, id: unknown) {
  if (typeof id !== "string" || !deviceID.test(id)) throw new WireError(400, "设备 ID 无效");
  const target = deviceAccess(sql, id);
  if (!target) throw new WireError(404, "设备不存在");
  return { id, ...target };
}

function protectLastAdmin(sql: SQL, role: DeviceRole, force = false) {
  if (role === "admin" && !force && !sql.prepare("SELECT 1 FROM devices WHERE role='admin' LIMIT 1 OFFSET 1").get()) {
    throw new WireError(409, lastAdmin);
  }
}

function clearDeviceReceipts(sql: SQL, id: string, activeOnly: boolean) {
  sql.prepare(`DELETE FROM relay_receipts WHERE EXISTS (
    SELECT 1 FROM relay_mailboxes WHERE space=relay_receipts.space AND up=relay_receipts.up AND device=? AND (NOT ? OR state IN ('active','pair_reply'))
  )`).run(id, Number(activeOnly));
}

export function renameDevice(sql: SQL, id: unknown, input: unknown) {
  const name = normalizeDeviceName(input);
  if (!name) throw new WireError(400, "设备名称无效");
  return receiptTransaction(sql, () => {
    const target = targetDevice(sql, id);
    if (target.role === "agent" || !["mac", "windows", "android", "watch"].includes(target.platform))
      throw new WireError(403, devicePermissionDenied);
    if (sql.prepare("UPDATE devices SET name=? WHERE id=? AND name<>?").run(name, target.id, name).changes) receiptWritten(sql);
    return { id: target.id, name };
  });
}

export function updateDeviceRole(sql: SQL, id: unknown, role: unknown, options: Actor & { manageShared?: unknown } = {}) {
  if (!isPairingRole(role)) throw new WireError(400, "设备角色无效");
  return receiptTransaction(sql, () => {
    const target = targetDevice(sql, id);
    const manage = options.manageShared;
    if (manage !== undefined && typeof manage !== "boolean") throw new WireError(400, "共享记录权限无效");
    const local = !options.actor || deviceAccess(sql, options.actor)?.local_only === 1;
    if (manage !== undefined && (role !== "view" || target.platform !== "android" || manage && !local))
      throw new WireError(403, devicePermissionDenied);
    if (target.role === role && !!target.manage_shared === !!manage) return { id: target.id, role };
    if (target.platform === "watch" || target.role === "agent" || (options.actor && role === "admin")) {
      throw new WireError(403, devicePermissionDenied);
    }
    if (target.platform === "android" && role === "admin") throw new WireError(403, devicePermissionDenied);
    protectLastAdmin(sql, target.role, options.force);
    const reset = role === "collect" && projectionRoles(target.role);
    if (target.role === role) sql.prepare("UPDATE devices SET role_revision=role_revision+1 WHERE id=?").run(target.id);
    else sql.prepare(`UPDATE devices SET role=?,role_revision=role_revision+1,projection_reset=?,
      projection_cursor=0,projection_epoch=0,projection_window_from=NULL,projection_window_until=NULL WHERE id=?`)
      .run(role, Number(reset), target.id);
    if (manage) sql.prepare("INSERT INTO device_shared_management(device,role_revision) SELECT id,role_revision FROM devices WHERE id=?")
      .run(target.id);
    receiptWritten(sql);
    clearDeviceReceipts(sql, target.id, true);
    if (target.role === "admin") revokeRemoteAgents(sql, target.id, options);
    if (projectionRoles(role)) touchProjectionDay(sql, localDateString(options.now ?? Date.now()));
    auditSecurity(sql, "device.role_change", { ...options, target: target.id, code: (target.manage_shared ? "manage_shared" : target.role) + ":" + (manage ? "manage_shared" : role) });
    return { id: target.id, role };
  });
}

function deleteDevice(sql: SQL, id: string, options: Actor, code?: string) {
  rememberAndroidPairing(sql, id);
  sql.prepare("DELETE FROM device_changes WHERE device=?").run(id);
  clearDeviceReceipts(sql, id, false);
  sql.prepare(`UPDATE relay_mailboxes SET state='revoked', token=NULL, move_body=NULL, move_id=NULL WHERE device=?`).run(id);
  sql.prepare("DELETE FROM devices WHERE id=?").run(id);
  sql.prepare("DELETE FROM distill_state WHERE k=?").run(`collector_status:${id}`);
  auditSecurity(sql, "device.remove", { ...options, target: id, code });
}

function revokeRemoteAgents(sql: SQL, parent: string, options: Actor) {
  const agents = sql.prepare<[string], { id: string }>(`
    SELECT id FROM devices WHERE platform='agent' AND role='agent' AND local_only=0 AND bootstrap_agent_id=?
  `).all(parent);
  for (const { id } of agents) deleteDevice(sql, id, options, "parent_revoked");
}

export function removeDevice(sql: SQL, id: unknown, options: Actor = {}) {
  return receiptTransaction(sql, () => {
    const target = targetDevice(sql, id);
    protectLastAdmin(sql, target.role, options.force);
    if (target.role === "admin") revokeRemoteAgents(sql, target.id, options);
    deleteDevice(sql, target.id, options);
    receiptWritten(sql);
    return { deleted: true };
  });
}
