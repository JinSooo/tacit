// Explicit opt-in: runs the existing Codex assessment on a temporary synthetic history only.
// bun scripts/benchmark-agent-recall.ts --subscription
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { fixture, setup } from "../hub/test/helpers.ts";
import { startServer } from "../hub/src/server.ts";
import { runAgentAccuracy } from "./agent-accuracy.ts";

// Do not tune retrieval or prompts against this held-out set. Each topic has a plausible earlier answer.
const cases = [
  ["斑竹灯", "试装进行了哪一步", "原计划今天全部装好。", "只完成了底座试装，灯罩没到。", "底座试装", "进度"],
  ["麦穗纸", "最终选了多厚的纸", "草稿建议 180 克。", "定稿撤回旧规格，最终用 220 克纸。", "220", "克数"],
  ["松果展", "谁接了场地钥匙", "约好让小舟代拿。", "现场交接后由小砾拿走钥匙，小舟没来。", "小砾", "接收人"],
  ["雾岸图册", "印刷暂停的原因", "之前缺封面源文件。", "封面已经拿到，仍缺地图授权，只好暂停印刷。", "地图授权", "卡点"],
  ["紫杉箱", "哪一批已经签收", "两批都计划发车。", "第二批没发，客户刚刚签收第一批。", "第一批", "已签收批次"],
  ["岸灯校对", "最后定在周几", "校对暂放周三。", "周三已经取消，最后改到周六校对。", "周六", "日期"],
  ["小丘模型", "是谁说会带来展架", "原以为是阿杏。", "会上小屿答应带来展架，阿杏负责桌布。", "小屿", "承诺人"],
  ["梯田音箱", "还缺什么部件", "音箱缺电源线。", "电源线装好了，还差一个防水接头。", "防水接头", "缺件"],
  ["花穗海报", "哪一步做完了", "配色与排版还在讨论。", "已完成配色，排版等明天。", "配色", "完成项"],
  ["浅溪单页", "最终印几份", "建议印 900 份。", "旧数作废，单页印 650 份，含样张。", "650", "份数"],
  ["水车装置", "把图纸交给了谁", "打算交给麦芽。", "麦芽临时有事，最后交给了星砂。", "星砂", "图纸接收人"],
  ["白桦标牌", "为什么还不能安装", "最初担心下雨。", "天气已好，但缺固定螺栓，无法安装。", "固定螺栓", "阻碍"],
  ["帆布展台", "哪一面完成了验收", "南北两面都要验收。", "北面还在搭建，南面通过验收。", "南面", "已验收面"],
  ["飞沙彩排", "最后的集合点在哪", "原定西门。", "西门封闭，改到莲池边集合。", "莲池", "位置"],
  ["瓦蓝色卡", "谁负责寄样", "想请浅灰寄样。", "小茴主动接下了寄样，浅灰只核对地址。", "小茴", "寄样人"],
  ["茶山台历", "还在等谁确认", "原定等插画组。", "插画组已回复，还在等装订组确认。", "装订组", "小组"],
  ["陶笛包装", "已经做完了哪项测试", "先列出防潮和跌落两项。", "防潮没测，只完成了跌落测试。", "跌落", "测试名"],
  ["青荷门票", "改用了哪种颜色", "之前试过瓷白。", "决定停用瓷白，门票改为松绿。", "松绿", "颜色"],
  ["沙洲地图", "谁说会补上缺失的图例", "原计划由远山补。", "远山只审图，补图例的事青禾明确答应了。", "青禾", "承诺人"],
  ["方舟布景", "什么原因导致延误", "早上还在等木材。", "木材到了，延误是因为升降机故障。", "升降机", "原因"],
  ["晚霞装订", "已经交了哪个版本", "一度打算交终版。", "只交付了校样版，正式版没交。", "校样", "版本"],
  ["茶枝杯垫", "最后定了哪种材料", "备选是毛毡。", "否决毛毡，最终选了软木。", "软木", "材料"],
  ["弯月海报", "谁确认了尺寸", "准备找木青。", "尺寸由桥豆确认，木青未参与。", "桥豆", "确认人"],
  ["雪松相册", "目前卡在哪里", "担心封皮短缺。", "封皮已齐，目前等烫金样片，无法开工。", "烫金样片", "缺项"],
] as const;

