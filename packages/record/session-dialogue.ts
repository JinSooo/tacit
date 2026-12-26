export interface SessionTurn { role: string; text: string; /** Where `text` begins in the body. */ start: number }

/**
 * Splits an AI session into turns by the markers it was stored with (`schema/fixtures/session-dialogue.json`).
 * `lead` is text before the first marker: the rest of a turn that began in the previous record.
 */
export function splitSession(body: string, clock?: unknown): { lead: string; turns: SessionTurn[] } {
  let markers = [...body.matchAll(/(?:^|\n\n)\[(我|AI)\] /g)];
  if (clock !== undefined) {
    const times = typeof clock === "string" ? clock.split(",") : [];
    if (times.length !== markers.length || markers[0]?.index !== 0 || times.some((t, i) =>
      !(i > 0 && t === "-1") && (!/^\d{1,7}$/.test(t) || Number(t) >= 3_600_000))) {
      // Broken metadata cannot provide evidence of who spoke.
      return { lead: body, turns: [] };
    }
    markers = markers.filter((_, i) => times[i] !== "-1");
  }
  return {
    lead: markers.length ? body.slice(0, markers[0]!.index).trim() : "",
    turns: markers.map((marker, i) => {
      const from = marker.index + marker[0].length, said = body.slice(from, markers[i + 1]?.index ?? body.length).trimEnd();
      return { role: marker[1]!, text: said.trimStart(), start: from + said.length - said.trimStart().length };
    }),
  };
}

/** Excerpts can outlive their clock metadata. Quote embedded labels before
 * cutting or cleaning text so another pass cannot promote them to speakers. */
export function sessionMaterial(body: string, clock: unknown) {
  if (clock === undefined) return body;
  const { turns } = splitSession(body, clock);
  return turns.map(t => "[" + t.role + "] " + t.text.replace(/\n\n(?=\[(?:我|AI)\] )/g, "\n\n> ")).join("\n\n");
}
