import { expect, test } from "bun:test";
import { accents, colorsFor, initialAppearance } from "../../packages/tacit-ui/theme/colors";
import fixture from "../../schema/fixtures/initial-appearance.json";

function brightness(hex: string) {
  const channels = hex
    .slice(1)
    .match(/../g)!
    .map((value) => parseInt(value, 16) / 255)
    .map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a: string, b: string) {
  const x = brightness(a),
    y = brightness(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
for (const dark of [false, true])
  for (const accent of [null, ...accents]) {
    test(
      "native controls stay readable in " +
        (dark ? "dark" : "light") +
        " mode with " +
        (accent ?? "default") +
        " accent",
      () => {
        const c = colorsFor(dark, accent);
        for (const background of [c.bg, c.sidebar, c.paper, c.selected, c.hover]) {
          expect(contrast(c.ink, background)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(c.body, background)).toBeGreaterThanOrEqual(4.5);
          expect(contrast(c.accent, background)).toBeGreaterThanOrEqual(3);
          expect(contrast(c.attention, background)).toBeGreaterThanOrEqual(3);
        }
        expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
      },
    );
  }

test("new and upgraded installations keep the shared appearance defaults and explicit choices", () => {
  for (const { saved, existing, expected } of fixture) {
    expect(initialAppearance(saved, existing)).toBe(expected as ReturnType<typeof initialAppearance>);
  }
});
