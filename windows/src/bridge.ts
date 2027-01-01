export interface Transport {
  call<T>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T>;
  on<T>(name: string, callback: (data: T) => void): () => void;
}

let host: Transport;
export function connect(transport: Transport) {
  host = transport;
}

// Slow operations such as local backup and import have their own cancellation
// and deadlines in Rust. Timing out the UI while a write still runs is unsafe.
export function invoke<T = void>(command: string, args?: Record<string, unknown>) {
  return host.call<T>("invoke", { command, args }, { timeout: 0 });
}

export function listen<T = unknown>(name: string, receive: (data: T) => void) {
  return host.on<T>(name, receive);
}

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
