import { createHash } from "node:crypto";

// Shared by the agent-sessions plugin and the runner that stores its delivery receipts.
export const PENDING_BYTES = 32 * 1024 * 1024;
export const PENDING_MESSAGES = 20_000;
export const receiptHash = (session: string, hash: string) =>
  createHash("sha256").update(JSON.stringify([session, hash])).digest("hex");
