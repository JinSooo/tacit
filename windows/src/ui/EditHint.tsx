import { hintSeen, useSeen, type Hint } from "./hints";

/** One pale line that says how something on this page can be changed. Show it only while `hintWanted`. */
export function EditHint({ hint, text }: { hint: Hint; text: string }) {
  const ref = useSeen<HTMLParagraphElement>(() => hintSeen(hint));
  return <p ref={ref} className="edit-hint">{text}</p>;
}
