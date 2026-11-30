import { useMemo } from "react";
import { encode } from "uqr";

/** Crisp SVG QR code rendered directly from uqr's module matrix (no raw HTML injection). */
export function QrCode({ value, size = 200, label }: { value: string; size?: number; label: string }) {
  const { modules, path } = useMemo(() => {
    const qr = encode(value, { ecc: "L", border: 2 });
    const parts: string[] = [];
    for (let y = 0; y < qr.size; y++) {
      const row = qr.data[y];
      for (let x = 0; x < qr.size; x++) {
        if (row[x]) parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
    return { modules: qr.size, path: parts.join("") };
  }, [value]);

  return (
    <svg
      className="qr-code"
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={modules} height={modules} fill="#ffffff" />
      <path d={path} fill="#111111" />
    </svg>
  );
}
