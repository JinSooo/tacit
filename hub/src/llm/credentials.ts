import { createHash, randomBytes } from "node:crypto";
import { KEY_PROVIDERS, isLoopback, type KeyProvider, type ModelConfig, type Tier } from "../../../packages/model-settings/index.ts";
import { ModelError } from "./error-category.ts";
import type { Keychain } from "./keychain.ts";

export type KeySlot = KeyProvider | `model-${string}`;
export type CredentialRef = { provider: KeyProvider; base_url: string; slot: KeySlot };
export type Tiers = Record<Tier, ModelConfig> & { vision?: ModelConfig };
export type ModelFile = { tiers: Tiers; bindings?: CredentialRef[] };

export function modelBase(c: Pick<ModelConfig, "provider" | "base_url">) {
  const anthropic = c.provider === "anthropic";
  const address = c.base_url ?? (anthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1");
  const url = new URL(address);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(address)) throw new Error("Invalid model address");
  return url.href.replace(/\/+$/, "").replace(anthropic ? /\/messages$/ : /\/chat\/completions$/, "");
}

export function destination(c: Pick<ModelConfig, "provider" | "base_url">) {
  if (!KEY_PROVIDERS.some(p => p === c.provider) || isLoopback(c.base_url)) return null;
  return { provider: c.provider as KeyProvider, base_url: modelBase(c) };
}

export function matches(ref: Pick<CredentialRef, "provider" | "base_url">, config: Pick<ModelConfig, "provider" | "base_url">) {
  const to = destination(config);
  return !!to && ref.provider === to.provider && ref.base_url === to.base_url;
}

export function validateBindings(raw: unknown): CredentialRef[] {
  if (!Array.isArray(raw)) throw new Error("Invalid bindings");
  const refs: CredentialRef[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object" || Object.keys(r).some(k => !["slot","provider","base_url"].includes(k))
      || typeof r.base_url !== "string" || r.base_url.length > 8192
      || !matches(r, { provider: r.provider, base_url: r.base_url + (r.provider === "anthropic" ? "/messages" : "/chat/completions") })
      || typeof r.slot !== "string" || (r.slot !== r.provider && !/^model-[a-f0-9]{32}$/.test(r.slot))
      || refs.some(ref => ref.slot === r.slot || (ref.provider === r.provider && ref.base_url === r.base_url))) throw new Error("Invalid binding");
    refs.push(r);
  }
  return refs;
}

// Old files have no routing metadata. Never guess between two destinations, or use an unsaved draft.
export function bindingsFor(file: ModelFile): CredentialRef[] {
  if (file.bindings) return file.bindings;
  const refs: CredentialRef[] = [];
  for (const provider of KEY_PROVIDERS) {
    const addresses = new Set(Object.values(file.tiers).filter(c => c.provider === provider && !isLoopback(c.base_url)).map(modelBase));
    if (addresses.size === 1) refs.push({ provider, base_url: [...addresses][0]!, slot: provider });
  }
  return refs;
}

export function slotFor(file: ModelFile | null, config: Pick<ModelConfig, "provider" | "base_url">): KeySlot {
  const ref = file && bindingsFor(file).find(r => matches(r, config));
  if (ref) return ref.slot;
  throw new ModelError("key_unbound");
}

export function revision(file: ModelFile | null) {
  return createHash("sha256").update(JSON.stringify(file)).digest("hex");
}

// The rename has succeeded. A directory sync failure means either generation might survive a
// sudden power loss. Both sets of credentials must remain readable in that case.
export class ModelDirectorySyncError extends Error {}

export type KeyUpdate = { config: ModelConfig; key: string };

// Stage each secret under a fresh Keychain account. The atomic rename of models.json publishes all
// references at once. Readers never see a new credential with the previous address or vice versa.
export async function commitModels(chain: Keychain, previous: ModelFile | null, tiers: Tiers,
  updates: KeyUpdate[], publish: (file: ModelFile) => Promise<void>) {
  const old = previous && bindingsFor(previous);
  const refs: CredentialRef[] = [];
  const staged: KeySlot[] = [], retired: KeySlot[] = [];
  const legacy = new Map<KeyProvider, boolean>();
  if (!updates.length && !Object.values(tiers).some(c => destination(c)) && (!old?.length || previous?.bindings)) {
    // Pure CLI changes need no Keychain access. Only an inferred legacy address needs checking:
    // persisting it with no key would disable the old API for users switching back to that service.
    await publish({ tiers, ...(previous?.bindings ? { bindings: previous.bindings } : {}) });
    return;
  }
  for (const provider of KEY_PROVIDERS) {
    // A locked store cannot prove absence. Preserve its original binding, or leave it unassigned.
    legacy.set(provider, await chain.has(provider).catch(() => true));
  }
  for (const r of old ?? []) {
    if (r.slot === r.provider && !legacy.get(r.provider)) continue;
    refs.push(r);
  }
  try {
    for (const { config, key } of updates) {
      const at = refs.findIndex(r => matches(r, config));
      const slot: KeySlot = `model-${randomBytes(16).toString('hex')}`;
      const item = { ...destination(config)!, slot };
      staged.push(slot);
      await chain.set(slot, key);
      if (at >= 0) {
        retired.push(refs[at]!.slot);
        refs[at] = item;
      } else refs.push(item);
    }
    // An explicit empty list keeps an ambiguous or unassigned old key unbound after switching.
    const pin = refs.length > 0 || [...legacy.values()].some(Boolean) || previous?.bindings !== undefined;
    await publish({ tiers, ...(pin ? { bindings: refs } : {}) });
  } catch (error) {
    if (error instanceof ModelDirectorySyncError) throw error;
    await Promise.all(staged.map(slot => chain.remove(slot).catch(() => false)));
    throw error;
  }
  for (const slot of retired) await chain.remove(slot).catch(() => false);
}