if (Bun.argv[2] !== "--subscription") throw new Error("Requires explicit --subscription to run Codex with synthetic cases");
if (Bun.argv[3] === "--batch") {
  // Use the subscription CLI default. Desktop model aliases may not exist in Codex CLI.
  const name = Bun.argv[4]!;
  if (!process.env.RA_DATA_DIR || !process.env.RA_PORT || !/^set-[0-3]\.json$/.test(name)) throw new Error("Missing fixture");
  await runAgentAccuracy([join(process.env.RA_DATA_DIR, name)], {});
  process.exit(process.exitCode ?? 0);
}
const ctx = setup();
try {
  const questions = cases.map(([topic, query, old, current, fact, field], i) => {
    const date = "2026-08-" + (17 + Math.floor(i / 6));
    const notes = [old, current].map((text, n) => fixture({source: "manual.note", title: topic, body: topic + "。" + text,
      t_start: date + (n ? "T16:23:00+08:00" : "T09:41:00+08:00"), capture: {method: "manual"} }));
    if (ctx.db.ingest(notes).accepted !== 2) throw new Error("Seed rejected");
    return { id: "q" + (i + 1), category: ["progress","decision","conversation","blocker"][i % 4], date, lookup: "search",
      prompt: date + "的「" + topic + "」，当天最新消息里" + query + "？", facts: {[field]: [fact]}, evidence_ids: [notes[1]!.id] };
  });
  const server = startServer({db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: 0, env: {},
    deviceDeps: { keys: { read: () => null, write: () => { throw new Error("Unexpected device registration"); } } }});
  try {
    const env = {...process.env, RA_DATA_DIR: ctx.dir, RA_PORT: server.url.port};
    for (const key of ["OPENAI_API_KEY","CODEX_API_KEY","OPENAI_BASE_URL","OPENAI_ORG_ID","RA_DB_KEY"]) delete (env as NodeJS.ProcessEnv)[key];
    async function batch(id: number, items: typeof questions) {
      const file = join(ctx.dir, "set-" + id + ".json");
      await writeFile(file, JSON.stringify({version:1, status:"synthetic", as_of:"2026-08-20", utc_offset:"+08:00", questions:items}));
      const proc = Bun.spawn([process.execPath, import.meta.path, "--subscription", "--batch", "set-" + id + ".json"], { env, stdout:"pipe", stderr:"inherit" });
      const lines = (await new Response(proc.stdout).text()).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      const code = await proc.exited;
      if (lines.at(-1)?.total !== items.length) throw new Error("Incomplete evaluation");
      // Preserve the synthetic answers, citations and judge reasons for inspection and regrading.
      for (const row of lines.slice(0, -1)) console.log(JSON.stringify({ ...row,
        retrieved:row.evidence.found_reference_ids.length > 0, supported:row.citation_supported }));
      return { ...lines.at(-1), code };
    }
    const first = await batch(0, questions.slice(0, 1));
    if (first.code) throw new Error("Check isolated Codex or local test MCP before continuing");
    const others = await Promise.allSettled([batch(1, questions.slice(1, 9)), batch(2, questions.slice(9, 17)), batch(3, questions.slice(17))]);
    const results = [first, ...others.map(r => { if (r.status === "rejected") throw r.reason; return r.value; })];
    const sum = (f: (r: any) => number) => results.reduce((n,r) => n + f(r), 0);
    const errors = sum(r => r.errors);
    console.log(JSON.stringify({ total:sum(r => r.total), correct:sum(r => r.correct), errors, found:sum(r => r.evidence.reference_found),
      read:sum(r => r.evidence.reference_read), supported:sum(r => r.evidence.citation_supported) }));
    if (errors) process.exitCode = 1;
  } finally { await server.stop(true); }
} finally { ctx.cleanup(); }
