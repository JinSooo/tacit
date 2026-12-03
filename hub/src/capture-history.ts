import type { HubDB } from "./db.ts";

type Sample = {
  trace_id: string; device: string; at_ms: number; control: string; target: string;
  source_ref: string | null; value: string; conflict: number; gap_from: number | null;
};

// Two different values at the same device millisecond have no provable order.
// The authenticated owner distinguishes local and paired streams even when their display IDs match.
function samples(where: string) {
  return `WITH readings AS (
    SELECT e.trace_id,e.device,e.event_ms AS at_ms,r.owner_host,
      json_extract(e.attrs_json,'$.control') AS control,json_extract(e.attrs_json,'$.target') AS target,
      json_extract(e.attrs_json,'$.source_ref') AS source_ref,json_extract(e.attrs_json,'$.value') AS value
    FROM operation_events e JOIN operation_runs r USING(trace_id)
    WHERE e.operation='capture.state' AND r.started_ms>@cutoff AND ${where}
  ), samples AS (
    SELECT min(trace_id) AS trace_id,device,at_ms,owner_host,control,target,source_ref,
      min(value) AS value,min(value)<>max(value) AS conflict
    FROM readings GROUP BY owner_host,control,target,source_ref,at_ms
  )`;
}

function observation(row: Sample) {
  return {trace_id:row.trace_id, device:row.device, at_ms:row.at_ms, control:row.control, target:row.target,
    ...(row.source_ref === null ? {} : {source_ref:row.source_ref}),
    value:row.conflict ? "unknown" : row.value, uncertain:!!row.conflict || row.gap_from !== null};
}

export function captureHistory(db: HubDB["db"], from: number, to: number, cutoff: number, budget: number) {
  const beforeLimit = Math.min(50, budget);
  const before = db.prepare(samples("e.event_ms>@cutoff AND e.event_ms<@from") + `, ranked AS (
    SELECT *,row_number() OVER(PARTITION BY owner_host,control,target,source_ref ORDER BY at_ms DESC) AS rank
    FROM samples
  ) SELECT *, (SELECT min(g.from_ms) FROM operation_device_gaps g WHERE g.owner_host=ranked.owner_host
        AND g.from_ms>@cutoff AND g.from_ms<=@from AND g.to_ms>=ranked.at_ms) AS gap_from
    FROM ranked WHERE rank=1 ORDER BY at_ms DESC,trace_id LIMIT @limit`)
    .all({cutoff, from, limit:beforeLimit+1}) as Sample[];
  const duringLimit = budget - Math.min(beforeLimit, before.length);
  const during = db.prepare(samples("e.event_ms>@cutoff AND e.event_ms BETWEEN @from AND @to") +
    " SELECT *,NULL AS gap_from FROM samples ORDER BY at_ms,device,control,target,trace_id LIMIT @limit")
    .all({cutoff, from, to, limit:duringLimit+1}) as Sample[];
  const truncated = before.length > beforeLimit || during.length > duringLimit;
  const baseline = before.slice(0,beforeLimit);
  const readings = during.slice(0,duringLimit);
  return {
    before:baseline.map(observation), during:readings.map(observation), truncated,
    oldest:Math.min(...baseline.map(row => Math.min(row.at_ms,row.gap_from ?? row.at_ms)), ...readings.map(row => row.at_ms)),
  };
}
