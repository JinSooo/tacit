import { cleanup, computed, effect, signal, untracked } from "nsh";
import { visible } from "../useResource";
import { hubRequest, RequestError } from "../api";

import { readStep, stopped, type Reply, type WatchStatus } from "./watchStep";

// backend_generation is consumed by the native bridge, before sending the local HTTP request.
function request(generation: number, suffix = "", body?: Record<string, string>) {
  return hubRequest<Reply>("/v1/settings/devices/watch" + suffix, {
    method: body ? "POST" : "GET",
    query: { backend_generation: String(generation) },
    body,
  });
}

export function watchPairing(generation: number | undefined, changed: () => void, close: () => void) {
  const state = signal<WatchStatus>();
  let current: WatchStatus | undefined,
    mounted = true;
  function show(next: WatchStatus) {
    current = next;
    state.set(next);
  }
  cleanup(() => {
    mounted = false;
    const step = current?.step;
    current = undefined;
    if (generation !== undefined && step && "session" in step && step.session) {
      void request(generation, "/cancel", { session: step.session }).catch(() => {});
    }
  });
  async function start() {
    if (generation === undefined || !mounted || current?.busy || current?.step.state === "opening") return;
    const previous = current?.step;
    const opening: WatchStatus = { step: { state: "opening" } };
    show(opening);
    if (previous && "session" in previous && previous.session) {
      await request(generation, "/cancel", { session: previous.session }).catch(() => {});
      if (current !== opening) return;
    }
    try {
      const reply = await request(generation, "", {});
      if (current !== opening) {
        if (reply?.state === "waiting" && typeof reply.session === "string" && reply.session) {
          void request(generation, "/cancel", { session: reply.session }).catch(() => {});
        }
        return;
      }
      show({
        step:
          reply?.state === "waiting" && typeof reply.session === "string" && reply.session
            ? readStep(reply, reply.session)
            : stopped("invalid"),
      });
    } catch (error) {
      if (current === opening)
        show({
          step: stopped(error instanceof RequestError && error.status === 404 ? "updateRequired" : "unavailable"),
        });
    }
  }

  const expires = computed(() => {
    const step = state()?.step;
    return step && "expires" in step ? step.expires : undefined;
  });
  const time = signal(Date.now());
  const remaining = computed(() =>
    expires() === undefined ? undefined : Math.max(0, Math.ceil((expires()! - time()) / 1000)),
  );
  effect(() => {
    if (expires() === undefined) return;
    time.set(Date.now());
    const timer = setInterval(() => time.set(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  let reading = false,
    wasHidden = false;
  effect(() => {
    if (generation === undefined || expires() === undefined) return;
    if (!visible()) {
      wasHidden = true;
      return;
    }
    const poll = async () => {
      const before = current;
      if (!before || before.busy || reading || !visible() || !("expires" in before.step)) return;
      reading = true;
      try {
        const reply = await request(generation);
        if (current !== before) return;
        const step = readStep(reply, before.step.session, before.step);
        show({ step, warning: "expires" in step && before.warning === "cancelFailed" ? before.warning : undefined });
      } catch (error) {
        if (current !== before) return;
        if (before.step.expires <= Date.now()) show({ step: stopped("expired", before.step.session) });
        else if (error instanceof RequestError && error.status === 404)
          show({ step: stopped("updateRequired", before.step.session) });
        else show({ step: before.step, warning: before.warning ?? "checking" });
      } finally {
        reading = false;
      }
    };

    if (wasHidden) {
      wasHidden = false;
      untracked(() => void poll());
    }
    const timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  });
  const paired = computed(() => state()?.step.state === "paired");
  effect(() => {
    if (!paired()) return;
    untracked(changed);
    const timer = setTimeout(close, 1500);
    return () => clearTimeout(timer);
  });
  async function approve() {
    const status = state();
    if (
      generation === undefined ||
      !status ||
      status !== current ||
      status.busy ||
      status.warning ||
      status.step.state !== "verify"
    )
      return;
    const { session, code, expires } = status.step;
    if (expires <= Date.now()) return show({ step: stopped("expired", session) });
    const sending = { ...status, busy: true };
    show(sending); // Makes any outstanding GET obsolete, even if it finishes after approval.
    try {
      const reply = await request(generation, "/approve", { session, code });
      if (current === sending) show({ step: readStep(reply, session, status.step) });
    } catch (error) {
      if (current === sending)
        show(
          error instanceof RequestError && error.status === 409
            ? { step: stopped("ended", session) }
            : { step: status.step, warning: "checking" },
        );
    }
  }

  async function cancel() {
    const before = current;
    if (generation === undefined || !before || before.busy) return;
    const { step } = before;
    if (!("session" in step) || !step.session) {
      current = undefined; // A delayed creation response will cancel its own invitation.
      return close();
    }
    const cancelling = { ...before, busy: true };
    show(cancelling);
    try {
      const reply = await request(generation, "/cancel", { session: step.session });
      if (reply?.ok !== true) throw new Error();
    } catch {
      if (current !== cancelling) return;
      if ("expires" in step && step.expires > Date.now()) return show({ step, warning: "cancelFailed" });
    }
    if (current !== cancelling) return;
    current = undefined;
    close();
  }

  // An already sent response may still report success. Hide codes and disable
  // approval at expiry while allowing that last response to settle.
  const status = computed<WatchStatus | undefined>(() =>
    remaining() === 0 ? { step: stopped("expired"), busy: state()?.busy } : state(),
  );
  return { status, remaining, start, approve, cancel };
}
