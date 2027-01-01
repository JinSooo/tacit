import { batch, cleanup, computed, effect, signal } from "nsh";
import { api } from "../api";
import type { CheckedTarget, ParsedInvitation, RetainedRemoteSnapshot, SwitchPreview } from "../backendTypes";
import { noteDiagnosticButton } from "../report/diagnostic";
import { lang, status } from "../session";
import { read } from "../useResource";
import { describeError, errorCode, remoteWords } from "./remoteWords";

type Step = "choose" | "target" | "confirm";
const phones = (preview?: SwitchPreview) => preview?.paired_devices.map((device) => device.id).join();

export function remoteWizard(startWithInvite: boolean, onChanged: () => Promise<void>) {
  const t = remoteWords(lang());
  const remote = () => status()?.remote,
    prepared = () => remote()?.prepared;
  const step = signal<Step | null>(startWithInvite ? "choose" : null),
    repairing = signal(false);
  const invite = signal(""),
    parsed = signal<ParsedInvitation>(),
    manual = signal(""),
    offerManual = signal(false);
  const retained = signal<RetainedRemoteSnapshot>(),
    checked = signal<CheckedTarget>();
  const deadline = signal<number>(),
    expired = signal(false);
  const preview = signal<SwitchPreview>(),
    acknowledged = signal(false),
    busy = signal<string>(),
    error = signal<string>();
  const target = computed(() => checked() ?? prepared());
  const wizard = computed(() => step() ?? (prepared() ? "target" : null));
  const pairingAgain = computed(() => repairing() || !!target()?.repairing);
  const canCheck = computed(() => !busy() && (retained() ? !!manual().trim() : !!parsed()));
  let live = true;
  cleanup(() => {
    live = false;
  });

  effect(() => {
    if (!step() && prepared()?.repairing) {
      checked.set(prepared()!);
      step.set("target");
    }
  });
  // A restored replacement gets its deadline from the host. If it disappears
  // during a status poll, the earlier approval can no longer be committed.
  const restored = computed(() => step() === "target" && !!checked()?.repairing && deadline() === undefined);
  const pending = read(api.remoteState, {
    key: () => String(checked()?.device_id),
    interval: 1000,
    enabled: () => restored() && !busy() && !expired(),
  });
  effect(() => {
    if (restored() && pending.value() && pending.value()?.prepared?.device_id !== checked()?.device_id)
      expired.set(true);
  });
  effect(() => {
    const until = deadline();
    if (wizard() !== "target" || !pairingAgain() || until === undefined) return;
    const timer = setTimeout(() => expired.set(true), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  });
  effect(() => {
    const link = invite().trim();
    parsed.set(undefined);
    if (!link) return;
    let current = true;
    error.set(undefined);
    offerManual.set(false);
    manual.set("");
    retained.set(undefined);
    void api
      .remoteParseInvite(link)
      .then((result) => {
        if (!current) return;
        if (result.role !== "admin") throw "requires_admin_invite";
        if (pairingAgain() && result.hub_id !== remote()?.hub_id) throw "hub_mismatch";
        parsed.set(result);
      })
      .catch((cause) => {
        if (current) error.set(describeError(cause, t, t.invalidInvite));
      });
    return () => {
      current = false;
    };
  });

  function reset(next: Step | null, repair = false) {
    batch(() => {
      step.set(next);
      repairing.set(repair);
      invite.set("");
      parsed.set(undefined);
      manual.set("");
      offerManual.set(false);
      retained.set(undefined);
      checked.set(undefined);
      deadline.set(undefined);
      expired.set(false);
      preview.set(undefined);
      acknowledged.set(false);
      error.set(undefined);
    });
  }
  async function run(activity: string, fallback: string, operation: () => Promise<unknown>, refresh = true) {
    if (busy() || !live) return;
    busy.set(activity);
    error.set(undefined);
    try {
      await operation();
    } catch (cause) {
      if (live) error.set(describeError(cause, t, fallback));
    } finally {
      try {
        if (refresh) await onChanged();
      } finally {
        if (live) busy.set(undefined);
      }
    }
  }
  function check() {
    if (!canCheck()) return;
    if (offerManual()) noteDiagnosticButton("retry");
    if (retained()) return reconnect(retained()!, manual().trim());
    const original = parsed(),
      repair = pairingAgain();
    return run(
      t.checkingConnection,
      t.remoteCheckFailed,
      async () => {
        try {
          const result = await api.remoteCheckConnection(invite().trim(), manual().trim() || undefined, repair);
          if (!live) return;
          batch(() => {
            checked.set(result);
            if (repair && original) deadline.set(Date.parse(original.expires_at));
            step.set("target");
          });
        } catch (cause) {
          if (["unreachable", "relay_timeout"].includes(errorCode(cause))) offerManual.set(true);
          throw cause;
        }
      },
      false,
    );
  }
  function reconnect(link: RetainedRemoteSnapshot, address?: string) {
    return run(
      t.checkingConnection,
      t.reconnectFailed,
      async () => {
        try {
          checked.set(await api.remoteReconnectRetained(link.hub_id, address));
          step.set("target");
        } catch (cause) {
          const refused = errorCode(cause) === "retained_invalid";
          if (refused || errorCode(cause) === "unreachable") {
            step.set("choose");
            retained.set(refused ? undefined : link);
            offerManual.set(!refused);
          }
          throw cause;
        }
      },
      false,
    );
  }
  function confirmWith(data: SwitchPreview) {
    batch(() => {
      preview.set(data);
      acknowledged.set(data.paired_devices.length === 0);
      step.set("confirm");
    });
  }
  function next() {
    if (pairingAgain()) return commit();
    return run(
      t.countingHistory,
      t.readLocalSwitchDataFailed,
      async () => confirmWith(await api.remoteSwitchPreview()),
      false,
    );
  }
  function commit() {
    const repair = pairingAgain();
    if (repair && (expired() || (deadline() ?? Infinity) <= Date.now())) {
      expired.set(true);
      return;
    }
    if (!repair && (!preview() || !acknowledged())) return;
    return run(t.checkingConnection, repair ? t.rePairFailed : t.switchBackendFailed, async () => {
      if (!repair) {
        const latest = await api.remoteSwitchPreview();
        if (!live) return;
        if (phones(latest) !== phones(preview())) return confirmWith(latest);
      }
      try {
        await api.remoteCommitSwitch();
      } catch (cause) {
        if (repair && ["invite_expired", "replacement_expired"].includes(errorCode(cause))) {
          expired.set(true);
          return;
        }
        throw cause;
      }
      reset(null);
    });
  }
  function cancel() {
    void run(
      t.checkingConnection,
      pairingAgain() ? t.cancelRePairFailed : t.cancelPairingFailed,
      async () => {
        await api.remoteCancelPending();
        reset(null);
      },
      !!prepared(),
    );
  }
  return {
    t,
    remote,
    wizard,
    busy,
    error,
    invite,
    parsed,
    manual,
    offerManual,
    canCheck,
    check,
    target,
    pairingAgain,
    expired,
    preview,
    acknowledged,
    reset,
    run,
    reconnect,
    next,
    commit,
    cancel,
  };
}
