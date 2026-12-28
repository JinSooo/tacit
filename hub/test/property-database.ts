import { onTestFinished } from "bun:test";
import type { HubDB } from "../src/db.ts";
import { setup } from "./helpers.ts";

// One encrypted database per property. Synchronous examples (including shrinks)
// see the same empty schema. Use setup() for commit, reopen and durability tests.
export function propertyDatabase() {
  const ctx = setup();
  onTestFinished(ctx.cleanup);
  return function sample<T>(run: (hub: HubDB) => T extends PromiseLike<unknown> ? never : T): T {
    ctx.db.db.exec("BEGIN IMMEDIATE");
    try {
      // The incremental chat index lives outside SQLite. Rollback can reuse
      // the same rowids and last message for a different sequence of chats.
      ctx.db.db.exec("UPDATE chat_alias_state SET reset=hex(randomblob(16)) WHERE k=1");
      return run(ctx.db);
    } finally {
      ctx.db.db.exec("ROLLBACK");
    }
  };
}
