export interface SessionTurn { role: string; text: string; /** Where `text` begins in the body. */ start: number }

/**
 * Splits an AI session into turns by the markers it was stored with (`schema/fixtures/session-dialogue.json`).
 * `lead` is text before the first marker: the rest of a turn that began in the previous record.
 */
export function splitSession(body: string): { lead: string; turns: SessionTurn[] } {
  const markers = [...body.matchAll(/(?:^|\n\n)\[(我|AI)\] /g)];
  return {
    lead: markers.length ? body.slice(0, markers[0]!.index).trim() : "",
    turns: markers.map((marker, i) => {
      const from = marker.index + marker[0].length, said = body.slice(from, markers[i + 1]?.index ?? body.length).trimEnd();
      return { role: marker[1]!, text: said.trimStart(), start: from + said.length - said.trimStart().length };
    }),
  };
}
