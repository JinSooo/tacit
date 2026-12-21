import { randomBytes } from "node:crypto";
import type { HubDB } from "./db.ts";
import { openSecretStore, type SecretStore } from "./secrets/index.ts";
import type { CutKeys } from "./segment-cut-marks.ts";
import { check } from "./segment-cut-range.ts";

// A verified desktop restore keeps the original fingerprint namespace when the
// destination creates its own pairing identity. Never copy a device signing key.
export function cutIdentity(db: HubDB["db"]): string | undefined {
  return db.prepare<[], { id: string }>(`SELECT json_extract(v,'$') id FROM distill_state
    WHERE k IN ('cut_ledger_hub','device_hub_id') ORDER BY k='cut_ledger_hub' DESC LIMIT 1`).get()?.id;
}

// The hub identity may be bound for the first time after server startup.
// Never regenerate a missing key for an existing plan or fingerprint ledger.
export function segmentCutKeys(db: HubDB, dataDir: string, env: NodeJS.ProcessEnv) {
  let store: SecretStore | undefined;
  const read = (name: string, create = false) => {
    store ??= openSecretStore({ dataDir, env });
    let value = store.read(name);
    if (value === null && create) {
      const candidate = randomBytes(32).toString("hex");
      value = store.create(name, candidate) ? candidate : store.read(name);
    }
    if (value === null) return undefined;
    check(/^[0-9a-f]{64}$/.test(value));
    return Buffer.from(value, "hex");
  };
  const keys: CutKeys = {
    get hub() {
      const id = cutIdentity(db.db);
      check(id);
      return id;
    },
    read: version => read("cut-fingerprint-" + version),
    current(first) {
      const version = 1;
      const key = read("cut-fingerprint-" + version, first);
      check(key);
      return { version, key };
    },
  };
  return {
    keys,
    get planKey() {
      const key = read("cut-plan", !db.db.prepare("SELECT 1 FROM cut_ops LIMIT 1").get());
      check(key);
      return key;
    },
  };
}
