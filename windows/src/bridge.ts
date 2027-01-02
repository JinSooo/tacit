import { invoke, listen } from "../../packages/tacit-ui/platform/bridge";
export { connect, initialPreferences, invoke, listen, onMac, type Transport } from "../../packages/tacit-ui/platform/bridge";

let sequence = 0;
export function registerAsk(signal: AbortSignal) {
  const channel = ++sequence;
  let cancel: (() => void) | undefined;
  const stop = listen<{ channel: number; id: string }>("ask-registered", (event) => {
    if (event.channel !== channel) return;
    stop();
    cancel = () => {
      void invoke("hub_cancel_ask", { id: event.id }).catch(() => {});
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  return {
    channel,
    done() {
      stop();
      if (cancel) signal.removeEventListener("abort", cancel);
    },
  };
}

export const openLink = (url: string) => invoke<boolean>("open_link", { url });
