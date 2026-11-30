import { expect, expectTypeOf, test } from "bun:test";
import schema from "../../schema/record.schema.json";
import { validateRecord, type RecordV1 } from "./index.ts";

// Check the hand-written TS shape against the wire schema. Ajv owns validation
// of values and conditional rules such as a span requiring an end time.
type RequiredKeys<T> = {
  [Key in keyof T]-?: {} extends Pick<T, Key> ? never : Key;
}[keyof T];

function expectClosedFields(
  definition: { required?: readonly string[]; additionalProperties: boolean },
  required: readonly string[],
) {
  expect([...(definition.required ?? [])].sort()).toEqual([...required].sort());
  expect(definition.additionalProperties).toBe(false);
}

type Context = NonNullable<RecordV1["context"]>;
type Capture = RecordV1["capture"];
type Media = NonNullable<RecordV1["media"]>[number];

test("record fields and required keys agree with RecordV1", () => {
  expectTypeOf<keyof RecordV1>().toEqualTypeOf<keyof typeof schema.properties>();
  const required = ["id", "schema", "device", "source", "kind", "t_start", "title", "body", "capture", "sensitivity"] as const;
  expectTypeOf<(typeof required)[number]>().toEqualTypeOf<RequiredKeys<RecordV1>>();
  expectClosedFields(schema, required);
});

test("context, capture and media fields agree with RecordV1", () => {
  const { context, capture, media } = schema.properties;
  const requiredCapture = ["method"] as const;
  const requiredMedia = ["path", "kind"] as const;
  expectTypeOf<keyof Context>().toEqualTypeOf<keyof typeof context.properties>();
  expectTypeOf<keyof Capture>().toEqualTypeOf<keyof typeof capture.properties>();
  expectTypeOf<keyof Media>().toEqualTypeOf<keyof typeof media.items.properties>();
  expectTypeOf<RequiredKeys<Context>>().toEqualTypeOf<never>();
  expectTypeOf<(typeof requiredCapture)[number]>().toEqualTypeOf<RequiredKeys<Capture>>();
  expectTypeOf<(typeof requiredMedia)[number]>().toEqualTypeOf<RequiredKeys<Media>>();
  expectClosedFields(context, []);
  expectClosedFields(capture, requiredCapture);
  expectClosedFields(media.items, requiredMedia);
});

test("record version and enums agree with RecordV1", () => {
  const kinds = ["span", "event"] as const;
  const methods = ["ax", "ocr", "asr", "db", "file", "hook", "api", "manual"] as const;
  const sensitivities = ["normal", "private", "redacted"] as const;
  const mediaKinds = ["audio"] as const;
  expectTypeOf<RecordV1["schema"]>().toEqualTypeOf<1>();
  expectTypeOf<(typeof kinds)[number]>().toEqualTypeOf<RecordV1["kind"]>();
  expectTypeOf<(typeof methods)[number]>().toEqualTypeOf<Capture["method"]>();
  expectTypeOf<(typeof sensitivities)[number]>().toEqualTypeOf<RecordV1["sensitivity"]>();
  expectTypeOf<(typeof mediaKinds)[number]>().toEqualTypeOf<Media["kind"]>();
  expect(schema.properties.schema.const).toBe(1);
  expect([...schema.properties.kind.enum].sort()).toEqual([...kinds].sort());
  expect([...schema.properties.capture.properties.method.enum].sort()).toEqual([...methods].sort());
  expect([...schema.properties.sensitivity.enum].sort()).toEqual([...sensitivities].sort());
  expect([...schema.properties.media.items.properties.kind.enum].sort()).toEqual([...mediaKinds].sort());
});

test("extension producers can use their own source and context.extra keys", () => {
  const record = {
    id: "01JC0000000000000000000000",
    schema: 1,
    device: "mac",
    source: "plugin.ext_contract_fixture",
    source_ref: "example:1",
    kind: "event",
    t_start: "2026-11-13T10:00:00+08:00",
    t_end: null,
    title: "Example extension record",
    body: "",
    context: { extra: { category: "example", line: 3, imported: true } },
    capture: { method: "file" },
    sensitivity: "normal",
  } satisfies RecordV1;
  expect(validateRecord(record)).toEqual({ ok: true });
  expect(validateRecord({ ...record, kind: "span" }).ok).toBe(false);
});
