// Keep the compiler and the Windows engine on the same NSH release. A matching
// local installation works offline. CI downloads the pinned SDK on first use.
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
import { homedir } from "node:os";
import { enso } from "../src/ui/enso";
import etch from "../src/assets/tacit-etch.json";

const version = "0.12.0";
const sdk: Record<string, string> = {
  "linux-arm64": "f944b07238214d1e625d49dde7a15652d838f759e44524fbe62a3a9ba0d3cbf3",
  "linux-x86_64": "51bfac1ad4a0cda659142aa786fb90de2f141ef26c8c93571348c13a9a693cb0",
  "macos-arm64": "630bf19f5a5c056029a3d6d87053ba3432773b0d5abc936663c8932dd75ed5b2",
  "macos-x86_64": "c916ac8ee3759f7e00db51b7b743e4acc367d6373632f37e61d9b019d578a10f",
  "windows-arm64": "d1f85ef423a95f34018ac3995e8ffd6a31f163f0d7d5bff82ad8c7e27293a606",
  "windows-x86_64": "d2301b25c0356f74ff3fdbcf738a527f0eaec168ede43b5263639e7460073430",
};

function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
  if (!result.success) process.exit(result.exitCode || 1);
}

function matchesCompiler(binary: string) {
  const result = Bun.spawnSync([binary, "--version"]);
  return result.success && result.stdout.toString().trim().split(/\s+/)[1] === version;
}

function compiler() {
  const local = Bun.which("nsh");
  if (local && matchesCompiler(local)) return local;
  const windows = process.platform === "win32";
  const platform = windows ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
  const name = platform + "-" + (process.arch === "x64" ? "x86_64" : process.arch);
  if (!sdk[name]) throw new Error("No NSH SDK for " + name);
  const root = join(homedir(), ".cache", "tacit-nsh");
  const home = join(root, version + "-" + name);
  const binary = join(home, "bin", windows ? "nsh.exe" : "nsh");
  if (!existsSync(binary)) {
    mkdirSync(root, { recursive: true });
    const temp = mkdtempSync(join(root, "download-"));
    try {
      const file = "nsh-" + name + (windows ? ".zip" : ".tar.gz");
      const archive = join(temp, file);
      run(
        "curl",
        "-fLsS",
        "--retry",
        "3",
        "-o",
        archive,
        "https://github.com/longbridge/nsh/releases/download/v" + version + "/" + file,
      );
      if (createHash("sha256").update(readFileSync(archive)).digest("hex") !== sdk[name])
        throw new Error("NSH archive checksum mismatch");
      run("tar", "-xf", archive, "-C", temp);
      if (!existsSync(binary)) renameSync(join(temp, "nsh"), home);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!matchesCompiler(binary)) throw new Error("The cached NSH compiler does not match " + version);
  process.env.NSH_HOME = home;
  return binary;
}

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
    sun-dim timer file-text sliders-horizontal paper-plane-tilt wrench translate warning pause-circle play-circle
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

const [action = "build", ...args] = process.argv.slice(2);
const nsh = compiler();
artwork();
if (action === "build") {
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
