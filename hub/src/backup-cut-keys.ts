import { existsSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "./backup-envelope.ts";
import { openHistoryReadOnly } from "./db.ts";
import { openSecretStore, type SecretStore } from "./secrets/index.ts";
import { cutIdentity } from "./segment-cut-keys.ts";
import { checkedKeys, type CutKeys } from "./segment-cut-marks.ts";

const label = "TACIT_CUT_V1_SECRET=";
const purpose = "cut-key-backup/v1";
const hex = /^[a-f0-9]{64}$/;
const blocked = () => Object.assign(new Error("backup_cut_unverified"), { code: "backup_cut_unverified" });
const readOnly = (): never => { throw blocked(); };

type Material = { hub: string; plan: string; fingerprints: [number, string][] };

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
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_ops'").get() ||
          !db.prepare("SELECT 1 FROM cut_ops WHERE state='committed'").get()) return "";
      const hub = cutIdentity(db);
      const plan = store.read("cut-plan");
      if (!hub || !plan || !hex.test(plan)) throw blocked();
      const known = checkedKeys({ db }, { hub, current: readOnly, read(version) {
        const value = store.read("cut-fingerprint-" + version);
        return value && hex.test(value) ? Buffer.from(value, "hex") : undefined;
      } });
      if (!known.size) throw blocked();
      const fingerprints: Material["fingerprints"] = Array.from(known, ([v, k]) => [v, k.toString("hex")]);
      return " # " + label + seal({ hub, plan, fingerprints }, key, purpose, label);
    })();
  } finally { db.close(); }
}

/** Parse key material only after unlocking the selected database. Pin it to
 * the verified fingerprints. A pasted line never chooses a keychain account. */
export function cutRecovery(input: string, key: string, file: string) {
  if (!input.includes(label)) return;
  try {
    const matches = [...input.matchAll(/#\s*TACIT_CUT_V1_SECRET=([A-Za-z0-9+/]+=*)(?=\s|#|$)/g)];
    if (matches.length !== 1) throw blocked();
    const { hub, plan, fingerprints } = unseal(matches[0]![1]!, key, purpose, label) as Material;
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
      const known = checkedKeys({ db }, keys);
      if (!known.size) throw blocked();
      for (const [version, secret] of known) accounts.set("cut-fingerprint-" + version, secret.toString("hex"));
      accounts.set("cut-plan", plan);
    } finally { db.close(); }
    return { keys, install(dir: string) {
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
