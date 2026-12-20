/** Keep the pairing protocol's 200 UTF-16 unit limit. A name is one visible line. */
export function normalizeDeviceName(input: unknown): string | undefined {
  const name = typeof input === "string" ? input.trim() : "";
  // Default-ignorable characters can be part of emoji. Braille blank is a symbol,
  // but neither makes a name visible on its own.
  if (name.length > 200 || !/[^\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(name) ||
      /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)) return;
  return name;
}
