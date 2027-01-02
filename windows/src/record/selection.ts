import { virtualSelection } from "../../../packages/tacit-ui/reading/selection";
import { selectionPoints } from "../segment-delete/model";
import type { Lang } from "../i18n";
import { originalDisplay, type TranscriptRow } from "./transcript";

export function transcriptSelection(rows: TranscriptRow[], index: ReadonlyMap<string, number>, lang: Lang) {
  return virtualSelection(rows, index, (row) => originalDisplay(row, lang), selectionPoints);
}
