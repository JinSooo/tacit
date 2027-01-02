import { signal, Text, token, View } from "nsh";
import { palette as c, scaled } from "./display";

type Fit = { text: string; size: number; column: number; lines: number; target: number; retried: boolean };

// Use the platform's measured lines, not a character count. In particular,
// a Chinese sentence containing a URL can wrap very differently on Windows.
export function ReadingLead(p: { text: string; id?: string }) {
  const column = signal(0);
  const fit = signal<Fit>();
  const size = () => scaled(18);
  function current() {
    const f = fit();
    return f && f.column === column() && f.size === size() && f.text === p.text ? f : undefined;
  }
  return (
    <View onLayout={(event) => column.set(event.bounds.size.width)}>
      <Text
        testID={p.id}
        style={{
          fontFamily: token("font-serif"),
          fontSize: size(),
          lineHeight: scaled(31),
          color: c().ink,
          maxWidth: current()?.target,
        }}
        onTextLayout={({ lines }) => {
          const width = column();
          if (!width) return;
          const f = current();
          if (f) {
            // A long word or explicit newline may add a line at the new
            // width. Try once halfway back, then use the original column.
            if (lines.length > f.lines && f.target < width) {
              const target = f.retried ? width : Math.ceil((f.target + width) / 2);
              fit.set({ ...f, target, retried: true });
            }
            return;
          }
          if (lines.length < 2 || lines.length > 4) return;
          const total = lines.reduce((sum, line) => sum + line.bounds.size.width, 0);
          if (total <= width || total >= (lines.length - 0.35) * width) return;
          const target = Math.ceil((total / lines.length) * 1.12);
          if (target < width)
            fit.set({ text: p.text, size: size(), column: width, lines: lines.length, target, retried: false });
        }}
      >
        {p.text}
      </Text>
    </View>
  );
}
