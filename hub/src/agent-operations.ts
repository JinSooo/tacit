/** Everything an AI tool identity may ask the hub for. Anything missing here is refused before it reaches a handler. */
export const agentReads = ["now", "get", "search", "timeline", "context", "tasks", "status"] as const;
/** Changes an AI tool may make for the user. None deletes or rewrites what was recorded; see docs/rules/agent-command.md. */
export const agentActions = ["task_status", "project_rename", "summarize", "pause", "resume"] as const;

export type AgentAction = typeof agentActions[number];
export const isAgentRead = (kind: string) => (agentReads as readonly string[]).includes(kind);
export const isAgentAction = (kind: string): kind is AgentAction => (agentActions as readonly string[]).includes(kind);
/** Added with the tacit command. A hub from before it answers these with a fixed refusal. */
export const isCommandOperation = (kind: string) => kind === "status" || kind === "tasks" || isAgentAction(kind);
