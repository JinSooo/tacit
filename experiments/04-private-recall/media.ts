// Only synthetic, single-track 16 kHz mono sources are used by this lab.
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const rate = 16_000;
export type Codec = "flac" | "aac" | "float" | "jpeg";
export type Piece = {
  encoded: Buffer; samples: number; leading: number; // leading is measured for this encoder, never guessed for an old file
};
export type Media = { codec: Codec; groups: Piece[][] };
const pcmInput = ["-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0"];
const common = ["-nostdin", "-v", "error", "-threads", "1"];

function make(args: string[], input?: Buffer) {
  const proc = spawnSync("ffmpeg", [...common, ...args, "pipe:1"], { input, timeout: 10_000, maxBuffer: 8 << 20 });
  if (proc.status !== 0) throw Error("synthetic media creation failed: " + proc.stderr?.toString().slice(-200));
  return proc.stdout;
}

// FFmpeg transfer is in-memory. Time to the callback includes child launch and decoding.
// A bounded output also guards against an invalid sample duration.
export function decode(codec: Codec, encoded: Buffer, samples: number, leading: number, signal: AbortSignal): Promise<Buffer> {
  if (codec === "float") {
    if (leading || encoded.length !== samples * 4) throw Error("invalid lossless block");
    return Promise.resolve(Buffer.from(encoded));
  }
  const args = codec === "jpeg"
    ? ["-f", "mjpeg", "-i", "pipe:0", "-frames:v", "1", "-f", "null"]
    : ["-f", codec, "-i", "pipe:0", "-f", "s16le"];
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", [...common, "-xerror", ...args, "pipe:1"],
      { encoding: "buffer", signal, timeout: 5_000, maxBuffer: (samples + leading + 4096) * 2 },
      (error, output) => {
        if (error) return reject(Error("decode failed"));
        if (codec === "jpeg") return resolve(Buffer.from(encoded));
        const end = (leading + samples) * 2;
        if (end > output.length || (codec === "flac" && (leading || end !== output.length))) {
          output.fill(0);
          return reject(Error("unexpected sample count"));
        }
        const result = Buffer.from(output.subarray(leading * 2, end));
        output.fill(0);
        resolve(result);
      });
    child.stdin!.on("error", () => reject(Error("decode pipe closed")));
    child.stdin!.end(encoded);
  });
}

export function syntheticVoice() {
  const tmp = mkdtempSync(join(tmpdir(), "tacit-made-up-"));
  try {
    const path = join(tmp, "fixture.aiff");
    const spoken = spawnSync("say", ["-v", "Tingting", "-r", "195", "-o", path,
      "周三的例会改到下午两点，先核对样品，再确认运输时间。蓝色样品送到一号楼，白色样品留下来做下一轮测试。"]);
    if (spoken.status !== 0) throw Error("a local synthetic voice is required for the timing run");
    return make(["-i", path, "-ar", String(rate), "-ac", "1", "-f", "s16le"]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function phone(voice?: Buffer, seconds = 61.25) {
  const pcm = Buffer.alloc(rate * seconds * 2);
  let seed = 20261231;
  for (let i = 0; i < pcm.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sample = voice ? voice.readInt16LE(i % voice.length) : 0;
    const amplitude = voice ? [16, 64, 256, 1024, 4][Math.floor(i / (rate * 10)) % 5] : 13_000;
    const value = sample + Math.round(amplitude * (seed / 0x80000000 - 1));
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i);
  }
  const groups: Piece[][] = [];
  for (let at = 0; at < pcm.length; at += 5 * rate * 2) {
    if (at % (30 * rate * 2) === 0) groups.push([]);
    const block = pcm.subarray(at, at + 5 * rate * 2);
    const encoded = make([...pcmInput, "-c:a", "flac", "-compression_level", "5",
      "-metadata_header_padding", "0", "-f", "flac"], block);
    groups.at(-1)!.push({ encoded, samples: block.length / 2, leading: 0 });
  }
  return { pcm, media: { codec: "flac", groups } as Media };
}

// These single-file formats are never fed back through a lossy encoder.
export function otherFixtures(pcm: Buffer) {
  const samples = Math.min(pcm.length / 2, rate * 10);
  const raw = pcm.subarray(0, samples * 2);
  const aac = make([...pcmInput, "-c:a", "aac", "-b:a", "32k", "-f", "adts"], raw);
  const jpeg = make(["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=1", "-frames:v", "1", "-f", "mjpeg"]);
  const float = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) float.writeFloatLE(raw.readInt16LE(2 * i) / 32768, i * 4);
  const single = (codec: Codec, encoded: Buffer, n = samples, leading = 0): Media =>
    ({ codec, groups: [[{ encoded, samples: n, leading }]] });
  return {
    // 1024 is specific to this FFmpeg AAC fixture, not the CoreAudio capture contract.
    aac: single("aac", aac, samples, 1024), image: single("jpeg", jpeg, 1), cut: single("float", float),
  };
}
