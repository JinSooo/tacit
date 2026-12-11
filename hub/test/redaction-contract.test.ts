import { expect, test } from "bun:test";
import fixture from "../../schema/fixtures/redaction.json";
import { redactScreenRead, redactString, redactRecord } from "../src/redact.ts";
import { fixture as record } from "./helpers.ts";
test("共享脱敏样例覆盖已知格式、代理凭据和剪贴板边界", () => {
  for (const { input, text, count } of [...fixture.strings, ...fixture.proxyCredentials, ...fixture.asciiBoundaries]) {
    expect(redactString(input)).toEqual({ text, count });
  }
  for (const { input, text, count } of fixture.clipboard) {
    const r = redactRecord(record({ source: "mac.clipboard", title: input, body: input }));
    expect(r.body).toBe(text); expect(r.redactions).toBe(count);
  }
});

for (const { name, input, text, count } of fixture.urlAdjacentPasswords) {
  test(`共享网址后密码脱敏样例：${name}`, () => {
    expect(redactString(input)).toEqual({ text, count });
  });
}

for (const { name, input, rows, count } of fixture.screenReads) {
  test(`共享屏幕读取脱敏样例：${name}`, () => {
    const clean = redactScreenRead(input);
    expect(clean).toEqual(rows);
    expect(clean.flat().join("\n").match(/\[已脱敏:私钥\]/g)?.length ?? 0).toBe(count);
  });
}
