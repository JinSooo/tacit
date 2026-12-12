import { DistillStore } from "../hub/src/distill/store.ts";
import { bigram, type HubDB } from "../hub/src/db.ts";

export const clock = Date.parse("2026-01-25T12:00:00Z");
export function seed(hub: HubDB, rows: number, linked: number, searchable = false) {
  const store = new DistillStore(hub);
  const repo = "/sample/copper-loom";
  store.upsertProject({ id: "woven", name: "Weaving Lab", keys: { repos: [repo], chats: [], hosts: [] } });
  store.upsertThread({ id: "weft", title: "Weft samples", project_id: "woven", status: "active", brief: "Samples ready" });
  const sql = hub.db;
  const record = sql.prepare(`INSERT INTO records(id,schema,device,source,kind,t_start,context,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
    VALUES (?,1,'mac','manual.note','event',?,?,'Sample notes',?,'{"method":"manual"}','normal',0,?,?)`);
  const link = sql.prepare("INSERT INTO frame_records(record_id,frame_id) VALUES (?,'samples')");
  const body = "Selecting sample fabrics. ".repeat(35);
  const fts = searchable ? sql.prepare("INSERT INTO records_fts(rowid,title,body) VALUES(?,?,?)") : undefined;
  const bodies = [body, body + " 织物样本"];
  const tokens = bodies.map(bigram);
  const insert = sql.transaction(() => {
    for (let i = 0; i < rows; i++) {
      const id = String(i).padStart(26, "0"), at = clock - i * 1000, iso = new Date(at).toISOString();
      const index = Number(searchable && i % 3 === 0);
      const row = record.run(id, iso, JSON.stringify(i % 8 === 0 ? { repo } : { app: "sample" }), bodies[index], iso, at);
      fts?.run(row.lastInsertRowid, "Sample notes", tokens[index]);
      if (i < linked) link.run(id);
    }
    sql.exec(`INSERT INTO assignments(frame_id,thread_id,method,confidence) VALUES ('samples','weft','user',1)`);
    // Measure one increment, independent of the historical day window and the background draft scheduler.
    const change = sql.prepare<[], { seq: number }>("SELECT seq FROM projection_changes WHERE kind='project' AND entity_id='woven'").get()!;
    if (change.seq <= 1) throw new Error("Missing cursor");
    return { epoch: 1, cursor: change.seq - 1, limit: 1 };
  });
  return insert();
}
