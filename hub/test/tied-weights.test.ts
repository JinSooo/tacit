import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fixture from "../../schema/fixtures/tied-weights.json";
import { compactTiedWeights } from "../src/tied-weights.ts";

test("desktop and Android keep the identical pinned decoder weights and adjusted offsets", async () => {
  const dir = mkdtempSync(join(tmpdir(),"tacit-weights-"));
  try {
    const file = join(dir,"model.safetensors");
    writeFileSync(file, Buffer.from(fixture.source,"base64"));
    expect(await compactTiedWeights(file,fixture,fixture.compact)).toBe(true);
    const bytes = readFileSync(file);
    expect(bytes.length).toBe(fixture.compact.bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(fixture.compact.sha256);
    expect(await compactTiedWeights(file,fixture,fixture.compact)).toBe(false);
    expect(readdirSync(dir)).toEqual(["model.safetensors"]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("unverified input, incomplete output and file links cannot replace the model", async () => {
  const dir = mkdtempSync(join(tmpdir(),"tacit-weights-"));
  try {
    const file = join(dir,"model.safetensors");
    const bytes = Buffer.from(fixture.source,"base64");
    writeFileSync(file,bytes);
    expect(await compactTiedWeights(file,fixture,{...fixture.compact,sha256:"wrong"})).toBe(false);
    expect(await compactTiedWeights(file,{...fixture,sha256:"wrong"},fixture.compact)).toBe(false);
    expect(readFileSync(file)).toEqual(bytes);
    expect(readdirSync(dir)).toEqual(["model.safetensors"]);
    if (process.platform !== "win32") {
      const link = join(dir,"linked");
      symlinkSync(file,link);
      expect(await compactTiedWeights(link,fixture,fixture.compact)).toBe(false);
    }
    // Corruption even in the discarded region must fail the full source check.
    bytes[8 + 384 + 4] ^= 1;
    writeFileSync(file,bytes);
    expect(await compactTiedWeights(file,fixture,fixture.compact)).toBe(false);
    expect(readFileSync(file)).toEqual(bytes);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
