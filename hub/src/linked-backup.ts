import { once } from "node:events";
import { isAbsolute } from "node:path";
import { ownLibraryStatus } from "./backup-coverage.ts";
import { desktopOriginals, linkedRecordingLocations } from "./backup-originals.ts";
import { deviceID, maxEnvelopeBytes, object } from "./devices/envelope.ts";
import { acquireBackupWork, makeBackupWork } from "./history-access.ts";
import { linkedRecordingDirectory } from "./hub-binding.ts";
import { recordingArchiveName, recordingFile, recordingSecret, validSlot, writeRecordings } from "./linked-archive.ts";
import { limitReceipts, type AudioProof } from "./linked-audio-proof.ts";
import { archiveReceipts, readProfile, saveProfile, type Id, type Issue, type Profile, type Progress } from "./linked-backup-state.ts";
import { uploadLinked, type Message, type Send } from "./linked-upload.ts";

const actions = ["status", "prepare", "enable", "run", "scheduled", "stop", "archive-enable", "archive-disable"] as const;
type Session = Id & { action: typeof actions[number]; slot?: string; archive_session?: string };
type Result = Progress & { available: boolean; enabled: boolean; slot?: string; file?: string; secret?: string;
  archive_available?: boolean; archive_session?: string; library_backup?: ReturnType<typeof ownLibraryStatus> };
type Exchange = (request: Message) => Promise<unknown>;
const validSession = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const problem = (code: Issue) => Object.assign(new Error(code), { code });
const rejectedRead = problem("changed"), rejectedDaily = problem("changed");
const issueOf = (error: unknown): Issue => {
  const code = (error as { code?: string })?.code;
  if (code === "backup_database_in_use") return "busy";
  if (code === "waiting" || code === "empty" || code === "changed") return code;
  return "failed";
};
function session(value: unknown, windows: boolean): Session {
  const row = object(value);
  if (!row || typeof row.action !== "string" || !actions.some(action => action === row.action) ||
      !Number.isSafeInteger(row.generation) || Number(row.generation) < 1 ||
      typeof row.device_id !== "string" || !deviceID.test(row.device_id) || !row.device_id.startsWith(windows ? "win-" : "mac-") ||
      typeof row.hub_id !== "string" || !/^[a-z2-7]{26}$/.test(row.hub_id) ||
      (row.action === "archive-enable" ? !validSession(row.archive_session) : row.archive_session !== undefined) ||
      (["enable", "prepare", "archive-enable"].includes(row.action) ? !validSlot(row.slot) : row.slot !== undefined)) throw problem("changed");
  return { action: row.action as Session["action"], generation: Number(row.generation), hub_id: row.hub_id,
    device_id: row.device_id, slot: row.slot as string | undefined, archive_session: row.archive_session as string | undefined };
}

function proofOf(data: Message): AudioProof {
  const valid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
  const { allowed, revision, expired = [] } = data;
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
      !Array.isArray(allowed) || !Array.isArray(expired) || allowed.length + expired.length > limitReceipts ||
      ![...allowed, ...expired].every(item => item && typeof item.id === "string" && valid.test(item.id) && typeof item.root === "string" &&
        valid.test(item.root) && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end))) throw problem("failed");
  return { revision, allowed, expired };
}

type Job = { directory: string; root: string; profile: Profile; audio: Buffer; windows: boolean; active: () => void; send: Send };

async function deliver({ directory, root, profile, audio, windows, active, send }: Job) {
  const { slot } = profile;
  const { revision, allowed, expired = [] } = proofOf(await send({ action: "proof", slot }));
  const scratch = makeBackupWork(directory, "backup");
  try {
    const pack = writeRecordings(scratch.path, root, profile.device_id, allowed, audio, windows, profile.key, active,
      undefined, new Set(expired.map(row => row.id)));
    const { last } = await uploadLinked(pack, slot, revision, send);
    return { last, recordings: pack.recordings, pending: pack.pending };
  } finally { scratch.close(); }
}

