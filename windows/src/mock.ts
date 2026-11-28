// Browser adapter. The native window always uses the local service.
export function mockCommand(_name: string, _args?: Record<string, unknown>): unknown {
  throw new Error("Browser fixtures are unavailable");
}
