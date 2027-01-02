import { expect, test } from "bun:test";
import contract from "../../../schema/fixtures/media-import.json";
import { selectedSpeech,speechFocus,supported,timeCode } from "./files";
import { passageRange } from "../search/focus";

test("linked speech pins the actual line or the exact current audio cue", () => {
  const {conversation, imported} = contract.linked_passages;
  const talk = speechFocus(conversation)!;
  expect(talk.version).toBe(conversation.version_id);
  const earlier = conversation.phrase + "\n中间一句\n";
  expect(passageRange(talk, earlier + conversation.phrase)).toEqual({start:earlier.length, end:earlier.length + conversation.phrase.length});
  const focus = speechFocus(imported)!;
  const cue = {...contract.info.items[0]!.cues[0]!, kind:"speech" as const};
  const item = {id:imported.record_id, cues:[{...cue,at_ms:0}, cue]};
  expect(selectedSpeech(item,focus)).toBe(cue);
  expect(passageRange(focus,cue.text)).toBeUndefined();
  expect(selectedSpeech({...item, id:conversation.record_id},focus)).toBeUndefined();
  expect(selectedSpeech({...item, cues:[{...cue, text:"另一句话"}]},focus)).toBeUndefined();
});

test("media previews share the supported formats and show exact cue times", () => {
  expect(supported).toEqual(contract.extensions);
  expect(timeCode(contract.info.items[0].cues[1].at_ms)).toBe("00:18");
  expect(timeCode(7_221_333)).toBe("2:00:21");
});
