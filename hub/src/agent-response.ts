/** Budget for the text inside an MCP content item, including JSON escapes and continuation cursors. */
export const AGENT_TEXT_LIMIT = 40_000;
const AGENT_TOKEN_BUDGET = 12_000;
export const NO_PROJECT = "No Tacit project matches this directory. Check the repository's absolute working directory. Only search outside the project if the user requested a broader review.";

export function estimateTokens(text: string) {
  let ascii = 0, other = 0;
  for (const ch of text) ch.codePointAt(0)! < 128 ? ascii++ : other++;
  return other + Math.ceil(ascii / 4);
}

/** A search or segment-evidence ID pins the immutable source version. */
export function sourceVersionId(handle: unknown) {
  return typeof handle === "string" ? /^v:([0-9A-HJKMNP-TV-Z]{26})$/.exec(handle)?.[1] : undefined;
}

export function fitsAgentText(text: string) {
  return Buffer.byteLength(text) <= AGENT_TEXT_LIMIT && estimateTokens(text) <= AGENT_TOKEN_BUDGET;
}

export function fitsResponse(value: unknown) {
  return fitsAgentText(JSON.stringify(value));
}

type Fields = Record<string, any>;

/** Only oversized objects lose fields. Keep record identity intact for a subsequent pinned get. */
export function fitItem(item: Fields, fits: () => boolean) {
  if (fits()) return;
  item.truncated = true;
  const preserved = new Set(["id", "version_id", "record_id", "content_hash"]);
  while (!fits()) {
    let largest: { parent: Fields; key: string; size: number } | undefined;
    function visit(parent: Fields) {
      for (const [key, value] of Object.entries(parent)) {
        if (preserved.has(key)) continue;
        if (typeof value === "string" && value.length > 80 || Array.isArray(value) && value.length) {
          const size = Buffer.byteLength(JSON.stringify(value));
          if (!largest || size > largest.size) largest = { parent, key, size };
        } else if (value && typeof value === "object" && !Array.isArray(value)) visit(value);
      }
    }
    visit(item);
    if (!largest) {
      // A legacy detail can exceed the cap through thousands of small properties alone.
      const identity = new Set([...preserved, "title", "name", "source", "device", "t_start", "t_end", "private", "sensitivity", "truncated"]);
      for (const key of Object.keys(item)) if (!identity.has(key)) delete item[key];
      return;
    }
    const { parent, key } = largest;
    const value = parent[key];
    if (typeof value === "string") {
      const points = Array.from(value);
      parent[key] = points.slice(0, Math.floor(points.length / 2)).join("") + "…";
    } else parent[key] = value.slice(0, Math.floor(value.length / 2));
  }
}
