import { api } from "../api";
import type { DiagnosticButton } from "./share";

export function noteDiagnosticButton(button: DiagnosticButton) {
  void api.noteDiagnosticButton(button).catch(() => {});
}
