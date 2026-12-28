import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishAndroidUpdate } from "./publish-android-update.ts";
import { publishMacUpdate } from "./publish-mac-update.ts";
import type { ReleaseServices } from "./release-mirror.ts";

test.each(["mac", "android"] as const)("%s verifies both GitHub attachments before changing the mirror or feed", async platform => {
  const root = mkdtempSync(join(tmpdir(), "tacit-update-"));
  try {
    const publish = platform === "mac" ? publishMacUpdate : publishAndroidUpdate;
    const version = "1.2.3";
    const name = `Tacit-${version}.${platform === "mac" ? "dmg" : "apk"}`;
    const url = `https://github.com/JinSooo/tacit/releases/download/${platform}-v${version}/${name}`;
    const bytes = Buffer.from([0, 1, 254, 255]);
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const checksum = `${digest}  ${name}\n`;
    const path = join(root, "dist", name);
    const latest = join(root, "site/src/latest.json");
    const appcast = join(root, "site/src/appcast.json");
    const original = JSON.stringify({ windows: { version: "1.0.0", url: "https://example.org/windows" } });
    for (const dir of ["site/src", "dist", "android/app", "collector"]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(root, "android/app/build.gradle.kts"), `versionName = "${version}"`);
    writeFileSync(path, bytes);
    writeFileSync(path + ".sha256", checksum);
    writeFileSync(join(root, "collector/build.sh"), "<key>SUPublicEDKey</key><string>zXB3s6wY7QJreiUFzDLJTE3tUSHlD6RMTnLRxJI9NTM=</string>");
    const signature = "l9F7MGaqqDC/0/XOk47ZTx7z3QCs8Vt9ph7ei4SoK2QqMnyMlWHa0lo8p/5j0J8E1OXGZi5vmiVAPqecLb7bAg==";
    const signInfo = `sparkle:edSignature="${signature}" length="${bytes.length}"`;
    writeFileSync(path + ".sparkle", signInfo);
    writeFileSync(latest, original);
    writeFileSync(appcast, "prior");
    let uploads = 0;
    const publishMirror: NonNullable<ReleaseServices["publishMirror"]> = async (target, v, file, _repo, options) => {
      expect([target, v, file, options?.verifiedSha]).toEqual([platform, version, path, digest]);
      uploads++;
      return "https://example.org/" + name;
    };
    const checkAsset: NonNullable<ReleaseServices["checkAsset"]> = async (target, init) => {
      expect(init.method).toBe("GET");
      if (target === url + ".sha256") return new Response(checksum);
      expect(target).toBe(url);
      return new Response(bytes);
    };
    // Renaming the previous release leaves its original name inside the checksum file.
    const old = checksum.replace(version, "1.2.2");
    writeFileSync(path + ".sha256", old);
    await expect(publish(["--skip-mirror"], root, {
      checkAsset: async target => new Response(target === url ? bytes : old), publishMirror,
    })).rejects.toThrow(".sha256");
    writeFileSync(path + ".sha256", checksum);
    if (platform === "mac") {
      writeFileSync(path + ".sparkle", signInfo.replace(signature, Buffer.alloc(64).toString("base64")));
      await expect(publish([], root, { checkAsset, publishMirror })).rejects.toThrow("更新签名");
      writeFileSync(path + ".sparkle", signInfo);
    }
    for (const response of [
      new Response(Buffer.from([0, 1, 254, 0])), new Response(null), new Response(bytes, { status: 206 }),
    ]) {
      await expect(publish([], root, { checkAsset: async () => response, publishMirror })).rejects.toThrow(name);
    }
    await expect(publish(["--skip-mirror"], root, {
      checkAsset: (target, init) => target === url ? checkAsset(target, init) : Promise.resolve(new Response("wrong checksum")),
      publishMirror,
    })).rejects.toThrow(".sha256");
    writeFileSync(path, Buffer.from([0, 1, 0, 255]));
    await expect(publish([], root, { checkAsset, publishMirror })).rejects.toThrow(".sha256");
    expect(uploads).toBe(0);
    expect(readFileSync(latest, "utf8")).toBe(original);
    expect(readFileSync(appcast, "utf8")).toBe("prior");

    writeFileSync(path, bytes);
    await publish([], root, { checkAsset, publishMirror });
    const entries = JSON.parse(readFileSync(latest, "utf8"));
    expect(uploads).toBe(1);
    expect(entries.windows).toEqual(JSON.parse(original).windows);
    expect(entries[platform].mirrors).toEqual(["https://example.org/" + name]);
    if (platform === "mac") expect(JSON.parse(readFileSync(appcast, "utf8")).version).toBe(version);
    else expect([entries.android.apk, entries.android.sha256]).toEqual([url, digest]);

    // A slower publisher finishing last must not roll back a feed that already advanced.
    const newer = JSON.stringify({ ...entries, [platform]: { version: "1.10.0", url: "https://example.org/v1.10.0" } });
    await expect(publish([], root, {
      checkAsset,
      publishMirror: async (...args) => {
        writeFileSync(latest, newer);
        writeFileSync(appcast, "newer");
        return publishMirror(...args);
      },
    })).rejects.toThrow("1.10.0");
    expect(readFileSync(latest, "utf8")).toBe(newer);
    expect(readFileSync(appcast, "utf8")).toBe("newer");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
