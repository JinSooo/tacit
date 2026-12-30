import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLatest, writeRelease } from "./latest-json.ts";
import { publishReleaseMirror, releaseMirrorRepo } from "./release-mirror.ts";

test("an older publisher preserves unknown fields and never pairs different installer and updater versions", () => {
  const root = mkdtempSync(join(tmpdir(), "tacit-feed-"));
  try {
    const src = join(root, "site/src");
    mkdirSync(src, { recursive: true });
    const android = { version: "2.0.0", url: "https://example.org/phone", extensions: { formats: ["apk"] } };
    const mac = { version: "1.0.0", url: "https://example.org/mac" };
    const latest = join(src, "latest.json");
    const original = JSON.stringify({ android });
    writeFileSync(latest, original);
    expect(() => writeRelease(root, "mac", mac, { version: "0.9.9" })).toThrow("清单");
    expect(() => writeRelease(root, "windows", mac)).toThrow("清单");
    expect(() => writeRelease(root, "android", android, android)).toThrow("清单");
    expect(readFileSync(latest, "utf8")).toBe(original);
    writeRelease(root, "mac", mac, mac);
    expect(JSON.parse(readFileSync(latest, "utf8"))).toEqual({ mac, android });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the update feed round-trips every platform, APK checksum and mirror on one line per platform", () => {
  const mac = { version: "1.2.3", url: "https://example.com/mac", mirrors: ["https://mirror.example.com/mac", "https://other.example.com/mac"] };
  const android = { version: "1.2.4", url: "https://example.com/android", apk: "https://example.com/test.apk", sha256: "a".repeat(64) };
  const windows = { version: "0.1.1", url: "https://example.com/windows" };
  const output = formatLatest({ android, windows, mac });
  const parsed = JSON.parse(output);
  expect(parsed).toEqual({ mac, android, windows });
  expect(formatLatest(parsed)).toBe(output);
  expect(output.split("\n").filter(Boolean)).toHaveLength(5);
  expect(output.split("\n")[1]).toContain('"mirrors": ["https://mirror.example.com/mac","https://other.example.com/mac"]');
  expect(JSON.parse(formatLatest({ mac: { ...mac, mirrors: [] } })).mac.mirrors).toBeUndefined();
});

test("rejects a pending mirror before reading the artifact or invoking Git, with a GitHub-only override", async () => {
  const repo = "PENDING/tacit-releases";
  expect(() => releaseMirrorRepo([], repo)).toThrow("魔搭仓库尚未配置");
  expect(releaseMirrorRepo(["--skip-mirror"], repo)).toBeUndefined();
  let commands = 0;
  await expect(publishReleaseMirror("mac", "0.1.0", "/does-not-exist", repo, {
    execute: async () => { commands++; return { code: 0, stdout: "" }; },
  })).rejects.toThrow("魔搭仓库尚未配置");
  expect(commands).toBe(0);
});

// This subprocess test exercises the macOS Keychain lookup and a POSIX credential helper.
test.skipIf(process.platform === "win32")("passes the token through Git's environment and suppresses raw credential diagnostics", async () => {
  const temp = mkdtempSync(join(tmpdir(), "tacit-mirror-test-"));
  const token = "fake-tacit-secret:_+=/0123";
  try {
    const programs = {
      security: `#!/bin/sh\nprintf '%s\\n' '${token}'\n`,
      git: `#!/bin/sh
case "$*" in *'${token}'*) exit 90;; esac
[ "$TACIT_MODELSCOPE_GIT_TOKEN" = '${token}' ] || exit 91
helper="\${4#credential.helper=!}"
credentials=$(printf 'protocol=https\\nhost=www.modelscope.cn\\n\\n' | /bin/sh -c "$helper get")
[ "$credentials" = "$(printf 'username=oauth2\\npassword=%s' "$TACIT_MODELSCOPE_GIT_TOKEN")" ] || exit 92
wrong_host=$(printf 'protocol=https\\nhost=example.com\\n\\n' | /bin/sh -c "$helper get")
[ -z "$wrong_host" ] || exit 93
printf '%s\\n' "$TACIT_MODELSCOPE_GIT_TOKEN"
printf '%s\\n' "$TACIT_MODELSCOPE_GIT_TOKEN" >&2
exit 42
`,
    };
    for (const [name, script] of Object.entries(programs)) {
      const path = join(temp, name);
      writeFileSync(path, script);
      chmodSync(path, 0o700);
    }
    const artifact = join(temp, "Tacit-0.1.0.dmg");
    writeFileSync(artifact, "example");
    const runner = join(temp, "release.ts");
    writeFileSync(runner, `
      import { publishReleaseMirror } from ${JSON.stringify(join(import.meta.dir, "release-mirror.ts"))};
      await publishReleaseMirror("mac", "0.1.0", ${JSON.stringify(artifact)}, "example/releases");
    `);
    const result = Bun.spawnSync([process.execPath, runner], { env: { ...process.env, PATH: temp } });
    const output = result.stdout.toString() + result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(output).toContain("魔搭 Git 操作失败（退出码 42）：克隆仓库");
    expect(output).not.toContain(token);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("retries only public reads while the mirror catches up after a single push", async () => {
  const temp = mkdtempSync(join(tmpdir(), "tacit-mirror-test-"));
  try {
    const file = join(temp, "Tacit-1.2.0.apk");
    const url = "https://www.modelscope.cn/models/example/releases/resolve/master/android/Tacit-1.2.0.apk";
    writeFileSync(file, "verified bytes");
    const operations: string[] = [];
    const reads: string[] = [];
    const waits: number[] = [];
    const publish = (response: () => Response, changed = true) => {
      operations.length = reads.length = waits.length = 0;
      return publishReleaseMirror("android", "1.2.0", file, "example/releases", {
        execute: async cmd => {
          if (cmd[0] === "security") return { code: 0, stdout: "example" };
          operations.push(cmd[9]!);
          return { code: 0, stdout: cmd[9] === "diff" && changed ? "android/Tacit-1.2.0.apk" : "" };
        },
        download: async address => { reads.push(address); return response(); },
        wait: async delay => { waits.push(delay); },
      });
    };

    expect(await publish(() => {
      if (reads.length === 1) return new Response(null, { status: 404 });
      if (reads.length === 2) throw new Error("network interrupted");
      if (reads.length === 3) return new Response(null, { status: 503 });
      return new Response("verified bytes");
    })).toBe(url);
    expect(reads).toEqual([url, url, url, url]);
    expect(waits).toHaveLength(3);
    expect(operations.filter(op => ["commit", "push"].includes(op))).toEqual(["commit", "push"]);

    // If a prior invocation has already pushed, verify without publishing again.
    expect(await publish(() => reads.length === 1
      ? new Response(new ReadableStream({ start(controller) { controller.error(new Error("stream closed")); } }))
      : new Response("verified bytes"), false)).toBe(url);
    expect(reads).toEqual([url, url]);
    expect(operations).not.toContain("push");

    await expect(publish(() => new Response(null, { status: 429 }))).rejects.toThrow("429");
    expect(reads).toHaveLength(4);
    expect(waits).toHaveLength(3);
    expect(operations.filter(op => op === "push")).toHaveLength(1);
    for (const status of [200, 206, 403]) {
      await expect(publish(() => new Response(status === 200 ? "wrong" : "verified bytes", { status })))
        .rejects.toThrow(status === 200 ? "SHA-256" : String(status));
      expect(reads).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test.each([["android", ".apk"], ["windows", "-setup.exe"]] as const)("publishes and verifies the %s installer and keeps three versions", async (platform, suffix) => {
  const temp = mkdtempSync(join(tmpdir(), "tacit-mirror-test-"));
  try {
    const packagePath = (version: string) => `${platform}/Tacit-${version}${suffix}`;
    const artifact = join(temp, `Tacit-0.10.0${suffix}`);
    const contents = "example installer";
    writeFileSync(artifact, contents);
    const operations: string[] = [];
    const execute: NonNullable<NonNullable<Parameters<typeof publishReleaseMirror>[4]>["execute"]> = async (cmd, cwd) => {
      if (cmd[0] === "security") return { code: 0, stdout: "fake-token" };
      const operation = cmd.slice(9);
      operations.push(operation.join(" "));
      let stdout = "";
      if (operation[0] === "ls-files") {
        stdout = [...["0.9.0", "0.8.0", "0.7.0", "0.6.0"].map(packagePath),
          `${platform}/Tacit-0.6.0-e2e${suffix}`, "mac/Tacit-0.6.0.dmg"].join("\0") + "\0";
      } else if (operation[0] === "add") {
        expect(readFileSync(join(cwd!, packagePath("0.10.0")), "utf8")).toBe(contents);
      } else if (operation[0] === "diff") {
        stdout = packagePath("0.10.0");
      }
      return { code: 0, stdout };
    };
    const mirrorURL = `https://www.modelscope.cn/models/example/releases/resolve/master/${packagePath("0.10.0")}`;
    const verified = await publishReleaseMirror(platform, "0.10.0", artifact, "example/releases", {
      execute,
      download: async url => {
        expect(url).toBe(mirrorURL);
        expect(operations.at(-1)).toBe("push origin HEAD:master");
        return new Response(contents);
      },
    });
    expect(verified).toBe(mirrorURL);
    expect(operations).toContain(`lfs track ${platform}/*${suffix}`);
    expect(operations.slice(-4)).toEqual([
      `rm -- ${packagePath("0.7.0")} ${packagePath("0.6.0")}`, "diff --cached --name-only",
      `commit -m Release Tacit ${platform} 0.10.0`, "push origin HEAD:master",
    ]);
    await expect(publishReleaseMirror(platform, "0.10.0", artifact, "example/releases", {
      execute, download: async () => new Response("different bytes"),
    })).rejects.toThrow("SHA-256");

    // A local rebuild during the GitHub check must never reach a public mirror.
    operations.length = 0;
    const verifiedSha = new Bun.CryptoHasher("sha256").update(contents).digest("hex");
    writeFileSync(artifact, "another build");
    await expect(publishReleaseMirror(platform, "0.10.0", artifact, "example/releases", {
      execute, verifiedSha, download: async () => new Response("another build"),
    })).rejects.toThrow("安装包在核对后发生变化");
    expect(operations.some(command => /^(add|commit|push|rm) /.test(command))).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
