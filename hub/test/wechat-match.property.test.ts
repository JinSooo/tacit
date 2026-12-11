import { expect, test } from "bun:test";
import fc from "fast-check";
import { nearChatNames } from "../src/chat-aliases.ts";
import { alignChat, chatMessage, sameText, type ChatMessage } from "../src/wechat-match.ts";

// 两条路径读到的同一个聊天：随机删、插、改一个字、改数字、换发送人。全部为虚构群聊内容。
const minute = 60_000, base = Date.parse("2026-12-10T10:00:00+08:00");
const body = fc.oneof(
  fc.constantFrom("好的", "收到", "带来两袋种子", "周六九点集合", "入口改到北门了", "图例还差两项没补齐", "明天下午再去苗圃看看"),
  fc.tuple(fc.constantFrom("预算", "转账", "一共"), fc.integer({ min: 0, max: 999 }), fc.constantFrom("元", "%", "")).map(([a, n, b]) => `${a}${n}${b}`),
  fc.tuple(fc.constantFrom("几点到", "真的吗"), fc.constantFrom("?", "!", "")).map(([a, b]) => a + b),
);
const draft = fc.record({ gap: fc.integer({ min: 0, max: 20 }), me: fc.constantFrom<0 | 1 | null>(0, 1, null), sender: fc.constantFrom("示例甲", "示例乙", "示例丙", null), body });
const thread = fc.array(draft, { maxLength: 18 }).map(list => {
  let at = base;
  return list.map(m => ({ ...m, at: at += m.gap * minute }));
});
type Draft = { at: number; me: 0 | 1 | null; sender: string | null; body: string };
const toMessages = (list: Draft[], screen: boolean) => list.map(m => chatMessage(m.at, m.me, m.me === 1 ? null : m.sender, m.body, screen));

const edit = fc.constantFrom("keep", "drop", "misread", "number", "rename", "shift");
function reread(list: Draft[], edits: string[], extra: Draft[]): Draft[] {
  const out: Draft[] = [];
  list.forEach((m, i) => {
    const kind = edits[i % Math.max(1, edits.length)] ?? "keep";
    if (kind === "drop") return;
    if (kind === "misread" && m.body.length > 3) out.push({ ...m, body: m.body.slice(0, -1) + "某" });
    else if (kind === "number") out.push({ ...m, body: m.body.replace(/\d/u, d => String((Number(d) + 1) % 10)) });
    else if (kind === "rename" && m.me !== 1) out.push({ ...m, sender: "改名者" });
    else if (kind === "shift") out.push({ ...m, at: m.at + 3 * minute });
    else out.push(m);
  });
  return [...out, ...extra].sort((a, b) => a.at - b.at);
}

test("配对一一对应、两边都保持先后顺序，每一对都确实是同一句话", () => {
  fc.assert(fc.property(thread, fc.array(edit, { minLength: 1, maxLength: 8 }), thread, fc.boolean(), fc.boolean(),
    (original, edits, extra, screen, loose) => {
      const incoming = toMessages(original, false), stored = toMessages(reread(original, edits, extra), screen);
      const pairs = alignChat(incoming, stored, loose);
      for (let k = 1; k < pairs.length; k++) {
        expect(pairs[k]![0]).toBeGreaterThan(pairs[k - 1]![0]);
        expect(pairs[k]![1]).toBeGreaterThan(pairs[k - 1]![1]);
      }
      for (const [i, j] of pairs) {
        const a = incoming[i]!, b = stored[j]!;
        expect(sameText(a, b)).not.toBeNull();
        // 数字、问号和感叹号不同的两句永远不算同一句。
        expect(a.marks).toBe(b.marks);
        expect(Math.abs(a.at - b.at)).toBeLessThanOrEqual(60 * minute);
        if (a.me !== null && b.me !== null) expect(a.me).toBe(b.me);
      }
    }), { numRuns: 500 });
});

test("同一份记录和自己对齐时，有名字或是自己发的每句都配上", () => {
  fc.assert(fc.property(thread, original => {
    const named = original.filter(m => m.me === 1 || m.sender !== null);
    const messages = toMessages(named, false);
    const pairs = alignChat(messages, messages);
    expect(pairs.length).toBe(messages.filter(m => m.key).length);
  }), { numRuns: 300 });
});

test("判断是不是同一句话、是不是相近的群名，与两边的先后无关", () => {
  const one = fc.tuple(draft, fc.boolean()).map(([m, screen]) => chatMessage(base, m.me, m.sender, m.body, screen));
  fc.assert(fc.property(one, one, (a: ChatMessage, b: ChatMessage) => {
    expect(sameText(a, b)).toBe(sameText(b, a));
    expect(sameText(a, a)).toBe(a.key ? "exact" : null);
  }), { numRuns: 500 });
  const name = fc.string({ unit: fc.constantFrom("合", "成", "苗", "圃", "群", "1", "2", "a"), maxLength: 8 });
  fc.assert(fc.property(name, name, (a, b) => {
    expect(nearChatNames(a, b)).toBe(nearChatNames(b, a));
    expect(nearChatNames(a, a)).toBe(true);
  }), { numRuns: 500 });
});
