// Additive migration like conversationRelistenSchema. Frozen v19 copies are never migrated.
export const cutSchema = `
CREATE TABLE IF NOT EXISTS cut_ops(
  op TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL,
  expires INTEGER NOT NULL, request_mac TEXT NOT NULL, plan_mac TEXT, commit_mac TEXT,
  seq INTEGER UNIQUE, deleted_count INTEGER
);
CREATE TABLE IF NOT EXISTS cut_locks(
  owner TEXT NOT NULL, origin TEXT NOT NULL, op TEXT NOT NULL, PRIMARY KEY(owner,origin)
);
CREATE TABLE IF NOT EXISTS cut_origins(
  owner TEXT NOT NULL, origin TEXT NOT NULL, generation INTEGER NOT NULL,
  epoch TEXT NOT NULL, ranges TEXT NOT NULL, PRIMARY KEY(owner,origin)
);
CREATE TABLE IF NOT EXISTS cut_roots(
  root TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  owner TEXT NOT NULL, origin TEXT NOT NULL, start_us INTEGER NOT NULL, end_us INTEGER NOT NULL, lines TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cut_targets(
  op TEXT NOT NULL, root TEXT NOT NULL, owner TEXT NOT NULL, origin TEXT NOT NULL, generation INTEGER NOT NULL,
  start_us INTEGER NOT NULL, end_us INTEGER NOT NULL, versions TEXT NOT NULL, manifest TEXT NOT NULL,
  PRIMARY KEY(op,root)
);
CREATE TABLE IF NOT EXISTS cut_history(
  session_id TEXT NOT NULL, source_id TEXT NOT NULL, op TEXT NOT NULL, remote_id TEXT NOT NULL,
  PRIMARY KEY(session_id,source_id)
);
CREATE TABLE IF NOT EXISTS cut_fragments(
  op TEXT NOT NULL, root TEXT NOT NULL, ordinal INTEGER NOT NULL, new_id TEXT NOT NULL UNIQUE, new_ref TEXT NOT NULL UNIQUE,
  start_us INTEGER NOT NULL, end_us INTEGER NOT NULL, PRIMARY KEY(op,root,ordinal)
);
CREATE TABLE IF NOT EXISTS cut_delivery(
  op TEXT NOT NULL, target TEXT NOT NULL, role TEXT NOT NULL, seq INTEGER NOT NULL, phase TEXT NOT NULL,
  error_code TEXT, acked_seq INTEGER, PRIMARY KEY(op,target,role), UNIQUE(target,role,seq)
);
CREATE TABLE IF NOT EXISTS cut_keys(
  version INTEGER PRIMARY KEY, hub TEXT NOT NULL, verifier BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS cut_refs(
  source TEXT NOT NULL, version INTEGER NOT NULL, tag BLOB NOT NULL, id TEXT NOT NULL, PRIMARY KEY(source,version,tag)
);
CREATE TABLE IF NOT EXISTS cut_marks(
  owner TEXT NOT NULL, source TEXT NOT NULL, start_us INTEGER NOT NULL, end_us INTEGER NOT NULL,
  kind TEXT NOT NULL, version INTEGER NOT NULL, tag BLOB NOT NULL,
  PRIMARY KEY(owner,source,end_us,start_us,kind,version,tag)
) WITHOUT ROWID;
`;

// Only the preview service accepts registrations. Keep the existing root
// layout intact for older v19 databases and the recovery ledger.
export const registrationSchema = `
CREATE TABLE IF NOT EXISTS cut_tracks(
  root TEXT PRIMARY KEY REFERENCES cut_roots(root) ON DELETE CASCADE,
  manifest TEXT NOT NULL, tracks TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cut_roots_origin ON cut_roots(owner,origin,root);
`;
