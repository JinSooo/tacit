import { lang, settings, status } from "../session";
import { Button, Setting } from "../ui/Controls";
import { settingsWords } from "../words";
import { modelWords } from "./ModelWords";
import { managementNotice } from "./remoteWords";

export function ManagementNotice(p: { agents?: boolean; button?: boolean }) {
  const w = modelWords(lang());
  return (
    <Setting
      title={
        managementNotice(status()?.remote, lang(), p.agents ? w.agentDirect : w.modelDirect) ??
        settingsWords(lang()).unavailable
      }
    >
      {p.button !== false ? (
        <Button id="management-backend" label={w.backend} onPress={() => settings("advanced", { page: "backend" })} />
      ) : null}
    </Setting>
  );
}
