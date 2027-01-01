import { computed, signal } from "nsh";
import { generation } from "../session";
import type { CatchUpReceipt, CatchUpTask } from "./pages";
import type { SessionImportJob } from "./SourceTypes";

type CatchUpJob = { running?: boolean; error?: string; receipt?: CatchUpReceipt };

// One set of long-running jobs per backend. A late response from a computer
// we have disconnected from can only update its own discarded signals.
const current = computed(() => {
  const owner = generation();
  const backupKeyHint = signal(false),
    summaryRevision = signal(0);
  const jobs = signal<Partial<Record<CatchUpTask, CatchUpJob>>>({});
  const sessionImport = signal<SessionImportJob>();
  function setJob(task: CatchUpTask, job: CatchUpJob) {
    if (owner !== generation()) return;
    jobs.update((prev) => ({ ...prev, [task]: job }));
    if (!job.running && (task === "sync" || task === "backfill")) summaryRevision.update((n) => n + 1);
  }
  return {
    sourceQuery: signal(""),
    toolQuery: signal(""),
    owner,
    backupKeyHint,
    summaryRevision,
    jobs,
    setJob,
    sessionImport,
  };
});
export const settingsMemory = () => current();
