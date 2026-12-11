export interface ExportManifest {
  format: "tacit-export";
  version: 1;
  exported_at: string;
  record_count: number;
  date_range: { from: string; to: string } | null;
  include_private: boolean;
  sha256: Record<string, string>;
}

export const recordsFile = "records.jsonl";
export const manifestFile = "manifest.json";
export const readmeFile = "README.md";
export const dayPath = /^days\/(\d{4}-\d{2}-\d{2})\.md$/;

export function exportError(code: string) {
  return Object.assign(new Error(code), { code });
}
