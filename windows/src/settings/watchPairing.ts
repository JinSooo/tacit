import { useEffect, useRef, useState } from "react";
import { hubRequest, RequestError } from "../api";

type Reply = {
  state?: string; session?: string; expires_at?: string; addrs?: string[]; code?: string; device_id?: string; ok?: boolean;
};
type Failure = "expired" | "ended" | "invalid" | "noAddress" | "unavailable" | "updateRequired";
type Active = { session: string; expires: number } & (
  { state: "waiting"; addrs: string[] } | { state: "verify" | "approved"; code: string }
);
export type WatchStep = { state: "opening" | "paired" } | { state: "stopped"; reason: Failure; session?: string } | Active;
export type WatchStatus = { step: WatchStep; busy?: boolean; warning?: "checking" | "cancelFailed" };

const stopped = (reason: Failure, session?: string): WatchStep => ({ state: "stopped", reason, session });
export const isWatchID = (id: unknown) => typeof id === "string" && /^watch-[a-z2-7]{8}$/.test(id);

function validAddress(address: unknown): address is string {
  if (typeof address !== "string") return false;
  const match = /^((?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?$/.exec(address);
  if (!match || match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535)) return false;
  const parts = match[1].split(".");
  if (!parts.every(n => String(Number(n)) === n && Number(n) < 256)) return false;
  // Interface filtering belongs to the service. Keep public and overlay networks out of the picker.
  const [a, b] = parts.map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

// A GET can describe an entirely different invitation. Only a successful POST can give us a session.
function readStep(reply: Reply, session: string, previous?: Active): WatchStep {
  if (reply?.state === "idle") return stopped(previous && previous.expires <= Date.now() ? "expired" : "ended");
  if (reply?.session !== session) return stopped("ended");
  if (reply.state === "paired") {
    return isWatchID(reply.device_id) ? { state: "paired" } : stopped("invalid", session);
  }
  const expires = typeof reply.expires_at === "string" ? Date.parse(reply.expires_at) : NaN;
  if (!Number.isFinite(expires)) return stopped("invalid", session);
  if (expires <= Date.now()) return stopped("expired", session);
  if (reply.state === "waiting") {
    if (previous && previous.state !== "waiting") return stopped("ended", session);
    const addrs = Array.isArray(reply.addrs) ? [...new Set(reply.addrs.filter(validAddress))] : [];
    return addrs.length ? { state: "waiting", session, expires, addrs } : stopped("noAddress", session);
  }
  if ((reply.state === "verify" || reply.state === "approved") && typeof reply.code === "string" && /^[0-9]{8}$/.test(reply.code)) {
    if (previous && "code" in previous && previous.code !== reply.code) return stopped("ended", session);
    if (previous?.state === "approved" && reply.state === "verify") return stopped("ended", session);
    return { state: reply.state, code: reply.code, expires, session };
  }
  return stopped("invalid", session);
}

// backend_generation is consumed by the native bridge, before sending the local HTTP request.
function request(generation: number, suffix = "", body?: Record<string, string>) {
  return hubRequest<Reply>("/v1/settings/devices/watch" + suffix, {
    method: body ? "POST" : "GET", query: { backend_generation: String(generation) }, body,
  });
}

export function useWatchPairing(generation: number | undefined, changed: () => void, close: () => void) {
  const [status, setStatus] = useState<WatchStatus>();
  const current = useRef<WatchStatus | undefined>(undefined);
  const mounted = useRef(false);
  function show(next: WatchStatus) {
    current.current = next;
    setStatus(next);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const step = current.current?.step;
      current.current = undefined;
      if (generation !== undefined && step && "session" in step && step.session) {
        void request(generation, "/cancel", { session: step.session }).catch(() => {});
      }
    };
  }, [generation]);

  async function start() {
    if (generation === undefined || !mounted.current || current.current?.busy || current.current?.step.state === "opening") return;
    const previous = current.current?.step;
    const opening: WatchStatus = { step: { state: "opening" } };
    show(opening);
    if (previous && "session" in previous && previous.session) {
      await request(generation, "/cancel", { session: previous.session }).catch(() => {});
      if (current.current !== opening) return;
    }
    try {
      const reply = await request(generation, "", {});
      if (current.current !== opening) {
        if (reply?.state === "waiting" && typeof reply.session === "string" && reply.session) {
          void request(generation, "/cancel", { session: reply.session }).catch(() => {});
        }
        return;
      }
      show({ step: reply?.state === "waiting" && typeof reply.session === "string" && reply.session
        ? readStep(reply, reply.session) : stopped("invalid") });
    } catch (error) {
      if (current.current === opening) show({ step: stopped(error instanceof RequestError && error.status === 404 ? "updateRequired" : "unavailable") });
    }
  }

  const expires = status && "expires" in status.step ? status.step.expires : undefined;
  const [, tick] = useState(0);
  useEffect(() => {
    if (expires === undefined) return;
    const timer = window.setInterval(() => tick(n => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [expires]);
  const remaining = expires === undefined ? undefined : Math.max(0, Math.ceil((expires - Date.now()) / 1000));
  useEffect(() => {
    if (generation === undefined || expires === undefined) return;
    let reading = false;
    const poll = async () => {
      const before = current.current;
      if (!before || before.busy || reading || document.hidden || !("expires" in before.step)) return;
      reading = true;
      try {
        const reply = await request(generation);
        if (current.current !== before) return;
        const step = readStep(reply, before.step.session, before.step);
        show({ step, warning: "expires" in step && before.warning === "cancelFailed" ? before.warning : undefined });
      } catch (error) {
        if (current.current !== before) return;
        if (before.step.expires <= Date.now()) show({ step: stopped("expired", before.step.session) });
        else if (error instanceof RequestError && error.status === 404) show({ step: stopped("updateRequired", before.step.session) });
        else show({ step: before.step, warning: before.warning ?? "checking" });
      } finally { reading = false; }
    };
    const timer = window.setInterval(poll, 2000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [generation, expires]);

  useEffect(() => {
    if (status?.step.state !== "paired") return;
    changed();
    const timer = window.setTimeout(close, 1500);
    return () => window.clearTimeout(timer);
  }, [status?.step.state, changed, close]);

  async function approve() {
    if (generation === undefined || !status || status !== current.current || status.busy || status.warning || status.step.state !== "verify") return;
    const { session, code, expires } = status.step;
    if (expires <= Date.now()) return show({ step: stopped("expired", session) });
    const sending = { ...status, busy: true };
    show(sending); // Makes any outstanding GET obsolete, even if it finishes after approval.
    try {
      const reply = await request(generation, "/approve", { session, code });
      if (current.current === sending) show({ step: readStep(reply, session, status.step) });
    } catch (error) {
      if (current.current === sending) show(error instanceof RequestError && error.status === 409
        ? { step: stopped("ended", session) } : { step: status.step, warning: "checking" });
    }
  }

  async function cancel() {
    const before = current.current;
    if (generation === undefined || !before || before.busy) return;
    const { step } = before;
    if (!("session" in step) || !step.session) {
      current.current = undefined; // A delayed creation response will cancel its own invitation.
      return close();
    }
    const cancelling = { ...before, busy: true };
    show(cancelling);
    try {
      const reply = await request(generation, "/cancel", { session: step.session });
      if (reply?.ok !== true) throw new Error();
    } catch {
      if (current.current !== cancelling) return;
      if ("expires" in step && step.expires > Date.now()) return show({ step, warning: "cancelFailed" });
    }
    if (current.current !== cancelling) return;
    current.current = undefined;
    close();
  }

  // Keep polling for a last paired response, but hide the code and its action as soon as time runs out.
  const visible = remaining === 0 ? { step: stopped("expired"), busy: status?.busy } : status;
  return { status: visible, remaining, start, approve, cancel };
}
