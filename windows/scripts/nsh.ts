import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { compiler, run, version } from "../../scripts/nsh-sdk";
import { enso } from "../src/ui/enso";
import etch from "../src/assets/tacit-etch.json";

// The bundle is embedded in Tacit.exe. Inline the small set of Phosphor
// commands, source marks and service artwork. No network or file grants.
function artwork() {
  const list =
    `sidebar-simple gear-six chat-circle-dots open-ai-logo squares-four app-window plugs-connected calendar-blank
    magnifying-glass clock-counter-clockwise folder folder-dashed caret-left caret-right caret-down caret-up
    arrow-left arrow-clockwise arrow-square-out arrows-out-simple check check-circle circle circle-dashed eye-slash
    dots-three x x-circle plus minus pencil-simple note-pencil copy share-network bookmark-simple list list-bullets
    rows funnel-simple link info chat-circle microphone microphone-slash waveform user-sound play pause stop lock-key cloud
    database hard-drives desktop devices laptop device-mobile watch globe shield-check power sparkle terminal-window
    sun-dim sun-horizon arrow-up-right lock clock timer file-text sliders-horizontal paper-plane-tilt wrench translate warning pause-circle play-circle
    broom arrow-circle-up plus-circle caret-up-down cpu clock-clockwise pulse book-open article mailbox
    arrow-circle-down quotes hourglass globe-simple tray list-magnifying-glass file`
      .trim()
      .split(/\s+/);
  const icons: Record<string, string> = {};
  const logos: Record<string, string> = {
    tacit: "data:image/svg+xml;base64," + readFileSync("src/assets/tacit.svg").toString("base64"),
  };
  for (const size of ["compact", "standard"] as const) {
    const outline = size === "compact" ? enso.compact : enso.stroke;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${enso.viewBox}"><path fill-rule="evenodd" d="${outline + etch[size]}"/></svg>`;
    logos["tacit-" + size] = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  }
  for (const name of list) {
    const path = "node_modules/@phosphor-icons/core/assets/regular/" + name + ".svg";
    icons[name] = "data:image/svg+xml;base64," + readFileSync(path).toString("base64");
  }
  // Keep the filled and layered reader marks separate from toolbar
  // commands with the same name. The 24-unit paths match SourceMark.swift.
  const sourceMarks: Record<string, string> = { "open-ai-logo": icons["open-ai-logo"]! };
  for (const name of [
    "asterisk",
    "chat-circle-dots",
    "chats-circle",
    "code",
    "device-mobile",
    "file-text",
    "plugs-connected",
    "terminal-window",
  ]) {
    const path = "node_modules/@phosphor-icons/core/assets/fill/" + name + "-fill.svg";
    sourceMarks[name] = "data:image/svg+xml;base64," + readFileSync(path).toString("base64");
  }
  // Directory enumeration order differs between build hosts.
  for (const file of readdirSync("src/assets/sources")
    .sort()
    .filter((name) => name.endsWith(".svg"))) {
    sourceMarks[file.slice(0, -4)] =
      "data:image/svg+xml;base64," + readFileSync("src/assets/sources/" + file).toString("base64");
  }
  for (const file of readdirSync("src/assets/logos")
    .sort()
    .filter((name) => /\.(svg|png)$/.test(name))) {
    const type = file.endsWith(".svg") ? "svg+xml" : "png";
    logos[file.split(".")[0]!] =
      "data:image/" + type + ";base64," + readFileSync("src/assets/logos/" + file).toString("base64");
  }
  mkdirSync(".nsh", { recursive: true });
  writeFileSync(
    ".nsh/artwork.ts",
    "export const icons = " +
      JSON.stringify(icons) +
      ";\nexport const sourceMarks: Record<string,string> = " +
      JSON.stringify(sourceMarks) +
      ";\nexport const logos: Record<string,string> = " +
      JSON.stringify(logos) +
      ";\n",
  );
}

// SwiftPM cannot track imports from the desktop reader. Include names as well
// as contents so deleted sources, branch switches and restored mtimes count.
function macDigest() {
  const hash = createHash("sha256");
  const files = ["../scripts/nsh-sdk.ts", "scripts/nsh.ts", "App.tsx", "Mac.tsx", "tsconfig.json", "nsh.json", "package.json", "bun.lock"];
  for (const cwd of ["src", "../packages"]) {
    const entries = new Bun.Glob("**/*.{ts,tsx,js,json,png,svg}").scanSync({ cwd, onlyFiles: true });
    for (const name of entries) if (!name.includes("node_modules/") && !name.startsWith("tacit-ui/mobile/")) files.push(join(cwd, name));
  }
  for (const file of files.sort()) {
    const data = readFileSync(file);
    hash.update(file).update("\0").update(String(data.length)).update("\0").update(data);
  }
  return hash.digest("hex");
}

const [action = "build", ...args] = process.argv.slice(2);
const macOut = "../collector/.build/nsh/ui";
const bundle = join(macOut, "bundle.nshc");
const stamp = join(macOut, "sources.sha256");
const digest = action === "mac" ? macDigest() : "";
if (action === "mac") {
  const manifest = Bun.TOML.parse(readFileSync("../collector/NSH/Cargo.toml", "utf8")) as {
    dependencies: Record<string, { version?: string }>;
  };
  if (["nsh-platform-macos", "nsh-engine", "nsh-base"].some(name => manifest.dependencies[name]?.version !== "=" + version))
    throw new Error("The Mac engine and NSH compiler versions must match.");
  if (statSync(bundle, { throwIfNoEntry: false })?.size && existsSync(stamp) && readFileSync(stamp, "utf8") === digest)
    process.exit(0);
}

const nsh = compiler();
artwork();
if (action === "mac") {
  run(nsh, "check");
  mkdirSync(macOut, { recursive: true });
  const staging = mkdtempSync(join(macOut, "compile-"));
  try {
    const output = join(staging, "bundle.nshc");
    run(nsh, "build", "Mac.tsx", "--release", "--out", staging);
    if (!statSync(output, { throwIfNoEntry: false })?.size) throw new Error("Missing Mac NSH bytecode");
    rmSync(stamp, { force: true });
    renameSync(output, bundle);
    writeFileSync(stamp, digest);
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
} else if (action === "build") {
  // QuickJS bytecode is private to its engine. Fail the build if the Rust
  // host and the trusted compiler are upgraded independently.
  const cargo = Bun.TOML.parse(readFileSync("src-tauri/Cargo.toml", "utf8")) as {
    target?: { "cfg(windows)"?: { dependencies?: Record<string, { version?: string }> } };
  };
  const native = cargo.target?.["cfg(windows)"]?.dependencies;
  if (["nsh-platform-windows", "nsh-engine", "nsh-base"].some((name) => native?.[name]?.version !== "=" + version))
    throw new Error("Build the Windows host and NSH bytecode with the same pinned release");
  run(nsh, "check");
  rmSync("dist/bundle.nshc", { force: true });
  run(nsh, "build", "--release", "--out", "dist", ...args);
  if (!statSync("dist/bundle.nshc", { throwIfNoEntry: false })?.size) throw new Error("Missing NSH bytecode");
} else {
  run(nsh, action, ...args);
}
