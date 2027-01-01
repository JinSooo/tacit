import { Canvas, View } from "nsh";
import { palette as c } from "../appearance";
import { ServiceIcon } from "./Controls";

// Static brand artwork. It deliberately never reads the microphone level.
export function WelcomeSurface() {
  return (
    <View
      style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: c().bg }}
      accessibilityElementsHidden
    >
      <Canvas
        style={{ flex: 1 }}
        draw={(cx, { width, height }) => {
          const h = Math.min((width * 640) / 1340, height * 1.0667);
          cx.save();
          cx.translate(0, (height - h) / 2);
          cx.scale(width / 1340, h / 640);
          const wash = cx.createLinearGradient(0, 0, 1340, 0);
          wash.addColorStop(0, "#FF942A2E");
          wash.addColorStop(0.14, "#FF5E26BF");
          wash.addColorStop(0.41, "#F32E1429");
          wash.addColorStop(0.6, "#FF2B0021");
          wash.addColorStop(0.85, "#FF531CC9");
          wash.addColorStop(1, "#FF83354F");
          cx.strokeStyle = wash;
          cx.lineWidth = 0.96;
          for (let i = 0; i < 39; i++) {
            const t = i / 38;
            cx.beginPath();
            cx.moveTo(0, 290 - 56 * t);
            cx.bezierCurveTo(112, 460 - 320 * t, 178, 394 - 56 * t, 302, 282 + 42 * t);
            cx.bezierCurveTo(566, 104 + 211 * t, 743, 504 - 111 * t, 964, 316 + 24 * t);
            cx.bezierCurveTo(1120, 178 + 128 * t, 1204, 261 + 306 * t, 1340, 342 + 148 * t);
            cx.stroke();
          }
          cx.restore();
        }}
      />
    </View>
  );
}

export function WelcomeSignal() {
  return (
    <View style={{ height: 62, justifyContent: "center" }} accessibilityElementsHidden>
      <ServiceIcon id="tacit" size={54} />
      <Canvas
        style={{ position: "absolute", top: -4, right: -28, width: 320, height: 68 }}
        draw={(cx) => {
          cx.lineCap = "round";
          cx.lineWidth = 1.7;
          cx.strokeStyle = c().accent;
          for (let index = 0; index <= 100; index++) {
            const t = index / 100;
            const bell = (center: number, radius: number) => Math.exp(-(((t - center) / radius) ** 2));
            const level =
              9 * bell(0.23, 0.075) +
              15 * bell(0.47, 0.074) +
              7 * bell(0.58, 0.046) +
              25 * bell(0.78, 0.084) +
              12 * bell(0.94, 0.032);
            const gain = 0.68 + 0.18 * Math.sin(t * 157) + 0.14 * Math.cos(t * 71);
            const y = 34 + Math.sin(10 * t - 1.6) * 3;
            const half = 1.1 + level * gain;
            cx.globalAlpha = Math.min(1, 1.35 * t, 1 - (t - 0.75) * 2.24);
            cx.beginPath();
            cx.moveTo(t * 320, y - half);
            cx.lineTo(t * 320, y + half);
            cx.stroke();
          }
          cx.globalAlpha = 1;
        }}
      />
    </View>
  );
}
