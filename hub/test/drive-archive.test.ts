import { expect, test } from "bun:test";
import {
  chmodSync, closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArchive, writeArchive } from "../src/backup-archive.ts";

const sample = Buffer.from("Fictional chapter on the seashore");
function exercise(beforePublish: (path: string) => void, inspect: (parent: string, save: () => string) => void) {
  const parent = mkdtempSync(join(tmpdir(), "drive-archive-test-"));
  const save = () => writeArchive(parent, append => {
    append(sample);
    return { index: { version: 1 }, beforePublish() {
      beforePublish(join(parent, readdirSync(parent).find(name => name.endsWith(".part"))!));
    } };
  }).path;
  try { inspect(parent, save); }
  finally { rmSync(parent, { recursive: true, force: true }); }
}

// File providers can tag a closed file after readback and before the
// database writer is acquired. Changing mode twice gives us the same ctime
// transition without installing a sync client or depending on its timing.
function tag(file: string) {
  const before = lstatSync(file);
  chmodSync(file, 0o400);
  chmodSync(file, 0o600);
  const after = lstatSync(file);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.ino).toBe(before.ino);
  if (process.platform === "darwin") expect(after.ctimeMs).not.toBe(before.ctimeMs);
}

test("drive archive tolerates a provider tagging the verified temporary file", () => {
  let tagged = false;
  exercise(path => {
    if (!tagged) tag(path);
    tagged = true;
  }, (folder, save) => {
    const file = openArchive(save());
    try {
      expect(file.index).toEqual({ version: 1 });
      expect(file.read(0, sample.length)).toEqual(sample);
      file.check();
      expect(readdirSync(folder)).toHaveLength(1);
    } finally { file.close(); }
  });
});

test("same-volume packing exposes only the final file, and no file when a withdrawal wins", () => {
  const parent = mkdtempSync(join(tmpdir(), "drive-stage-"));
  const work = join(parent, "work"), drive = join(parent, "drive");
  try {
    mkdirSync(work);
    mkdirSync(drive);
    const save = (cancel: boolean) => writeArchive(drive, append => {
      append(sample);
      expect(readdirSync(drive)).toEqual([]);
      return { index: { version: 1 }, beforePublish() {
        expect(readdirSync(drive)).toEqual([]);
        expect(readdirSync(work)).toHaveLength(1);
        if (cancel) throw Error("withdrawn");
      } };
    }, publish => publish(), work);
    expect(() => save(true)).toThrow("withdrawn");
    expect(readdirSync(work)).toEqual([]);
    expect(readdirSync(drive)).toEqual([]);
    const result = save(false);
    expect(readdirSync(work)).toEqual([]);
    expect(readdirSync(drive).map(name => join(drive, name))).toEqual([result.path]);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a withdrawal during archive readback still vetoes publication", () => {
  const parent = mkdtempSync(join(tmpdir(), "drive-veto-"));
  try {
    let checks = 0;
    const save = () => writeArchive(parent, append => {
      append(sample);
      return { index: { version: 1 }, beforePublish() {} };
    }, publish => {
      if (++checks === 2) throw Error("withdrawn");
      tag(join(parent, readdirSync(parent)[0]!));
      publish();
    });
    expect(save).toThrow("withdrawn");
    expect(checks).toBe(2);
    expect(readdirSync(parent)).toEqual([]);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("drive archive never publishes a modified, linked or substituted temporary file", () => {
  for (const action of ["rewrite", "link", "replace"]) {
    exercise(path => {
      const copy = readFileSync(path);
      if (action === "link") return linkSync(path, path + ".other");
      if (action === "replace") renameSync(path, path + ".moved");
      else copy[1] = copy[1]! ^ 1;
      writeFileSync(path, copy, { mode: 0o600 });
    }, (folder, save) => {
      expect(save).toThrow("backup_file_changed");
      expect(readdirSync(folder).some(n => n.endsWith(".tacit-backup"))).toBe(false);
      if (action === "replace") expect(readdirSync(folder).some(n => n.endsWith(".part"))).toBe(true);
    });
  }
});

// Model on-demand reads without a drive account. Materializing a range of
// zeros in a POSIX sparse file changes its allocation and ctime, but no bytes.
test.skipIf(process.platform === "win32")("a sparse archive rechecks previously read ranges when more of it downloads", () => {
  exercise(() => {}, (folder, save) => {
    const trailer = readFileSync(save()).subarray(sample.length);
    const path = join(folder, "sparse.tacit-backup");
    const fd = openSync(path, "wx+", 0o600);
    const stamp = new Date(Math.ceil(Date.now() / 1000) * 1000);
    const write = (at: number, bytes: Buffer) => {
      writeSync(fd, bytes, 0, bytes.length, at);
      utimesSync(path, stamp, stamp);
    };
    try {
      const gap = 1024 * 1024, block = Buffer.alloc(32 * 1024);
      write(4 * gap, trailer);
      const archive = openArchive(path);
      try {
        const before = lstatSync(path);
        expect(archive.read(gap, block.length)).toEqual(block);
        write(gap, block);
        expect(lstatSync(path).blocks).toBeGreaterThan(before.blocks);
        archive.check();
        expect(archive.read(2 * gap, block.length)).toEqual(block);
        write(2 * gap, block);
        archive.check();
        // A size- and mtime-preserving edit to an earlier range cannot
        // masquerade as hydration of a different range.
        write(gap, Buffer.from([1]));
        write(3 * gap, block);
        expect(() => archive.check()).toThrow("backup_file_changed");
      } finally { archive.close(); }
    } finally { closeSync(fd); }
  });
});
