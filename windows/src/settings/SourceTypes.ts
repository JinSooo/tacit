export type SessionScan = "found" | "waiting" | "unrecognized" | "unavailable" | "no_transcript";
export type SessionState = { scanned: boolean; tools: { source: string; enabled: boolean; installed?: boolean; scan: SessionScan | null }[] };
export type SourceHealth = {
  issues: ({ kind: "quiet_source"; source: string; tool: string; foreground_minutes: number }
    | { kind: "wechat_ocr_only"; source: string })[];
  session_last_received?: Record<string, string>;
};
export type ExclusionKind = "site" | "app";
export type ScreenExclusions = { active: { kind: ExclusionKind; value: string; since: number }[] | null; recentApps: string[] };
