export type WindowTarget =
  | { page: "timeline" | "pending" | "settings" | "backend" | "agentReads" | "update" }
  | { page: "recentDeletion"; generation: number }
  | { page: "record"; id: string; date: string }
  | { page: "source"; id: string };