async function archive({ directory, root, profile, audio, windows, active, send }: Job,
  verify: boolean, now: number, confirmed: () => void): Promise<Issue | undefined> {
  const { slot, key } = profile;
  // A rolling finish consumes its proof. Never reuse it or a previous run's
  // list of allowed recordings, even when resuming an interrupted file.
  const { revision, allowed, expired = [] } = proofOf(await send({ action: "proof", slot }));
  // The archive can be disabled and re-enabled without changing the daily
  // slot. Check after proof so even a switch immediately before proof can't
  // attach an old consent to the new target. The inbox fences later changes.
  const current = await send({ action: "status" });
  if (!validSession(profile.archive_session) || current.available !== true || current.slot !== slot ||
      current.archive !== true || current.archive_session !== profile.archive_session) throw problem("changed");
  const receipts = archiveReceipts(directory, audio.toString("hex"));
  const audit = profile.archive_audit;
  const due = verify || !audit || !(audit.at <= now && now - audit.at < 86_400_000);
  const auditOnly = new Set(expired.map(row => row.id));
  const candidates = linkedRecordingLocations(root, [...allowed, ...expired], receipts.hasPending || receipts.hasWarnings || due)
    .map(({ date, receipt }) => ({ receipt, date: auditOnly.has(receipt.id) ? undefined : date,
      name: recordingArchiveName(key, slot, receipt) }));
  // One additional read per day, including after local expiry. This checks
  // the full ciphertext on the main computer, never a provider upload.
  const names = candidates.map(row => row.name);
  const retry = verify ? receipts.warning(names) : undefined;
  const probe = retry ?? (due ? receipts.next(names, audit?.after) : undefined);
  const advance = () => {
    if (due && !retry) profile.archive_audit = { at: now, after: probe ?? audit?.after };
  };
  let issue: Issue | undefined;
  for (const { receipt, date, name } of candidates) {
    let previous;
    try { previous = receipts.read(name, !date && name !== probe); }
    catch {
      issue = "failed";
      if (name === probe) receipts.warn(name);
      continue;
    }
    if (name === probe && !previous) { issue = "failed"; receipts.warn(name); continue; }
    if (previous?.confirmed && !verify && name !== probe) continue;
    if (previous && !previous.confirmed && receipts.warned(name) && name !== probe) continue;
    if (previous) {
      let head;
      try { head = await send({ action: "archive-read", slot, name, head: true, revision }); }
      catch (error) {
        // A replaced object can produce a conflict instead of a digest.
        // Stop this job (the proof could also have changed), but let the
        // next fresh daily proof check a different recording.
        if (error === rejectedRead) {
          receipts.warn(name);
          if (name === probe) advance();
        }
        throw error;
      }
      if (head.found === true && head.bytes === previous.bytes && head.tag === previous.tag) {
        receipts.resolve(name);
        if (!previous.confirmed) {
          confirmed();
          receipts.save(name, previous, true);
        }
        continue;
      }
      // Neither overwrite a namesake nor recreate a previously confirmed
      // file that the owner may have removed from the drive.
      if (head.found !== false || previous.confirmed || !date) {
        issue = "changed";
        receipts.warn(name);
        continue;
      }
    }
    if (!date) continue;
    const scratch = makeBackupWork(directory, "backup");
    try {
      let pack;
      try { pack = writeRecordings(scratch.path, root, profile.device_id, [receipt], audio, windows, key, active, date); }
      catch (error) {
        active();
        if (issueOf(error) !== "empty") issue = "failed";
        continue;
      }
      if (!previous) {
        const head = await send({ action: "archive-read", slot, name, head: true, revision });
        if (head.found !== false) { issue = "changed"; continue; }
      }
      const saved = await uploadLinked(pack, slot, revision, send, {
        name, beforeFinish: row => receipts.save(name, row, false),
      });
      confirmed();
      receipts.save(name, saved, true);
    } finally { scratch.close(); }
  }
  advance();
  return issue ?? (receipts.warning(names) ? "changed" : undefined);
}

function describe(profile: Profile): Result {
  const { slot, enabled, last, recordings, pending, issue, archive_enabled, archive_last, archive_count, archive_issue } = profile;
  return { slot, enabled, available: false, file: recordingFile(slot), last, recordings, pending, issue,
    archive_enabled: enabled && archive_enabled, archive_last, archive_count, archive_issue };
}

