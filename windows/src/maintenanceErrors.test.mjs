import { expect, test } from "bun:test";
import { maintenanceErrorText } from "./maintenanceErrors";

test("a skipped, failed or undelivered maintenance run is described, never reported as done", () => {
  const generic = maintenanceErrorText(undefined, "en");
  for (const code of ["source_inactive", "source_failed", "background_unavailable", "upload_unavailable"]) {
    for (const lang of ["zh", "en"]) {
      const text = maintenanceErrorText(code, lang);
      expect(text).not.toBe(maintenanceErrorText("something_else", lang));
      expect(text).not.toContain(code);
    }
  }
  expect(maintenanceErrorText("something_else", "en")).toBe(generic);
});
