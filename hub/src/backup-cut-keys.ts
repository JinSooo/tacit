import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "./backup-envelope.ts";
import { hasPassages, parseRevocations, revocations, type Revocations } from "./backup-revocations.ts";
import { openHistoryReadOnly } from "./db.ts";
import { openSecretStore, type SecretStore } from "./secrets/index.ts";
import { cutIdentity } from "./segment-cut-keys.ts";
import { committedCuts } from "./segment-cut-ledger-mirror.ts";
import { checkedKeys, type CutKeys } from "./segment-cut-marks.ts";

const label = "TACIT_CUT_V1_SECRET=";
const purpose = "cut-key-backup/v1";
const hex = /^[a-f0-9]{64}$/;
const blocked = () => Object.assign(new Error("backup_cut_unverified"), { code: "backup_cut_unverified" });
const readOnly = (): never => { throw blocked(); };

type Material = { hub: string; plan: string; fingerprints: [number, string][]; head?: { seq: number; digest: string };
  revocations?: Revocations };
type RecoveryMaterial = Material | { kind: "revocations"; revocations: Revocations };
type History = NonNullable<ReturnType<typeof committedCuts>>;
const cutDigest = (head: History, count = head.seq) =>
  createHash("sha256").update(JSON.stringify([head.hub, head.ops.slice(0, count)])).digest("hex");

// Only called by an explicit key export. This suffix travels with the user's
// separate recovery key. Never include it in a point, ledger or storage profile.
export function cutBackupSuffix(dir: string, store: Pick<SecretStore, "read">): string {
  const file = join(dir, "history.db");
  if (!existsSync(file)) return "";
  const key = store.read("db-key");
  if (!key) throw blocked();
  const db = openHistoryReadOnly(file, key);
  try {
    return db.transaction(() => {
      const ordinary = revocations(db);
      const encode = (material: RecoveryMaterial) => " # " + label + seal(material, key, purpose, label);
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_ops'").get() ||
          !db.prepare("SELECT 1 FROM cut_ops WHERE state='committed'").get()) {
        // Reuse the envelope already carried intact by Mac and Windows.
        // This variant has no cut keys and can never authorize a cut.
        return ordinary && (ordinary.seq || ordinary.legacy || hasPassages(db))
          ? encode({ kind: "revocations", revocations: ordinary }) : "";
      }
      const hub = cutIdentity(db);
      const plan = store.read("cut-plan");
      if (!hub || !plan || !hex.test(plan)) throw blocked();
      const known = checkedKeys({ db }, { hub, current: readOnly, read(version) {
        const value = store.read("cut-fingerprint-" + version);
        return value && hex.test(value) ? Buffer.from(value, "hex") : undefined;
      } });
      if (!known.size) throw blocked();
      const fingerprints: Material["fingerprints"] = Array.from(known, ([v, k]) => [v, k.toString("hex")]);
      // A portable file cannot receive later ledger updates. Anchor its
      // deletion history in the separately exported key, never the file itself.
      const history = committedCuts(db)!;
      const head = { seq: history.seq, digest: cutDigest(history) };
      return encode({ hub, plan, fingerprints, head, revocations: ordinary ?? undefined });
    })();
  } finally { db.close(); }
}

function material(input: string, key: string) {
  if (!input.includes(label)) return;
  try {
    const matches = [...input.matchAll(/#\s*TACIT_CUT_V1_SECRET=([A-Za-z0-9+/]+=*)(?=\s|#|$)/g)];
    if (matches.length !== 1) throw blocked();
    const value = unseal(matches[0]![1]!, key, purpose, label) as RecoveryMaterial;
    if (!value || typeof value !== "object" || ("kind" in value && value.kind !== "revocations")) throw blocked();
    return value;
  } catch { throw blocked(); }
}

export function recoveryRevocations(input: string, key: string) {
  const value = material(input, key);
  if (!value || !("revocations" in value)) return null;
  return parseRevocations(value.revocations);
}

/** Parse key material only after unlocking the selected database. Pin it to
 * the verified fingerprints. A pasted line never chooses a keychain account. */
export function cutRecovery(input: string, key: string, file: string) {
  const value = material(input, key);
  if (!value || "kind" in value) return;
  try {
    const { hub, plan, fingerprints, head } = value;
    if (typeof plan !== "string" || !hex.test(plan) || !Array.isArray(fingerprints)) throw blocked();
    const values = new Map(fingerprints);
    const keys: CutKeys = { hub, current: readOnly, read(version) {
      const value = values.get(version);
      return typeof value === "string" && hex.test(value) ? Buffer.from(value, "hex") : undefined;
    } };
    const db = openHistoryReadOnly(file, key);
    const accounts = new Map<string, string>();
    try {
      // A valid suffix is itself evidence of a deletion. Distinguish a point
      // predating that deletion from a key backup with no suffix (undefined).
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_ops'").get() ||
          !db.prepare("SELECT 1 FROM cut_ops WHERE state='committed'").get()) return null;
      if (!hub || cutIdentity(db) !== hub) throw blocked();
      if (head !== undefined) {
        if (!head || !Number.isSafeInteger(head.seq) || head.seq < 1 || !hex.test(head.digest)) throw blocked();
        const saved = committedCuts(db)!;
        // A sync client can roll back both the point and the mirror together.
        // A newer key vetoes that pair. A newer live mirror can still extend
        // an older key's known history, as it could before file export.
        if (saved.seq < head.seq) return null;
        if (cutDigest(saved, head.seq) !== head.digest) throw blocked();
      }
      const known = checkedKeys({ db }, keys);
      if (!known.size) throw blocked();
      for (const [version, secret] of known) accounts.set("cut-fingerprint-" + version, secret.toString("hex"));
      accounts.set("cut-plan", plan);
    } finally { db.close(); }
    return { keys, matchesPortableHead: (saved: History) =>
      !!head && head.seq === saved.seq && head.digest === cutDigest(saved), install(dir: string) {
      // Only after the watermark, empty destination and staged database have
      // passed validation. Retry safely after a crash, never replace a local key.
      const store = openSecretStore({ dataDir: dir });
      for (const [account, value] of accounts) {
        const current = store.read(account);
        if (current !== null && current !== value) throw blocked();
      }
      for (const [account, value] of accounts) {
        if (!store.create(account, value) && store.read(account) !== value) throw blocked();
      }
    } };
  } catch { throw blocked(); }
}
