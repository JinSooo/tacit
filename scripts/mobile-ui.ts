// Both phone hosts run the same local bytecode, including in debug builds.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AGENT_SESSIONS } from "../packages/record/agent-tools";
import { serviceFile } from "../packages/tacit-ui/theme/service-icons";
import { compiler, run } from "./nsh-sdk";
import { prepareAndroid, prepareIOS } from "./mobile-runtime";

// These monochrome Phosphor paths already ship with the Android host.
// Reuse the same small-size cutouts without installing the desktop SDK.
function phoneGlyph(name: string) {
  const path = "android/app/src/main/res/drawable/src_" + name.replaceAll("-", "_") + ".xml";
  const xml = readFileSync(path, "utf8");
  const paths = [...xml.matchAll(/android:pathData="([MmLlHhVvCcSsQqTtAaZz0-9., \-]+)"/g)];
  if (paths.length !== 1 || !xml.includes('android:viewportWidth="256"') || !xml.includes('android:viewportHeight="256"'))
    throw new Error("Expected a single 256-unit source glyph in " + path);
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path d="' + paths[0]![1] + '"/></svg>';
}

function compile(out: string) {
  const nsh = compiler();
  const artwork: Record<string, string> = {};
  const glyphs = ["wave", "watch-wave", "phone-wave", "globe", "pen", "fix", "app-window", "squares-four"];
  const logos = ["wechat", "claude", ...AGENT_SESSIONS.map(({ id }) => serviceFile(id))];
  for (const name of [...glyphs, ...logos]) {
    const folder = glyphs.includes(name) ? "sources" : "logos";
    const ext = name === "doubaowork" ? "png" : "svg";
    const data = readFileSync("windows/src/assets/" + folder + "/" + name + "." + ext);
    artwork[name] = "data:image/" + (ext === "png" ? "png" : "svg+xml") + ";base64," + data.toString("base64");
  }
  for (const name of ["device-mobile", "chat-circle-dots", "terminal-window"]) {
    artwork[name] = "data:image/svg+xml;base64," + Buffer.from(phoneGlyph(name)).toString("base64");
  }
  const notices = ["native/nsh-mobile/LICENSE-APACHE", "windows/src/assets/logos/LICENSE",
                   "android/app/src/main/assets/licenses/phosphor/LICENSE.txt"]
    .map(path => readFileSync(path, "utf8").trim()).join("\n\n");
  // Both IDEs can build concurrently. Keep NSH's generated compiler state,
  // type files and artwork private to this invocation.
  const temp = mkdtempSync(join(out, "compile-"));
  const work = join(temp, "tacit-ui/mobile");
  const prior = process.cwd();
  try {
    mkdirSync(join(work, ".nsh"), { recursive: true });
    for (const path of ["App.tsx", "model.ts", "layout.ts", "package.json", "tsconfig.json", "nsh.json", "../theme/colors.ts",
                        "../theme/service-icons.ts", "../../record/agent-tools.ts"]) {
      const dest = join(work, path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join("packages/tacit-ui/mobile", path), dest);
    }
    writeFileSync(join(work, ".nsh/marks.ts"), "export const marks: Record<string, string> = " + JSON.stringify(artwork) + ";\n");
    process.chdir(work);
    run(nsh, "check");
    run(nsh, "build", "App.tsx", "--release", "--out", temp);
    writeFileSync(join(out, "notices.txt"), notices + "\n");
    // Keep source maps, debug metadata and JS sources out of the app.
    for (const file of ["app.json", "capabilities.json", "bundle.nshc"]) {
      const built = join(temp, file);
      if (!statSync(built).size) throw new Error("Empty NSH artifact " + file);
      copyFileSync(built, join(out, file));
    }
  } finally {
    process.chdir(prior);
    rmSync(temp, { force: true, recursive: true });
  }
}

const [action, destination] = process.argv.slice(2);
if (action === "check") {
  const out = mkdtempSync(join(tmpdir(), "tacit-mobile-check-"));
  try {
    compile(out);
  } finally {
    rmSync(out, { force: true, recursive: true });
  }
} else {
  if (!destination || (action !== "android" && action !== "ios" && action !== "build"))
    throw new Error("Usage: bun scripts/mobile-ui.ts check | android|ios|build output-directory");
  const out = resolve(destination);
  mkdirSync(out, { recursive: true });
  if (action === "build") compile(out);
  else if (action === "android") prepareAndroid(out);
  else {
    const target = process.argv[4];
    if (target && target !== "iphoneos" && target !== "iphonesimulator") throw new Error("Invalid iPhone SDK");
    if (!target || target === "iphonesimulator") prepareIOS(out, "iphonesimulator");
    if (!target || target === "iphoneos") prepareIOS(out, "iphoneos");
  }
}
