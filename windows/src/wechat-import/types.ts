export type ImportForm = {
  state: "form";
  count: number;
  first: number;
  last: number;
  speakers: string[] | null;
  choice: number | null;
  suggested: string | null;
  canSave: boolean;
};

export type ImportView = { ticket: number } & (
  ImportForm | { state: "notChat" | "onlyMedia" } |
  { state: "saved"; saved: number; skipped: number; previous: number } |
  { state: "retry"; remaining: number }
);

export type ImportAction =
  | { type: "choose"; choice: number }
  | { type: "save"; name?: string }
  | { type: "close" | "retry" };
