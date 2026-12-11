import { expect, test } from "bun:test";
import fc from "fast-check";
import { redactScreenRead, redactString } from "../src/redact.ts";

// 全部为随机生成的假密钥。性质失败时 fast-check 会打印 seed 和最小反例，用 { seed, path } 复现。

const marker = /\[已脱敏:[^\]]+\]/gu;
const markers = (text: string) => text.match(marker)?.length ?? 0;
const chars = (alphabet: string, min: number, max: number) =>
  fc.string({ unit: fc.constantFrom(...alphabet), minLength: min, maxLength: max });
const alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const upperDigits = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** 每种格式给出“必须遮掉的核心”。前后可以接任意非 ASCII 单词字符。 */
const secrets = fc.oneof(
  fc.tuple(fc.constantFrom("AKIA", "ASIA"), chars(upperDigits, 16, 16)).map(([p, s]) => p + s),
  fc.tuple(fc.constantFrom("ghp_", "gho_", "ghr_", "ghs_"), chars(alnum, 20, 40)).map(([p, s]) => p + s),
  chars(alnum + "_-", 16, 40).map(s => "sk-ant-" + s),
  chars(alnum + "_", 16, 40).filter(s => !s.startsWith("ant-")).map(s => "sk-" + s),
  fc.tuple(fc.constantFrom("sk_live_", "rk_test_"), chars(alnum, 16, 30)).map(([p, s]) => p + s),
  chars(alnum + "_-", 35, 35).map(s => "AIza" + s),
  chars(alnum + "_-", 20, 30).map(s => "glpat-" + s),
  chars(alnum, 30, 40).map(s => "hf_" + s),
);

/** 普通叙述：汉字、常用英文小写词、空格和中文标点，不含凭据标签。 */
const prose = fc.array(fc.oneof(
  fc.constantFrom("今天", "我们", "讨论", "了", "项目", "进展", "下午", "开会", "记录", "回顾", "手机", "电脑", "整理"),
  fc.constantFrom("the", "meeting", "notes", "about", "project", "review", "basic", "authentication", "token", "sign", "later", "responsibilities")
    .map(word => ` ${word} `),
  fc.constantFrom(" ", "，", "。", "、", "！", "\n"),
), { maxLength: 40 }).map(words => words.join(""));

const boundary = fc.constantFrom(" ", "\n", "，", "：", "（", "我", "\t");

test("任意前后文里的已知格式密钥都会被遮掉", () => {
  fc.assert(fc.property(prose, boundary, secrets, boundary, prose, (before, left, secret, right, after) => {
    const { text, count } = redactString(before + left + secret + right + after);
    expect(text).not.toContain(secret);
    expect(count).toBeGreaterThan(0);
  }), { numRuns: 300 });
});

test("普通叙述不被误遮", () => {
  fc.assert(fc.property(prose, input => {
    expect(redactString(input)).toEqual({ text: input, count: 0 });
  }), { numRuns: 300 });
});

test("脱敏结果再脱敏一次不变，计数等于正文里的标记数", () => {
  // 密钥之间可以紧贴，不加分隔。
  const mixed = fc.array(fc.oneof(prose, secrets, boundary), { maxLength: 8 }).map(parts => parts.join(""));
  fc.assert(fc.property(mixed, input => {
    const once = redactString(input);
    expect(redactString(once.text)).toEqual({ text: once.text, count: 0 });
    expect(once.count).toBe(markers(once.text));
  }), { numRuns: 300 });
});

const base64Word = chars("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=", 16, 64);
const keyBoundary = fc.tuple(fc.constantFrom("BEGIN", "END"), fc.constantFrom("", "RSA ", "OPENSSH ", "EC "))
  .map(([edge, kind]) => `-----${edge} ${kind}PRIVATE KEY-----`);
const plainWord = fc.oneof(
  fc.constantFrom("备注", "服务器", "部署", "密钥文件", "note", "deploy", "id_rsa", "server-01"),
  chars("abcdefghij", 1, 15),
);
const screenRow = fc.array(fc.oneof(
  { arbitrary: base64Word, weight: 3 },
  { arbitrary: plainWord, weight: 3 },
  { arbitrary: keyBoundary, weight: 1 },
), { minLength: 1, maxLength: 6 }).map(tokens => tokens.join(" "));
const screenRead = fc.array(fc.array(screenRow, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 3 });

test("一次屏幕读取出现私钥边界时，长 base64 词全遮，其他文字按原序保留", () => {
  const read = fc.tuple(screenRead, keyBoundary).map(([fields, edge]) => {
    fields[0]![0] = `${edge} ${fields[0]![0]}`;
    return fields;
  });
  fc.assert(fc.property(read, fields => {
    const out = redactScreenRead(fields);
    for (const rows of out) {
      const text = rows.join("\n");
      expect(text).not.toMatch(/-----(?:BEGIN|END) /u);
      expect(text).not.toMatch(/(?<!\S)[A-Za-z0-9+/=]{16,}(?!\S)/u);
      // 同一行里相邻的标记合成一个，只剩标记的连续几行合成一行；不同字段各自独立。
      for (const row of rows) expect(row).not.toMatch(/\[已脱敏:私钥\][ \t]*\[已脱敏:私钥\]/u);
      expect(text).not.toMatch(/(?:^|\n)\[已脱敏:私钥\]\n\[已脱敏:私钥\](?:\n|$)/u);
    }
    const kept = (rows: string[][]) => rows.flat().join(" ").split(/\s+/u)
      .filter(word => word && !/^[A-Za-z0-9+/=]{16,}$/u.test(word) && !word.includes("PRIVATE") && !word.includes("-----") && !word.includes("[已脱敏"));
    expect(kept(out)).toEqual(kept(fields).filter(word => !["BEGIN", "END", "RSA", "OPENSSH", "EC", "KEY"].includes(word)));
  }), { numRuns: 300 });
});

test("一次屏幕读取没有私钥边界时原样返回", () => {
  fc.assert(fc.property(screenRead.map(fields => fields.map(rows => rows.map(row => row.replaceAll("-----", "")))), fields => {
    expect(redactScreenRead(fields)).toBe(fields);
  }), { numRuns: 200 });
});
