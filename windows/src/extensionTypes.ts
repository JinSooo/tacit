type Value = string | number | boolean;
export type PluginValues = Record<string, Value>;

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  permissions: string[];
  access?: { readFiles?: string[]; readDirectories?: string[] };
  config: { key: string; label: string; type: "string" | "number" | "boolean"; description?: string; required?: boolean }[];
}

export interface InstalledPlugin {
  manifest: PluginManifest;
  origin: string;
  values: PluginValues;
  revision?: string;
}

export type PluginPreview = InstalledPlugin & { ticket: string; updating: boolean; previousRevision?: string };

export type ExtensionRequest =
  | { action: "get"; id: string }
  | { action: "prepare"; source: string; id?: string }
  | { action: "install"; id: string; ticket: string; values: PluginValues }
  | { action: "configure"; id: string; values: PluginValues }
  | { action: "enable"; id: string; enabled: boolean }
  | { action: "uninstall"; id: string; deleteRecords: boolean }
  | { action: "discard"; ticket: string };

export interface ExtensionResponse {
  plugin?: InstalledPlugin;
  preview?: PluginPreview;
}
