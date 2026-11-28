import type { Provider } from "./settingsTypes";

/**
 * Same rules as `validateTier` in hub/src/llm/config.ts, so Save is only offered for a name the background accepts.
 * Command-line tools get the name as an argument, so it is restricted; API services take any printable text.
 */
export function modelNameValid(provider: Provider, model: string): boolean {
  if (!model.trim() || model.length > 200) return false;
  if (provider === "claude-cli" || provider === "codex-cli") return !model.startsWith("-") && !/[^a-zA-Z0-9._:/@+-]/.test(model);
  return !/[\x00-\x1f\x7f]/.test(model);
}

/** The native bridge rejects with a short code; anything else is the generic failure. */
export function modelTestFailureCode(error: unknown): string {
  if (error === "model_test_invalid") return "test_invalid";
  if (error === "model_test_busy") return "test_busy";
  return "unknown";
}
