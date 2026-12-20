import { redactString } from "./redaction.ts";

const prefix = /^([ \t\u3000]*(?:\[\d\d:\d\d:\d\d\][ \t\u3000]*)?)对方[ \t\u3000]*([0-9]+)([：:])/u;

export function numberedParticipant(line: string): string | undefined {
  return prefix.exec(line)?.[2]?.replace(/^0+/, "") || undefined;
}

export function displayParticipantLine(line: string, name: string): string {
  return line.replace(prefix, (_, before: string, _number: string, colon: string) => before + name + colon);
}

export function normalizeParticipantName(input: string): string | undefined {
  if (/[\p{Cc}\p{Cs}\u2028\u2029：[\]:]/u.test(input)) return undefined;
  const name = input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if ([...name].length > 32 || /^(?:我|对方(?:\p{White_Space}*[0-9]+)?|me|speaker\p{White_Space}*[0-9]+)$/iu.test(name) ||
      redactString(name).text !== name) return undefined;
  return name;
}

