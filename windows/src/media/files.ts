import type { PassageFocus } from "../search/focus";

export const supported = {
  image: ["jpg","jpeg","png","webp","heic","heif"],
  audio: ["wav","m4a","mp3","aac","flac","ogg","opus"],
  video: ["mp4","mov","m4v","webm"],
};
export type MediaState = "saving" | "processing" | "ready" | "failed" | "rejected";
export type Receipt = { id:string; state:"processing" | "ready" | "failed"; duplicate:boolean };
export type MediaMatch = {
  phrase:string; frame_at_ms:number; record_id:string; speech_at_ms?:number; spoken_at?:string;
  version_id?:string; line_index?:number;
};
export type MediaItem = Receipt & {
  kind:keyof typeof supported; title:string; available:boolean; size:number;
  duration_ms?:number; cues:{kind:"ocr"|"speech";at_ms:number;end_ms?:number;text:string}[];
  attachments:string[]; versions:string[]; projects:string[]; channel:string; operator:string; tags?:string[];
  matches?:MediaMatch[];
};

export function speechFocus(match:MediaMatch):PassageFocus|undefined {
  const line = match.line_index, clock = match.speech_at_ms;
  if (match.version_id && line !== undefined && Number.isSafeInteger(line) && line >= 0)
    return {kind:"query", version:match.version_id, text:match.phrase, line};
  if (clock !== undefined && Number.isSafeInteger(clock) && clock >= 0)
    return {kind:"query", version:match.record_id, text:match.phrase, mediaAtMs:clock};
}

const normalized = (text:string) => text.normalize("NFKC").toLowerCase().replace(/[ \t]+/g," ");
export function selectedSpeech(item:Pick<MediaItem,"id"|"cues">, focus?:PassageFocus) {
  if (focus?.version !== item.id || focus.mediaAtMs === undefined || !focus.text) return;
  const phrase = normalized(focus.text);
  return item.cues.find(cue => cue.kind === "speech" && cue.at_ms === focus.mediaAtMs && normalized(cue.text).includes(phrase));
}

export function timeCode(ms:number) {
  const seconds = Math.floor(ms / 1000);
  const pad = (n:number) => String(n).padStart(2,"0");
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + ":" : "") + pad(Math.floor(seconds / 60) % 60) + ":" + pad(seconds % 60);
}
