// 连接测试通过的记录：设置页和准备清单据此判断“已保存的模型连得通”。
// 测试本身不写 llm_usage、也不改 last_ok_at（那是整理自己的成功），所以单独记一份，按配置指纹对应。
import type { HubDB } from "./db.ts";
import type { ModelConfig, Tier } from "../../packages/model-settings/index.ts";

const PREFIX = "model_test_ok:";

/** API key 不在配置里，所以换 key 时要另外清掉。 */
const fingerprint = (config: ModelConfig) => JSON.stringify([config.provider, config.model, config.base_url ?? null, config.reasoning_effort ?? null]);

export function recordModelTestOk(hub: HubDB, tier: Tier, config: ModelConfig, now = new Date()) {
  hub.db.prepare("INSERT INTO distill_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .run(PREFIX + tier, JSON.stringify({ fingerprint: fingerprint(config), at: now.toISOString() }));
}

export function clearModelTests(hub: HubDB) {
  hub.db.prepare("DELETE FROM distill_state WHERE k LIKE ?").run(PREFIX + "%");
}

/** 每一档：已保存的配置通过过连接测试的时间，没测过或配置、key 改过则为 null。 */
export function modelTestedAt(hub: HubDB, tiers: Record<Tier, ModelConfig> | null, tierNames: readonly Tier[]): Record<Tier, string | null> {
  const result = {} as Record<Tier, string | null>;
  for (const tier of tierNames) {
    const row = hub.db.prepare("SELECT v FROM distill_state WHERE k=?").get(PREFIX + tier) as { v: string } | undefined;
    let at: string | null = null;
    try {
      const saved = row ? JSON.parse(row.v) as { fingerprint?: string; at?: string } : null;
      if (saved && tiers && saved.fingerprint === fingerprint(tiers[tier])) at = saved.at ?? null;
    } catch { /* 坏掉的记录当没测过 */ }
    result[tier] = at;
  }
  return result;
}
