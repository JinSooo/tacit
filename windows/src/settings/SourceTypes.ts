export type SessionScan = "found" | "waiting" | "unrecognized" | "unavailable" | "no_transcript";
export type SessionImportReceipt = { accepted: number; duplicates: number; failed: boolean; skippedLines: boolean; scan: SessionScan | null };
export type SessionImportJob = { source: string; finished?: number; receipt?: SessionImportReceipt; error?: string };
export type SessionState = {
  /** A complete scan has run. One-product imports only update the corresponding tool. */
  scanned: boolean;
  tools: { source: string; enabled: boolean; installed?: boolean; scanned?: boolean; scan: SessionScan | null }[];
};
export type SourceHealth = {
  issues: ({ kind: "quiet_source"; source: string; tool: string; foreground_minutes: number }
    | { kind: "wechat_ocr_only"; source: string })[];
  session_last_received?: Record<string, string>;
};
export type ExclusionKind = "site" | "app";
export type ScreenExclusions = { active: { kind: ExclusionKind; value: string; label?: string; since: number }[] | null; recentApps: string[] };
