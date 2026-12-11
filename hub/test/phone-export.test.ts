import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { readUserExport } from "../src/export/read.ts";
import { setup } from "./helpers.ts";

test("the hub restores the same v1 archive entries written by Android", async () => {
  const fixture = fileURLToPath(new URL("../../schema/fixtures/phone-export/", import.meta.url));
  const ctx = setup();
  try {
    expect(await readUserExport(fixture, ctx.dir, ctx.config.dbKey))
      .toEqual({ imported: 2, skipped: 0, rejected: 0 });
    expect(ctx.db.effective("01KA0000000000000000000001")).toMatchObject({
      id: "01KA0000000000000000000002",
      body: "We will plant two paper trees.",
      device: "android-fixture",
    });
  } finally { ctx.cleanup(); }
});
