import { ulid } from "../../../packages/record/identity";
import { api, RequestError } from "../api";
import type { TranscriptRow } from "../record/transcript";
import {
  buildCutPlan, changedLines, cutFailure, resolveCutScope, sameDevice,
  type CutCommit, type CutDelivery, type CutPlan, type CutScope, type CutSelection, type CutStatusReply,
} from "./model";

type Failure = ReturnType<typeof cutFailure> | "unknown";
type ReceiptItem = CutDelivery & { name?: string };
type Stage =
  | { phase: "loading" | "rereading" }
  | { phase: "preview" | "confirming"; plan: CutPlan; changes?: Set<string> }
  | { phase: "failed"; failure: Failure }
  | { phase: "receipt"; items: ReceiptItem[] };

export class SegmentCutFlow {
  private stage: Stage = { phase: "loading" };
  private onChange = () => {};
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private replaced: string[] = [];

  constructor(
    private rows: TranscriptRow[],
    private readonly selection: CutSelection,
    private readonly generation: number,
    private readonly committed: (roots: string[]) => void,
    private readonly dismissed: (roots: string[]) => void,
  ) {}

  getSnapshot = () => this.stage;
  subscribe = (change: () => void) => {
    this.onChange = change;
    return () => { this.onChange = () => {}; };
  };

  private show(stage: Stage) {
    this.stage = stage;
    this.onChange();
  }

  async start() {
    try {
      const location = await api.timelineLocation(this.selection.first.root, this.generation);
      if (this.closed) return;
      const diary = await api.day(location.date, false, this.generation);
      if (!this.closed) await this.preview(resolveCutScope(location, diary, this.selection.first.root));
    } catch (error) {
      if (!this.closed) this.show({ phase: "failed", failure: cutFailure(error) });
    }
  }

  private async preview(scope: CutScope, old?: CutPlan) {
    const request = { ...scope, ...this.selection, op: ulid(), scope: "shared" as const };
    try {
      const reply = await api.previewSegmentCut(this.generation, request);
      if (reply.op !== request.op || reply.state !== "preview") throw new RequestError(0);
      if (this.closed) {
        this.cancel(request.op);
        return;
      }
      const plan = buildCutPlan(reply, request, this.rows);
      this.show({ phase: "preview", plan, changes: old && changedLines(old, plan) });
      if (!plan.ready) this.pollReady(request.op, 300);
    } catch (error) {
      if (!(error instanceof RequestError) || error.status === 0) this.cancel(request.op);
      if (!this.closed) this.show({ phase: "failed", failure: cutFailure(error) });
    }
  }

  confirm = async (shown: CutCommit) => {
    const stage = this.stage;
    if (stage.phase !== "preview" || stage.plan.commit !== shown || !stage.plan.known || !stage.plan.ready) return;
    clearTimeout(this.timer);
    this.show({ ...stage, phase: "confirming" });
    try {
      const reply = await api.commitSegmentCut(this.generation, shown);
      if (!this.receive(reply, shown.request.op)) this.checkCommit(shown.request.op);
    } catch (error) {
      if (this.closed) return;
      if (!(error instanceof RequestError) || error.status === 0) {
        this.checkCommit(shown.request.op);
        return;
      }
      const failure = cutFailure(error);
      if (error.status === 409 && (failure === "selectAgain" || failure === "unavailable")) {
        this.show({ phase: "rereading" });
        await this.preview(shown.request, stage.plan);
      } else {
        this.rows = [];
        this.show({ phase: "failed", failure: failure === "unavailable" ? "unknown" : failure });
      }
    }
  };

  private receive(reply: CutStatusReply, op: string) {
    if (this.closed || op !== reply.op) return false;
    const stage = this.stage;
    if (reply.state === "committed" && (stage.phase === "confirming" || stage.phase === "preview") && stage.plan.commit.request.op === op) {
      const plan = stage.plan;
      this.replaced = [...new Set(plan.removed.map(line => line.id.root))];
      this.rows = [];
      const items = [...plan.recordings.map(recording => recording.device), ...plan.copies].map(device => ({
        ...(reply.delivery?.find(delivery => sameDevice(delivery, device)) ?? { ...device, phase: "unknown" }),
        name: (reply.delivery?.some(delivery => sameDevice(delivery, device)) ? reply.devices : plan.names)?.[device.target],
      }));
      this.show({ phase: "receipt", items });
      this.committed(this.replaced);
      this.pollDelivery(op, 120);
      return true;
    }
    if (reply.state === "cancelled" || reply.state === "expired") {
      this.finish(false);
      return true;
    }
    return false;
  }

  private async pollReady(op: string, left: number) {
    if (!left) return;
    const reply = await api.segmentCutStatus(this.generation, op).catch(() => undefined);
    const stage = this.stage;
    if (this.closed || stage.phase !== "preview" || stage.plan.commit.request.op !== op) return;
    if (reply && this.receive(reply, op)) return;
    if (reply?.op === op && reply.state === "preview" && reply.ready === true) {
      this.show({ ...stage, plan: { ...stage.plan, ready: true } });
    } else {
      this.timer = setTimeout(() => void this.pollReady(op, left - 1), 1000);
    }
  }

  private async checkCommit(op: string) {
    if (this.closed) return;
    const reply = await api.segmentCutStatus(this.generation, op).catch(() => undefined);
    // A lost answer can mean that deletion already happened. Only the original operation can resolve it.
    if (!this.closed && !(reply && this.receive(reply, op))) {
      this.timer = setTimeout(() => void this.checkCommit(op), 2000);
    }
  }

  private pollDelivery(op: string, left: number) {
    const stage = this.stage;
    if (!left || stage.phase !== "receipt" || stage.items.every(item => item.phase === "cleaned")) return;
    this.timer = setTimeout(async () => {
      const reply = await api.segmentCutStatus(this.generation, op).catch(() => undefined);
      if (this.closed || this.stage.phase !== "receipt") return;
      if (reply?.op === op && reply.state === "committed") {
        const items = this.stage.items.map(previous => {
          if (previous.phase === "cleaned") return previous;
          const next = reply.delivery?.find(item => sameDevice(item, previous));
          return next ? { ...next, name: reply.devices?.[next.target] } : previous;
        });
        this.show({ phase: "receipt", items });
      }
      this.pollDelivery(op, left - 1);
    }, 2000);
  }

  private cancel(op: string) {
    void api.cancelSegmentCut(this.generation, op).catch(
      () => api.segmentCutStatus(this.generation, op).catch(() => undefined),
    );
  }

  private finish(cancel = true) {
    this.dispose(cancel);
    this.dismissed(this.replaced);
  }

  close = () => {
    if (!this.closed && this.stage.phase !== "confirming") this.finish();
  };

  dispose(cancel = true) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (cancel && this.stage.phase === "preview") this.cancel(this.stage.plan.commit.request.op);
    this.rows = [];
  }
}
