import { Canvas, computed, View, type JSX } from "nsh";
import { encode } from "uqr";

// Local drawing only. Never place an invitation URI in an image URL, a
// component ID, accessible text or a persistent image cache.
export function QrCode(p: {
  value: string;
  size?: number;
  label: string;
  fallback: JSX.Element;
  children: JSX.Element;
}) {
  const matrix = computed(() => {
    try {
      return encode(p.value, { ecc: "L", border: 4 });
    } catch {
      return undefined;
    }
  });
  return (
    <>
      {matrix() ? (
        <>
          <View style={{ alignItems: "center" }}>
            <Canvas
              testID="pairing-qr"
              accessibilityLabel={p.label}
              role="image"
              style={{ width: p.size ?? 216, height: p.size ?? 216 }}
              draw={(ctx, bounds) => {
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, bounds.width, bounds.height);
                const qr = matrix();
                if (!qr) return;
                const n = qr.size,
                  scale = Math.min(bounds.width, bounds.height) / n;
                ctx.fillStyle = "#000000";
                for (let y = 0; y < n; y++) {
                  const row = qr.data[y],
                    top = Math.round(y * scale),
                    bottom = Math.round((y + 1) * scale);
                  for (let x = 0; x < n; ) {
                    if (!row[x]) {
                      x++;
                      continue;
                    }
                    const start = Math.round(x * scale);
                    while (x < n && row[x]) x++;
                    ctx.fillRect(start, top, Math.round(x * scale) - start, bottom - top);
                  }
                }
              }}
            />
          </View>
          {p.children}
        </>
      ) : (
        p.fallback
      )}
    </>
  );
}
