export interface Transport {
  readonly params?: Readonly<Record<string, unknown>>;
  call<T>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T>;
  on<T>(name: string, callback: (data: T) => void): () => void;
}

let host: Transport;
export const onMac = () => host?.params?.mac === true;
export const initialPreferences = () => host.params?.preferences as Record<string, string> | undefined;
export function connect(transport: Transport) {
  host = transport;
}

// Slow operations such as local backup and import have their own cancellation
// and deadlines in the native services. Timing out the UI while a write still runs is unsafe.
export function invoke<T = void>(command: string, args?: Record<string, unknown>) {
  return host.call<T>("invoke", { command, args }, { timeout: 0 });
}

export function listen<T = unknown>(name: string, receive: (data: T) => void) {
  return host.on<T>(name, receive);
}