export async function linkedBackup(directory: string, input: unknown, exchange: Exchange, source = desktopOriginals(directory),
  now = Date.now()): Promise<Result> {
  let release: (() => void) | undefined, audio: Buffer | undefined;
  const result: Result = { enabled: false, available: false };
  try {
    const identity = session(input, source.windows), { action, generation, hub_id, device_id } = identity;
    const check = () => {
      try { return linkedRecordingDirectory(directory, identity, source.windows); }
      catch { throw problem("changed"); }
    };
    const root = check();
    const protectedKey = () => (audio ??= source.audioKey()).toString("hex");
    if (action !== "status") release = acquireBackupWork(directory, "backup");
    let profile = readProfile(directory, protectedKey, identity, action === "scheduled");
    // A late daily response must not revive a stopped or replaced plan, or
    // start the archive half of the same job under stale consent.
    let expected = profile && { ...profile };
    const active = () => {
      check();
      if (!expected || action === "status") return;
      const saved = readProfile(directory, protectedKey, identity, expected.enabled);
      if (!saved || saved.slot !== expected.slot || saved.key !== expected.key || saved.enabled !== expected.enabled ||
          saved.archive_enabled !== expected.archive_enabled || saved.archive_session !== expected.archive_session) {
        throw problem("changed");
      }
    };
    const persist = (row: Profile) => {
      active();
      saveProfile(directory, protectedKey(), row);
      expected = { ...row };
    };
    const send: Send = async request => {
      active();
      const reply = object(await exchange(request));
      active();
      if (reply?.status === 503) throw problem("waiting");
      if (reply?.status === 409 && request.action === "archive-read") throw rejectedRead;
      if (reply?.status === 409 && request.action === "begin") throw rejectedDaily;
      if ([401, 403, 409].includes(Number(reply?.status))) throw problem("changed");
      const data = object(reply?.body);
      if (reply?.status !== 200 || !data) throw problem("failed");
      return data;
    };
    if (profile) Object.assign(result, describe(profile));
    if (action === "stop" || action === "archive-disable") {
      if (!profile) return result;
      profile.archive_enabled = false;
      profile.archive_session = undefined;
      profile.archive_issue = undefined;
      if (action === "stop") { profile.enabled = false; profile.issue = undefined; }
      persist(profile);
      return describe(profile);
    }
    const daily = action !== "archive-enable" && (action !== "scheduled" || !!profile?.issue || !profile?.last ||
      !(Date.parse(profile.last) <= now && now - Date.parse(profile.last) < 86_400_000));
    if (action === "scheduled" && (!profile?.enabled || (!daily && !profile.archive_enabled))) return result;
    if (action === "prepare" && profile && profile.slot === identity.slot) {
      return { ...result, secret: profile.key };
    }
    const status = await send({ action: "status" });
    if (action === "status") result.library_backup = ownLibraryStatus(status.library_backup);
    if (status.available === false) {
      if (profile?.enabled && action !== "status") persist({ ...profile, enabled: false, archive_enabled: false, issue: "changed" });
      return { ...result, enabled: false, archive_enabled: false, ...(profile?.enabled ? { issue: "changed" } : {}) };
    }
    if (status.available !== true || !validSlot(status.slot) || status.file !== recordingFile(status.slot)) throw problem("failed");
    const slot = status.slot;
    if (profile && slot !== profile.slot) {
      if (profile.enabled && action !== "status") persist({ ...profile, enabled: false, archive_enabled: false, issue: "changed" });
      profile = undefined;
      Object.assign(result, { enabled: false, last: undefined, recordings: undefined, pending: undefined, issue: "changed",
        archive_enabled: false, archive_issue: undefined, archive_last: undefined, archive_count: undefined });
    }
    const archiveAvailable = status.archive === true && validSession(status.archive_session);
    Object.assign(result, { available: true, slot, file: recordingFile(slot), archive_available: archiveAvailable,
      archive_session: archiveAvailable ? status.archive_session : undefined });
    const changed = profile?.archive_enabled && (!archiveAvailable || profile.archive_session !== result.archive_session);
    if (changed) Object.assign(result, { archive_enabled: false, archive_issue: "changed" });
    if (action === "status") return result;
    if (identity.slot && slot !== identity.slot) throw problem("changed");
    if (action === "prepare") {
      const key = recordingSecret();
      persist({ hub_id, device_id, generation, slot, key, enabled: false });
      return { ...result, secret: key, issue: undefined };
    }
    if (!profile || profile.slot !== slot) throw problem("changed");
    if (action === "enable") {
      if (!profile.enabled) profile.archive_enabled = false;
      profile.enabled = true;
      persist(profile);
      result.enabled = true;
    }
    if (!profile.enabled) throw problem("changed");
    if (action === "archive-enable") {
      if (!archiveAvailable || identity.archive_session !== result.archive_session) throw problem("changed");
      profile.archive_enabled = true;
      profile.archive_session = result.archive_session;
      profile.archive_issue = undefined;
      persist(profile);
      result.archive_enabled = true;
    } else if (changed) {
      profile.archive_enabled = false;
      profile.archive_issue = "changed";
      persist(profile);
    }
    const job = { directory, root, profile, audio: audio!, windows: source.windows, active, send };
    let dailyConflict = false;
    if (daily) {
      try {
        Object.assign(profile, await deliver(job), { issue: undefined });
      } catch (error) {
        dailyConflict = error === rejectedDaily;
        if (issueOf(error) === "empty") profile.pending = (error as { pending: number }).pending;
        profile.issue = issueOf(error);
      }
      persist(profile);
    }
    // A conflict starting the replaceable daily file leaves it untouched.
    // The independent archive still has to acquire a fresh proof and session.
    if (profile.archive_enabled && (!daily || !profile.issue || profile.issue === "empty" || dailyConflict)) {
      const previous = profile.archive_issue, audit = profile.archive_audit;
      let count = 0;
      try {
        profile.archive_issue = await archive(job, action === "run", now, () => {
          // Keep confirmed progress even if the process stops during the
          // next file. An interrupted receipt update can still be verified.
          job.profile.archive_count = ++count;
          job.profile.archive_last = new Date(now).toISOString();
          persist(job.profile);
        });
      }
      catch (error) { profile.archive_issue = issueOf(error); }
      active();
      if (profile.archive_issue !== previous || audit !== profile.archive_audit) persist(profile);
    }
    return { ...describe(profile), available: true, archive_available: archiveAvailable, archive_session: result.archive_session };
  } catch (error) {
    return { ...result, issue: issueOf(error) };
  } finally { audio?.fill(0); release?.(); }
}

