import { extname } from "node:path";
import { InputError } from "../input-error.ts";
import { redactScreenRead, redactString } from "../redact.ts";

export const MEDIA_SOURCE = "manual.media";
export const CHUNK = 1024 * 1024;
export const MAX_BYTES = 8 * 1024 ** 3;
export const recordId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export type MediaKind = "image" | "audio" | "video";
export type MediaState = "processing" | "ready" | "failed";
export type MediaCue = {
  kind: "ocr" | "speech"; at_ms: number; end_ms?: number; text: string;
  /** Additional observed sample times per OCR line. Kept internal to the library. */
  repeats_ms?: number[][];
};
export type Recognition = {
  duration_ms?: number; cues: MediaCue[]; partial?: boolean;
  /** A decoder may emit a prefix before failing. It is not a replacement for a complete track. */
  failed_tracks?: MediaCue["kind"][];
};
export type MediaInput = {
  file_name: string; size: number; group_id: string; kind: MediaKind; mime: string;
  channel: "app" | "mcp" | "cli"; title: string; body: string; sensitivity: "normal" | "private";
  project?: string; tags: string[]; source_ref?: string; attach_to?: string; occurred_at?: string;
};
export type MediaActor = { tool: string; device?: string };
export const extensions: Record<MediaKind, Record<string, string>> = {
  image: { jpg: "jpeg", jpeg: "jpeg", png: "png", webp: "webp", heic: "heic", heif: "heif" },
  audio: { wav: "wav", m4a: "mp4", mp3: "mpeg", aac: "aac", flac: "flac", ogg: "ogg", opus: "ogg" },
  video: { mp4: "mp4", mov: "quicktime", m4v: "mp4", webm: "webm" },
};

export function mediaInput(value: unknown, agent: boolean): MediaInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("invalid_metadata");
  const raw = value as Record<string, unknown>;
  const allowed = ["file_name","size","group_id","title","body","occurred_at","project","tags","source_ref","attach_to","sensitivity"];
  if (agent) allowed.push("channel");
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new InputError("invalid_metadata");
  function field(key: string, max: number) {
    const s = raw[key];
    if (s === undefined) return;
    if (typeof s !== "string" || s.length > max || s.includes("\0") ||
      key !== "body" && (!s.trim() || /[\x00-\x1f\x7f\u2028\u2029]/.test(s))) throw new InputError("invalid_metadata");
    return key === "body" ? s : s.trim();
  }
  const name = field("file_name", 512), size = raw.size, group = field("group_id", 36);
  if (!name || /[\\/:]/.test(name)) throw new InputError("invalid_file_name");
  const ext = extname(name).slice(1).toLowerCase();
  const kind = (Object.keys(extensions) as MediaKind[]).find(k => Object.hasOwn(extensions[k], ext));
  if (!kind) throw new InputError("unsupported_format");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) throw new InputError("invalid_size");
  if (!group || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(group)) throw new InputError("invalid_group");
  const channel = agent ? raw.channel : "app";
  if (channel !== "app" && channel !== "cli" && channel !== "mcp" || agent && channel === "app") throw new InputError("invalid_channel");
  const at = field("occurred_at", 64), target = field("attach_to", 28)?.replace(/^v:/, "");
  if (at && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(at) ||
    !Number.isFinite(Date.parse(at)) || new Date(at.slice(0, 10)).toISOString().slice(0, 10) !== at.slice(0, 10))) throw new InputError("invalid_time");
  if (target && !recordId.test(target)) throw new InputError("invalid_target");
  const tags = raw.tags === undefined ? [] : raw.tags;
  if (!Array.isArray(tags) || tags.length > 20 || tags.some(t => typeof t !== "string" || t.length > 50 || !t.trim() ||
    /[\x00-\x1f\x7f]/.test(t))) throw new InputError("invalid_tags");
  const sensitivity = raw.sensitivity === undefined ? "normal" : raw.sensitivity;
  if (sensitivity !== "normal" && sensitivity !== "private") throw new InputError("invalid_sensitivity");
  const title = field("title", 200) ?? [...name].slice(0, 200).join("");
  const body = field("body", 200000) ?? "", project = field("project", 200);
  // A private-key block may span the title and note. Use the same boundary rule
  // for all fields before storing secondary copies in the library and its links.
  const scrubbed = redactScreenRead([title,body,name,project ?? "",...tags].map(value => [value]))
    .map(lines => lines.join("\n"));
  return { file_name: redactString(scrubbed[2]!).text, size, group_id: group.toLowerCase(), kind, mime: kind + "/" + extensions[kind][ext],
    channel, title: scrubbed[0]!, body: scrubbed[1]!, occurred_at: at, project: project && scrubbed[3],
    tags: scrubbed.slice(4).map(t => t.trim()), source_ref: field("source_ref",400), sensitivity, attach_to: target };
}

// A suffix or a caller-supplied Content-Type alone must not turn an arbitrary local file into a media record.
// The native decoder validates the full stream during recognition.
export function matchesContainer(mime: string, head: Buffer): boolean {
  const is = (at: number, text: string) => head.toString("latin1", at, at + text.length) === text;
  const atom = is(4, "ftyp") && head.length >= 16;
  const heif = atom && /(?:heic|heix|hevc|hevx|mif1|msf1)/.test(head.toString("latin1",8,Math.min(64,head.readUInt32BE())));
  switch (mime) {
    case "image/jpeg": return is(0, "\xff\xd8\xff");
    case "image/png": return is(0, "\x89PNG\r\n\x1a\n") && is(12,"IHDR");
    case "image/webp": return is(0,"RIFF") && is(8,"WEBP");
    case "image/heic": case "image/heif": return heif;
    case "audio/wav": return (is(0,"RIFF") || is(0,"RF64")) && is(8,"WAVE");
    case "audio/mpeg": return is(0,"ID3") || head[0] === 255 && (head[1] & 0xe0) === 0xe0;
    case "audio/aac": return is(0,"ID3") || head[0] === 255 && (head[1] & 0xf6) === 0xf0;
    case "audio/flac": return is(0,"fLaC");
    case "audio/ogg": return is(0,"OggS");
    case "video/webm": return is(0,"\x1a\x45\xdf\xa3");
    case "video/quicktime": if (is(4,"moov") || is(4,"mdat") || is(4,"wide")) return true;
    case "audio/mp4": case "video/mp4": return atom && !heif;
    default: return false;
  }
}
