import type { HubResponse } from "../api";
import type { CutCommit, CutPreviewReply, CutRequest } from "./model";

const plans = new Map<string, { preview: CutPreviewReply; created: number; committed?: number }>();
const devices = { recorder: "Studio", tablet: "Tablet", archive: "Archive", other: "Phone" };
const lineStarts = [11, 19, 32, 44, 65, 120].map(seconds => seconds * 1_000_000);
let conflictShown = false;

export async function demoSegmentCut(path: string, body: unknown, replace: (root: string, lines: number[]) => void): Promise<HubResponse> {
  const input = body as Partial<CutCommit> & { op?: string };
  const action = path.split("/").at(-1);
  const op = input.request?.op ?? input.op ?? "";
  const response = (body: unknown, status = 200) => ({ status, body });
  if (action === "preview") {
    await new Promise(resolve => setTimeout(resolve, 750));
    const { first, last } = input.request as CutRequest;
    if (first.line === 0 && last.line === 4) return response({ error: "whole_preview_required" }, 409);
    const end = conflictShown && first.line === 2 ? Math.max(last.line, 3) : last.line;
    const removed = lineStarts.slice(first.line, end + 1).map((start, offset) => ({
      line: first.line + offset,
      span: [start, lineStarts[first.line + offset + 1]!] as [number, number],
    }));
    const preview: CutPreviewReply = {
      op, state: "preview", planMac: "demo-plan", cut: [removed[0]!.span[0], removed.at(-1)!.span[1]], ready: conflictShown,
      targets: [{ root: first.root, revision: first.revision, owner: "recorder", audio: "mapped", removed }],
      copies: [{ target: "tablet", role: "viewer" }, { target: "archive", role: "backup" }, { target: "other", role: "unverified" }],
      devices,
    };
    plans.set(op, { preview, created: Date.now() });
    return response(preview);
  }
  const plan = plans.get(op);
  if (!plan) return response({ error: "not_found" }, 404);
  if (action === "cancel") {
    plans.delete(op);
    return response({ op, state: "cancelled" });
  }
  if (action === "commit" && !plan.committed) {
    await new Promise(resolve => setTimeout(resolve, 800));
    if (!conflictShown && input.request?.first.line === 2) {
      conflictShown = true;
      return response({ error: "changed" }, 409);
    }
    const target = plan.preview.targets[0]!;
    plan.committed = Date.now();
    replace(target.root, target.removed.map(line => line.line));
  }
  if (!plan.committed) return response({ op, state: "preview", ready: plan.preview.ready || Date.now() - plan.created >= 3500 });
  return response({ op, state: "committed", devices, delivery: [
    { target: "recorder", role: "recorder", phase: Date.now() - plan.committed >= 4000 ? "cleaned" : "pending" },
    { target: "tablet", role: "viewer", phase: "pending", error_code: "upgrade_required" },
    { target: "archive", role: "backup", phase: "blocked", error_code: "storage" },
  ] });
}
