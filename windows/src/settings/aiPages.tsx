import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { AgentInstructions, AgentTool } from "./AgentTools";
import { ModelPage } from "./Models";
import { modelWords } from "./ModelWords";
import { Schedule } from "./Schedule";
import { settingsWords } from "../words";
import { Ai } from "./Ai";
import { Backend } from "./Backend";
import { Devices } from "./Devices";
import type { AiPage, PageDefinition } from "./pages";

/** AI and Devices, with the pages below them. */
export const aiPanels = { ai: Ai, devices: Devices };

export const aiPages: Record<AiPage, PageDefinition> = {
  models: { title: ({ lang }) => modelWords(lang).models, Page: ModelPage },
  changeModel: { title: ({ lang }) => modelWords(lang).models, Page: () => <ModelPage change /> },
  modelTask: { title: ({ lang }) => modelWords(lang).models, Page: ModelPage },
  schedule: { title: ({ lang }) => modelWords(lang).schedule, Page: Schedule },
  agentTool: { title: ({ lang }, id) => AGENT_TOOLS.find(tool => tool.id === id)?.label ?? settingsWords(lang).l("AI 工具", "AI tool"), Page: AgentTool },
  agentInstructions: { title: ({ lang }) => modelWords(lang).toolInstructions, Page: AgentInstructions },
  backend: { title: ({ lang }) => settingsWords(lang).background, Page: Backend },
};
