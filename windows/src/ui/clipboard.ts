import { Clipboard } from "nsh";

// A native clipboard can be busy. NSH reports that normally completed
// request as "failed", without rejecting the promise.
export async function copyText(text: string) {
  if ((await Clipboard.writeText(text)) === "failed") throw new Error("Copy failed");
}
