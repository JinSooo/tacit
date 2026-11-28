import { expect, test } from "bun:test";
import { validateTier } from "../../hub/src/llm/config.ts";
import { modelNameValid } from "./modelName";

const providers = ["claude-cli", "codex-cli", "anthropic", "openai-compatible"];
const names = [
  "haiku", "claude-sonnet-4-5", "-model", "--flag", "my model", "gpt 4", " ", "", "a".repeat(200), "a".repeat(201),
  "org/model:latest@v1+x", "模型", "tab\tname", "line\nbreak", "model\u007f", "naïve", "-", "a-",
];

test("the model name check gives the same verdict as the background for every provider", () => {
  for (const provider of providers) {
    for (const model of names) {
      let accepted = true;
      try { validateTier({ provider, model }, "t", { mode: "mac" }); } catch { accepted = false; }
      expect([provider, JSON.stringify(model), modelNameValid(provider, model)]).toEqual([provider, JSON.stringify(model), accepted]);
    }
  }
});

test("API providers accept spaces, command-line tools do not, and a leading hyphen is only refused for tools", () => {
  expect(modelNameValid("openai-compatible", "my model")).toBe(true);
  expect(modelNameValid("claude-cli", "my model")).toBe(false);
  expect(modelNameValid("codex-cli", "-model")).toBe(false);
  expect(modelNameValid("anthropic", "-model")).toBe(true);
});

test("a rejected connection test maps the bridge's code, not a generic failure", async () => {
  const { modelTestFailureCode } = await import("./modelName");
  expect(modelTestFailureCode("model_test_invalid")).toBe("test_invalid");
  expect(modelTestFailureCode("model_test_busy")).toBe("test_busy");
  expect(modelTestFailureCode("model_test_failed")).toBe("unknown");
  expect(modelTestFailureCode(new Error("x"))).toBe("unknown");
});
