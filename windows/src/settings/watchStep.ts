export type Reply = {
  state?: string;
  session?: string;
  expires_at?: string;
  addrs?: string[];
  code?: string;
  device_id?: string;
  ok?: boolean;
};
type Failure = "expired" | "ended" | "invalid" | "noAddress" | "unavailable" | "updateRequired";
type Active = { session: string; expires: number } & (
  | { state: "waiting"; addrs: string[] }
  | { state: "verify" | "approved"; code: string }
);
export type WatchStep =
  | { state: "opening" | "paired" }
  | { state: "stopped"; reason: Failure; session?: string }
  | Active;
export type WatchStatus = { step: WatchStep; busy?: boolean; warning?: "checking" | "cancelFailed" };

export const stopped = (reason: Failure, session?: string): WatchStep => ({ state: "stopped", reason, session });
export const isWatchID = (id: unknown) => typeof id === "string" && /^watch-[a-z2-7]{8}$/.test(id);

function validAddress(address: unknown): address is string {
  if (typeof address !== "string") return false;
  const match = /^((?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?$/.exec(address);
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return false;
  const parts = match[1].split(".");
  if (!parts.every((n) => String(Number(n)) === n && Number(n) < 256)) return false;
  // Interface filtering belongs to the service. Keep public and overlay networks out of the picker.
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// A GET can describe an entirely different invitation. Only a successful POST can give us a session.
export function readStep(reply: Reply, session: string, previous?: Active, now = Date.now()): WatchStep {
  if (reply?.state === "idle") return stopped(previous && previous.expires <= now ? "expired" : "ended");
  if (reply?.session !== session) return stopped("ended");
  if (reply.state === "paired") {
    return isWatchID(reply.device_id) ? { state: "paired" } : stopped("invalid", session);
  }
  const expires = typeof reply.expires_at === "string" ? Date.parse(reply.expires_at) : NaN;
  if (!Number.isFinite(expires)) return stopped("invalid", session);
  if (expires <= now) return stopped("expired", session);
  if (reply.state === "waiting") {
    if (previous && previous.state !== "waiting") return stopped("ended", session);
    const addrs = Array.isArray(reply.addrs) ? [...new Set(reply.addrs.filter(validAddress))] : [];
    return addrs.length ? { state: "waiting", session, expires, addrs } : stopped("noAddress", session);
  }
  if (
    (reply.state === "verify" || reply.state === "approved") &&
    typeof reply.code === "string" &&
    /^[0-9]{8}$/.test(reply.code)
  ) {
    if (previous && "code" in previous && previous.code !== reply.code) return stopped("ended", session);
    if (previous?.state === "approved" && reply.state === "verify") return stopped("ended", session);
    return { state: reply.state, code: reply.code, expires, session };
  }
  return stopped("invalid", session);
}