// Private, bounded, newline-delimited pipe. The native bridge fixes the
// destination, strips the secret after copying it, and never logs either pipe.
async function* lines() {
  let bytes = Buffer.alloc(0);
  for await (const part of process.stdin) {
    bytes = Buffer.concat([bytes, part]);
    let newline;
    while ((newline = bytes.indexOf(10)) !== -1) {
      if (newline > maxEnvelopeBytes) throw problem("failed");
      const data = bytes.subarray(0, newline);
      bytes = bytes.subarray(newline + 1);
      yield JSON.parse(data.toString("utf8"));
    }
    if (bytes.length > maxEnvelopeBytes) throw problem("failed");
  }
}

export async function runLinkedBackupCLI(args: string[]) {
  if (args.length !== 2 || args[0] !== "--data-dir" || !isAbsolute(args[1]!)) throw problem("failed");
  const input = lines();
  const next = async () => {
    const row = await input.next();
    if (row.done) throw problem("failed");
    return row.value;
  };
  const output = async (value: object) => {
    const line = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(line) > maxEnvelopeBytes) throw problem("failed");
    if (!process.stdout.write(line)) await once(process.stdout, "drain");
  };
  try {
    const result = await linkedBackup(args[1]!, await next(), async send => { await output({ send }); return next(); });
    await output({ result });
  } finally { await input.return(undefined); }
}
