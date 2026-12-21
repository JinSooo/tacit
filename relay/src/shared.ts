// The ordinary mailbox and the encrypted temporary copies share one transactional store.
export interface Sql {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  run(sql: string, ...params: unknown[]): void;
  tx<T>(fn: () => T): T;
}

export interface Limits {
  message_bytes: number;
  space_bytes: number;
  retention_days: number;
  idle_days: number;
  daily_requests: number;
  spaces_per_ip: number;
}

export class RelayError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type Scope = { kind: "space" } | { kind: "box"; tokenID: string; write: Set<string>; read: Set<string> };
