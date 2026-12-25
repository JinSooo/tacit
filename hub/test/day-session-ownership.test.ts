import { conflictsWithRelease, contradictsSession, interruptedWithoutRecovery } from "../src/distill/day-evidence.ts";
import { expect, test } from "bun:test";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { composePolish, composeReview, dayDrafts, overviewFromDayItems, reviewMaterial, reviewPlan } from "../src/distill/day-review.ts";
import { DistillStore } from "../src/distill/store.ts";
import { fixture, setup } from "./helpers.ts";

const base = Date.parse("2026-11-22T08:00:00"), end = base + 14 * 3600_000;
const at = (seconds: number) => toLocalIso(base + seconds * 1000);
const session = (key: string, from: number, to: number, body: string) => fixture({
  source: "codex.session", kind: "span", source_ref: key, t_start: at(from), t_end: at(to), body,
});
const recordsOf = (rows: { id: string }[]) => rows.map(r => r.id);

test("继续之后的发布回执即使在半小时外也能更新概述，等待不计时，独立后台任务不入选", () => {
  const ask = session("notice#1", 0, 0, "[我] 继续");
  const done = session("notice#2", 2040, 2040, "[AI] 展会公告 v2.3.0 已发布，外语版仍未上线。");
  const bot = session("background", 3000, 3000, "[AI] 后台已发布日报。");
  seeded([ask, done, bot], [], db => {
    const { segments } = reviewPlan(db, base, end);
    expect(segments.map(s => s.seconds)).toEqual([0,0]);
    expect(reviewMaterial(segments).map(s => s.summary_eligible)).toEqual([true,false]);
    const entry = { activity: "a1", title: "展会公告 v2.3.0 已发布", description: "外语版仍未上线。", refs: ["a1:r2"] };
    const highlight = { activities: ["a1"], text: "展会公告已发布。外语版仍未上线。" };
    const review = composeReview(segments, { items: [], highlight, omissions: [{ ...entry, reason: "excluded_session" }] },
      end, at(3600), [], []);
    expect(review.items).toMatchObject([{ id: ask.id, record_ids: [ask.id,done.id], active_seconds: 0 }]);
    expect(review.items[0]?.quiet).toBeUndefined();
    expect(review.summary).toBe(highlight.text);
  });
});

test("设备间同名的会话不能把另一台单独的后台答复认作我的操作结果", () => {
  const ask = session("poster#0", 0, 0, "[我] 继续");
  const other = { ...session("poster#1", 2300, 2300, "[AI] 宣传册已发布。"), device:"other-desk" };
  seeded([ask,other], [], db => {
    const { segments } = reviewPlan(db,base,end);
    const own = segments.find(s => s.id === ask.id)!;
    expect(own.records.map(r=>r.id)).toEqual([ask.id]);
    expect(reviewMaterial(segments).some(s => s.summary_eligible)).toBe(false);
  });
});

test("发布回执和用户改口优先于策划时的状态，独立版本、预发布和仍未完成的部分分开判断", () => {
  for (const [source, title, wrong] of [
    ["展览手册 v2.3.0 已发布。","展览手册 v2.3.0 待发布",true],
    ["已发布展览手册 v2.3.0。","展览手册 v2.3.0 待发布",true],
    ["展览手册 v2.3.0 尚未发布。","已发布展览手册 v2.3.0",true],
    ["展览手册 v2.3.0 已发布。","展览手册 v2.4.0 待发布",false],
    ["展览手册 v2.3.0 尚未发布。","展览手册 v2.3.0 已发布",true],
    ["展览手册 v2.3.0 已发布。\n\n[我] 撤回了，v2.3.0 还没发布。","展览手册 v2.3.0 已发布",true],
    ["展览手册 v2.3.0 已发布，另一个展厅的海报还未发布。","展览手册 v2.3.0 已发布",false],
    ["展览手册 v2.3.0 已预发布。","展览手册 v2.3.0 待正式发布",false],
    ["展览手册 v2.3.0 已发布。","门票 v2.3.0 待发布",false],
    ["Android v2.3.0 已发布。","Mac v2.3.0 待发布",false],
    ["展览手册 v2.3.0 已发布吗？","展览手册 v2.3.0 待发布",false],
    ["如果条件符合，展览手册 v2.3.0 已发布就通知我。","展览手册 v2.3.0 待发布",false],
    ["Guide v2.3.0 has been released.","Guide v2.3.0 awaiting release",true],
    ["Guide v2.3.0 has not yet been released.","Guide v2.3.0 has been released",true],
  ] as const) {
    const task = session("guide", 0, 120, "[我] 整理手册。\n\n[AI] " + source);
    seeded([task],[], db => {
      const segment = reviewPlan(db, base, end).segments[0]!;
      expect(contradictsSession(segment.evidence, title, "")).toBe(wrong);
    });
  }
});

test("两端各有多轮发布时，概述不能把上轮手机版配给下轮桌面版", () => {
  const facts = ["Mac 1.2.0 和 Android 3.0.0 已发布。", "随后发布 Mac v1.3.0、Android v3.1.0。"];
  expect(conflictsWithRelease(facts, "发布 Mac 1.3.0、Android 3.0.0。")).toBe(true);
  expect(conflictsWithRelease(facts, "先发布 Mac 1.2.0、Android 3.0.0，随后发布 Mac 1.3.0、Android 3.1.0。")).toBe(false);
  expect(conflictsWithRelease(facts, "Mac 1.3.0 已发布。Android 3.0.0 仍在使用。")).toBe(false);
  expect(conflictsWithRelease(["Mac 1.3.0 已发布。","Android 3.0.0 已发布。"],"Mac 1.3.0、Android 3.0.0 均已发布。")).toBe(false);
  expect(conflictsWithRelease(facts, "Mac 1.3.0 与 Android 3.0.0 仍可连接。")).toBe(false);
  expect(conflictsWithRelease(facts, "Mac 1.3.0 / Android 3.0.0 released.")).toBe(true);
  const patch = ["首轮发布 Mac v1.2.0 和 Android v3.0.0 预发布版。后一轮仅 Mac v1.2.1 更新，官网同步。"];
  expect(conflictsWithRelease(patch, "发布 Mac 1.2.1 与 Android 3.0.0 预发布版。")).toBe(true);
  expect(conflictsWithRelease(patch, "先发布 Mac 1.2.0 和 Android 3.0.0 预发布版。随后更新 Mac 1.2.1。")).toBe(false);
  expect(conflictsWithRelease(patch, "Mac 1.2.1 与 Android 3.0.0 之间可以同步数据。")).toBe(false);
  expect(conflictsWithRelease(["已发布 Mac 1.2.0、Android 3.0.0。", "改版后，Mac v1.2.1 已合并发布。"],
    "工具发布 Mac v1.2.1、Android v3.0.0。")).toBe(true);
  expect(conflictsWithRelease(["Released Mac 1.2.0 and Android 3.0.0. Later released only Mac 1.2.1."],
    "Released Mac 1.2.1 and Android 3.0.0.")).toBe(true);
});

test("重开后的失败和尝试仍是中断，原文明确恢复后才解除限制", () => {
  const pending = (text: string) => interruptedWithoutRecovery([{ text }]);
  for (const result of ["打开应用后未恢复录音", "重新打开应用后仍没恢复录音", "重开应用恢复录音失败", "重启后尝试恢复录音"]) {
    expect(pending("采集器被强制停止了。" + result + "。"), result).toBe(true);
  }
  expect(pending("采集器被强制停止后尝试恢复录音。")).toBe(true);
  expect(pending("采集器被强制停止了。重开应用恢复录音失败。随后确认录音已恢复。")).toBe(false);
  expect(pending("采集器被强制停止了。打开应用后成功恢复录音，但回放失败。")).toBe(false);
});

test("中断后同意重启、后来发现文件，都不能证明原程序恢复或验证成功", () => {
  const start = "[我] 日志显示进程强制停止了采集器。是否允许恢复录音？\n可以重新打开恢复录音。\n\n[我] 另外一台录音机上有录音。";
  const first = session("booth", 0, 45, start);
  const later = session("ticket", 1800, 1860, start + "\n\n[AI] 采集器已恢复录音，实测可回放。");
  const prevention = session("meeting", 3600, 3670, "[我] 如果被强制停止了，请恢复录音。\n\n[AI] 实测成功。");
  seeded([first, later, prevention], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const submit = (index: number, title: string, description: string) => {
      const segment = segments[index]!;
      return composePolish([segment], { highlight: null, items: [{ activity: segment.key, title,
        description, refs: [segment.key + ":r1"], content: "result" }] }, "zh").outcomes.get(segment.id)?.status;
    };
    expect(submit(0, "采集验证成功", "找到了文件。")).toBe("retry");
    expect(submit(0, "确认展会测试录音已生成", "现场有人找到录音，采集器曾被强制停止。")).toBe("retry");
    expect(submit(0, "中断后实测通过", "采集器曾被强制停止，已找到文件。")).toBe("retry");
    expect(submit(0, "录音中断后未测通", "对话已结束，收到一份录音，来源未确认。")).toBe("polished");
    expect(submit(0, "完成展会测试录音", "测试对话已结束，现场有录音。")).toBe("retry");
    expect(submit(0, "录音实测未通过", "采集器被强制停止，另一台设备有文件。")).toBe("polished");
    expect(submit(0, "尚未测通录音", "已获准重启，仍无证据证明采集器已恢复。")).toBe("polished");
    expect(submit(0, "录音中断待复核", "获准重开采集器后恢复录音，尚未复测。")).toBe("polished");
    expect(submit(0, "展会录音完成实测", "采集器被强制停止，留有文件，来源和回放情况仍待确认。")).toBe("retry");
    expect(submit(0, "展会录音完成初测", "现场有一份录音，尚未确认来源。")).toBe("retry");
    expect(submit(0, "展会试录中断", "另一台机器上有录音，可以正常回放。")).toBe("retry");
    expect(submit(0, "展会录音未完成初测", "采集器中断，未能核对文件来源。")).toBe("polished");
    expect(submit(0, "实测因强停中断", "会场另有文件，回放情况仍待确认。")).toBe("polished");
    expect(submit(0, "中断后恢复", "采集器被强制停止，重启后恢复录音。")).toBe("retry");
    expect(submit(0, "展会录音留存", "采集器被强制停止，打开采集器后恢复录音。")).toBe("retry");
    expect(submit(0, "采集器中断后留有文件", "随后打开应用恢复录音。文件能否播放尚未验证。")).toBe("retry");
    expect(submit(0, "采集器中断后留有文件", "获准打开应用恢复录音。文件能否播放尚未验证。")).toBe("polished");
    expect(submit(0, "重开后录音已恢复", "会场另有文件。")).toBe("retry");
    expect(submit(0, "展会录音中断", "录音被强制停止。重开采集器后是否恢复录音仍待核实。")).toBe("polished");
    expect(submit(0, "展会录音中断", "同意重新开启，不能确认采集器重启后恢复录音。")).toBe("polished");
    expect(submit(0, "展会录音中断", "尚无证据证明采集器自身已恢复录音。")).toBe("polished");
    expect(submit(0, "展会录音中断", "会场采集器重启后恢复录音。")).toBe("retry");
    expect(submit(0, "展会录音中断", "打开应用后未恢复录音。")).toBe("polished");
    expect(submit(0, "展会录音中断", "重开应用恢复录音失败。")).toBe("polished");
    expect(submit(0, "采集器被强制停止", "同意恢复录音，另一台机器有文件，恢复情况未确认。")).toBe("polished");
    expect(submit(1, "完成展会测试录音", "采集器已恢复，确认可回放。")).toBe("polished");
    expect(submit(1, "中断后恢复", "采集器被强制停止后已恢复录音。")).toBe("polished");
    expect(submit(2, "采集验证成功", "测试已通过。")).toBe("polished");
  });
});

test("没试过回放不代表放不了，后来的回放结果也不需要等采集器恢复", () => {
  const part = "[我] 船坞录像时相机被强制停止了。找到一段影片，能不能回放也没试过。";
  seeded([session("dock", 0, 45, part), session("yard", 1800, 1860, part + "\n\n[我] 后来在相机上试了，确认可以正常回放。")], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const submit = (index: number, title: string, description: string) => {
      const segment = segments[index]!;
      return composePolish([segment], { highlight: null, items: [{ activity: segment.key, title,
        description, refs: [segment.key + ":r1"], content: "result" }] }, "zh").outcomes.get(segment.id)?.status;
    };
    expect(submit(0, "船坞视频尚不能回看", "影片已找到，回放没试过。")).toBe("retry");
    expect(submit(0, "船坞录像中断", "相机强停，找到一段视频。")).toBe("retry");
    expect(submit(0, "船坞录像中断", "相机强停，找到一段视频，但未验证能否播放。")).toBe("polished");
    expect(submit(0, "找到船坞视频", "相机强停，回放也未尝试。")).toBe("polished");
    expect(submit(0, "船坞视频待回放", "相机强停，尚未证实已回放。")).toBe("polished");
    expect(submit(1, "船坞录像中断但影片可用", "在相机上确认可以正常回放。")).toBe("polished");
  });
});

test("建议重新启动和预期结果不等于实测恢复，转述已确认的恢复仍可保留", () => {
  const prompt = "The recorder crashed. Reopening the app should resume recording. Try again?";
  const attempt = session("harbor", 0, 45, "[我] " + prompt + "\n\n[我] Yes. I found a file.");
  const later = session("pier", 1800, 1850, "[我] " + prompt + "\n\n[AI] Recording resumed after reopening the app.");
  seeded([attempt, later], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const submit = (i: number, description: string) => {
      const s = segments[i]!;
      return composePolish([s], { highlight: null, items: [{ activity: s.key, title: "Recorder crashed",
        description, refs: [s.key + ":r1"], content: "result" }] }, "en").outcomes.get(s.id)?.status;
    };
    expect(submit(0, "Recording resumed after reopening the app.")).toBe("retry");
    expect(submit(0, "The file was found and playback was successful.")).toBe("retry");
    expect(submit(0, "A file was found. Playback was not tested.")).toBe("polished");
    expect(submit(0, "A file was found. It is unclear whether recording resumed.")).toBe("polished");
    expect(submit(0, "There is no evidence that recording resumed.")).toBe("polished");
    expect(submit(1, "Recording resumed after reopening the app.")).toBe("polished");
  });
});

test("概述引用失效或结论过期时，不能回落到旧标题，也不把内部编号展示给用户", () => {
  const first = session("catalog", 0, 1000, "[我] 查一下进度。\n\n[AI] 图册 v2.3.0 尚未发布。");
  const last = session("receipt", 3000, 3140, "[我] 再看一下。\n\n[AI] 图册 v2.3.0 已发布。");
  seeded([first,last], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const items = ["图册 v2.3.0 待发布","图册 v2.3.0 已发布"].map((title,i) => ({
      activity: segments[i]!.key, title, description: title + "。", refs: [segments[i]!.key + ":r2"],
    }));
    for (const highlight of [
      null, { activities:["a1"], text:"图册 v2.3.0 待发布。还要再等等。" },
      { activities:["a9"], text:"图册和门票都已发布。展台也已搭好。" },
      { activities:["a2"], text:"a2 已完成。图册 v2.3.0 已发布。" },
    ]) {
      const detail = composeReview(segments, { items, highlight }, end, at(3600), [], []);
      expect(detail.items).toHaveLength(2);
      expect(detail.summary).toBe(items[1]!.description);
      expect(overviewFromDayItems(detail.items, { day_start: at(0), day_end: at(3600) }, "zh"))
        .toBe(items[1]!.description);
    }
  });
});

test("长答复中间的限制和末尾的实际结果不能被机器引用清单挤走，原文照旧", () => {
  const trailer = "<oai-mem-citation>\n<citation_entries>\n" + "index.md:1-2|note=[context]\n".repeat(16) +
    "</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>";
  const body = "[我] 核对展会手册。\n\n[AI] 已经排好中文版。" + "核对了每个页码。".repeat(27) +
    "英文版仍未联调，不能交付。" + "章节目录已经核对。".repeat(25) + "电子版已上线。\n" + trailer;
  const record = session("manual", 0, 120, body);
  seeded([record], [], db => {
    const text = reviewPlan(db, base, end).segments[0]!.evidence.at(-1)!.text;
    expect(text).toContain("已经排好中文版");
    expect(text).toContain("英文版仍未联调，不能交付");
    expect(text).toContain("电子版已上线");
    expect(text).not.toContain("citation");
    expect(Array.from(text).length).toBeLessThanOrEqual(351);
    expect(db.stored(record.id)?.body).toBe(body);
  });
});

test("多个限制同时存在时，抽查的分母、失败范围和后续决定仍有各自的依据", () => {
  const step = "先检查展板的目录和链接。".repeat(20);
  const task = session("manual",0,240,"[我] 检查展板。\n\n[AI] 目录可以打开。"+step+
    "抽查了 12 次，均能找到目录。其中只有 8 次成功打开原件。手机模拟器已通过检查。真机尚未逐一实测。"+
    step+"还没重印。");
  seeded([task], [], db => {
    const text = reviewPlan(db,base,end).segments[0]!.evidence.at(-1)!.text;
    for (const phrase of ["12 次","8 次","模拟器","尚未逐一实测","还没重印"]) expect(text).toContain(phrase);
    expect(Array.from(text).length).toBeLessThanOrEqual(351);
  });
});

test("外语长答复不能跳过中间的资料泄露、删除风险，未合入仍是未合入", () => {
  const padding = "The catalogue has twelve columns and a description of the tickets available early in the day. ".repeat(3);
  const text = "The review is done. " + padding +
    "**A rejected form could leak a private address.** " + padding +
    "**Removing a ticket didn't fully delete the attached notes.** " + padding +
    "Still waiting for the fixes to be merged.";
  seeded([session("forms", 0, 240, "[我] 检查售票表。\n\n[AI] " + text)], [], db => {
    const excerpt = reviewPlan(db, base, end).segments[0]!.evidence.at(-1)!.text;
    expect(excerpt).toContain("could leak a private address");
    expect(excerpt).toContain("didn't fully delete the attached notes");
    expect(excerpt).toContain("Still waiting for the fixes");
    expect(Array.from(excerpt).length).toBeLessThanOrEqual(351);
  });
});

test("同一编号收到不一致的两份结果时只重试冲突的段，不以返回顺序挑结论", () => {
  const a = session("guide", 0, 120, "[我] 导览图发出去了吗？\n\n[AI] 导览图已发出。");
  const b = session("visit", 400, 610, "[我] 开放日定在周二。");
  seeded([a,b], [], db => {
    const { segments } = reviewPlan(db,base,end);
    const entry = {activity:"a1",title:"导览图已发出",description:"展厅确认收到了导览图。",refs:["a1:r2"]};
    const other = {activity:"a2",title:"开放日定在周二",description:"定下了开放日。",refs:["a2:r1"]};
    const result = composePolish(segments, {highlight:null, omissions:[],
      items:[entry,other,{...entry, description:"仓库周末搬迁。"}]});
    expect(result.items.map(r => r.id)).toEqual([b.id]);
    expect(result.outcomes.get(a.id)?.status).toBe("retry");
    const request = { ...entry, reason: "request_only", refs: ["a1:r1"] };
    const resolve = (refs: string[]) => composePolish(segments, { highlight: null,
      items: [{ ...entry, content: "result", refs }, other], omissions: [request] });
    expect(resolve(["a1:r2"]).items.map(item => item.id)).toEqual([a.id, b.id]);
    for (const refs of [["a1:r1"], ["a2:r1"], []]) expect(resolve(refs).outcomes.get(a.id)?.status).toBe("retry");
    const omission = { ...entry, reason: "empty", description:"没有实质进展。" };
    for (const output of [
      { items: [entry,other], omissions: [omission] },
      { items: [other], omissions: [omission, { ...omission, reason:"request_only" }] },
    ]) {
      const parsed = composePolish(segments, { highlight:null, ...output });
      expect(parsed.items.map(r => r.id)).toEqual([b.id]);
      expect(parsed.outcomes.get(a.id)?.status).toBe("retry");
    }
  });
});

test("内部活动编号不能写进零碎或正文，原文中的展位编号仍可正常引用", () => {
  const update = session("stall", 0, 120, "[我] 展位 a2 的外语指示牌已经换好。");
  const duplicate = session("gate", 500, 730, "[我] 后门也已经开放。");
  seeded([update, duplicate], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const first = { activity:"a1", title:"展位 a2 已换指示牌", description:"外语指示牌已更换。", refs:["a1:r1"] };
    const leaked = { activity:"a2", title:"与 a1 重复", description:"没有新进展。", refs:["a2:r1"] };
    for (const quiet of [true, false]) {
      const parsed = composePolish(segments, { highlight:null, items:quiet ? [first] : [first, leaked],
        omissions:quiet ? [{ ...leaked, reason:"empty" }] : [] });
      expect(parsed.items.map(i => i.id)).toEqual([update.id]);
      expect(parsed.outcomes.get(duplicate.id)).toMatchObject({ status:"retry", reason:"invalid_text" });
    }
  });
});

test("晚到答复不能只引一句继续就把结果写进正文", () => {
  const ask = session("stage#0", 0, 0, "[我] 继续");
  const done = session("stage#1", 2400, 2400, "[AI] 红色幕布已经挂好。");
  seeded([ask, done], [], db => {
    const { segments } = reviewPlan(db, base, end);
    const item = { activity:"a1", title:"红色幕布已挂好", description:"已完成悬挂。", refs:["a1:r1"] };
    const review = composePolish(segments, { highlight:null, items:[item] });
    expect(review.items).toHaveLength(0);
    expect(review.outcomes.get(ask.id)).toMatchObject({status:"retry",reason:"invalid_refs"});
  });
});

test("版本行横跨原来的截断点，连续统计表也不能盖掉实测边界", () => {
  const table = "| 北区 | v1.4.0 | 已发布 |\n| 南区 | v1.3.1 | 已发布 |\n";
  const body = "[我] 检查双区演出安排。\n\n[AI] " + "已完成排期。".repeat(12) + table +
    "只在排练场演过，未在剧场实测。\n" + "| 灯光检查 | 2/2 |\n".repeat(35) + "等正式开场。";
  seeded([session("stage", 0, 120, body)], [], db => {
    const text = reviewPlan(db, base, end).segments[0]!.evidence.at(-1)!.text;
    expect(text).toContain(table.trim());
    expect(text).toContain("未在剧场实测");
    expect(Array.from(text).length).toBeLessThanOrEqual(351);
  });
});

test("并行事项的聊天不能当作发布详情的依据，主会话完整保留两次决定", () => {
  const main = session("catalog", 0, 240, "[我] 不再印纸质目录。\n\n[AI] 纸质版已取消。\n\n[我] 旧展架也归档。\n\n[AI] 已归档。");
  const aside = fixture({ source: "mac.wechat", t_start: at(120), context: { chat: "物流", extra: { from_me: 0 } }, body: "仓库搬迁。" });
  const rest = Array.from({ length: 30 }, (_, i) => session("rest"+i, 600+i*600, 780+i*600, "[我] 布置展台。"));
  seeded([main,aside,...rest],["catalog","logistics"],db => {
    const primary = reviewPlan(db, base, end).segments.find(s => s.id === main.id)!;
    expect(primary.evidence.map(e => e.text)).toEqual(["不再印纸质目录。","纸质版已取消。","旧展架也归档。","已归档。"]);
    expect(recordsOf(primary.records)).not.toContain(aside.id);
  });
});

test("同机同一时刻的多批相同问答只优先占一席，改过的回答和独立同文照常竞争，所有记录可找回", () => {
  const sequence = (index: number, offset = 0, answer = "已校对。") => [
    { ...session("edition"+index+"#0", offset, offset+540, "[我] 校对新目录。\n\n[AI] 已排好版。"), source: "claude_code.session" },
    { ...session("edition"+index+"#1", offset+600, offset+1200, "[我] 再校对价格。\n\n[AI] " + answer), source: "claude_code.session" },
  ];
  const copies = Array.from({length: 10}, (_, i) => sequence(i)).flat();
  const changed = sequence(11,0,"价格不对，暂缓印刷。"), later = sequence(12,3000);
  const other = Array.from({length:47}, (_,i) => session("topic"+i, 5100+i*480, 5300+i*480, "[我] 第"+i+"场演出已结束。"));
  const all = [...copies,...changed,...later,...other];
  seeded(all, [], db => {
    const plan = reviewPlan(db, base, end);
    expect(plan.segments).toHaveLength(50);
    const kept = plan.segments.flatMap(s => recordsOf(s.records));
    for (const segment of plan.segments) {
      const owned = new Set(recordsOf(segment.records));
      expect(segment.evidence.every(e => owned.has(e.reference.id))).toBe(true);
    }
    expect(kept.filter(id => recordsOf(copies).includes(id))).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining(recordsOf([...changed,...later,...other])));
    expect(new Set([...kept,...plan.omittedRecordIds])).toEqual(new Set(recordsOf(all)));
    expect(dayDrafts(db,base,end,{covered:new Set()}).length).toBe(59);
  });
});

test("候选和正文满额时，用户撤回并确认已执行的决定不会被长任务挤掉", () => {
  const longer = Array.from({ length: 51 }, (_, i) =>
    session("hall-" + i, i * 600, i * 600 + 450, "[我] 核对第" + i + "展厅。\n\n[AI] 已完成布展。"));
  const removed = session("sign", 32000, 32124, "[我] 去掉北门指示牌。\n\n[AI] 已去掉北门指示牌，保留南门。");
  const pending = session("souvenir", 34000, 34124, "[我] 去掉附赠品。\n\n[AI] 需要先确定数量。");
  seeded([...longer, removed, pending], [], db => {
    const { segments } = reviewPlan(db, base, end);
    expect(segments.map(s => s.id)).toContain(removed.id);
    expect(segments.map(s => s.id)).not.toContain(pending.id);
    const items = segments.map(s => ({
      activity: s.key, title: s.evidence.at(-1)!.text, description: s.evidence.at(-1)!.text,
      refs: [s.key + ":r2"],
    }));
    const result = composeReview(segments, { highlight: null, items }, end, at(36000), [], []);
    expect(result.items).toHaveLength(30);
    expect(result.items.map(item => item.id)).toContain(removed.id);
  });
});

test("短请求和对应答复已分属不同事项，跨目录时不借另一并行会话的项目，人工指定仍保留", () => {
  const jobs = [
    { ...session("books#1",0,0,"[我] 其它要我确认的地方处理好了吗？"), context: { repo: "/lab/forms" } },
    { ...session("labels#1",60,60,"[我] 按前面的方案改吧。"), context: { repo: "/lab/labels" } },
    { ...session("books#2",900,900,"[AI] 展品清单已补齐数量。"), context: { repo: "/lab/forms" } },
    { ...session("labels#2",990,990,"[AI] 新的标签模板已经启用。"), context: { repo: "/lab/labels" } },
  ];
  seeded(jobs,["show","show","sheets","show"],db => {
    const store = new DistillStore(db);
    store.upsertProject({ id:"labels",name:"展签",keys:{repos:["/lab/labels"],hosts:[],chats:[]} });
    store.upsertThread({ id:"show",title:"展签排版",status:"active",project_id:"labels" });
    const plan = () => reviewPlan(db,base,end).segments.map(s => [s.activity.projectId,recordsOf(s.records)]);
    expect(plan()).toEqual([[null,[jobs[0]!.id,jobs[2]!.id]],["labels",[jobs[1]!.id,jobs[3]!.id]]]);
    store.assign("f0","show","user",1);
    expect(plan()[0]![0]).toBe("labels");
  });
});

test("从未登记的目录发出明确任务，保留原项目，只有没给出目标的跟进才不猜", () => {
  const messages = ["入口导视牌改为三行","继续","按计划完成展签的校对。"];
  const rows = messages.map((message, i) => ({
    ...session("dir-" + i, i*600, i*600, "[我] " + message), context: { cwd: "/elsewhere" },
  }));
  seeded(rows, ["show","show","show"], db => {
    const store = new DistillStore(db);
    store.upsertProject({ id:"labels",name:"展签",keys:{repos:["/lab/labels"],hosts:[],chats:[]} });
    store.upsertThread({ id:"show",title:"展签排版",status:"active",project_id:"labels" });
    expect(reviewPlan(db, base, end).segments.map(s => s.activity.projectId)).toEqual(["labels",null,"labels"]);
  });
});

test.each(["matched", "elsewhere", "rejected"] as const)("单独一声继续没有项目，原会话答复与目录一致时才可在该项目下找回（%s）", mode => {
  const work = { ...session("work#0", 0, 0, "[我] 继续"), context: { cwd: "/lab/labels" } };
  const receipt = { ...session("work#1", 2100, 2100, "[AI] 展签模板已发布。"),
    context: { cwd: mode === "elsewhere" ? "/lab/other" : "/lab/labels" } };
  seeded([receipt, work], ["publish"], db => {
    const store = new DistillStore(db);
    store.upsertProject({id:"labels",name:"展签",keys:{repos:["/lab/labels"],hosts:[],chats:[]}});
    store.upsertThread({id:"publish",title:"发布模板",status:"active",project_id:"labels"});
    store.createFrame({ id:"unused", key:"session:codex.session:work", record_ids:[work.id],
      t_start_ms:base,t_end_ms:base,chars:work.body.length,private:0,status:"ignored" });
    if (mode === "rejected") db.db.prepare("INSERT INTO frame_rejections(frame_id,thread_id,at) VALUES(?,?,?)")
      .run("unused","publish",at(2300));
    const [segment] = reviewPlan(db,base,end).segments;
    expect(segment!.activity.projectId).toBe(mode === "matched" ? "labels" : null);
    expect(segment!.projectName).toBe(mode === "matched" ? "展签" : undefined);
    expect(db.db.prepare("SELECT count(*) AS n FROM assignments WHERE frame_id='unused'").get()).toEqual({n:0});
  });
});

function seeded(records: RecordV1[], threads: string[], run: (db: ReturnType<typeof setup>["db"]) => void) {
  const ctx = setup(), store = new DistillStore(ctx.db);
  try {
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    for (const id of new Set(threads)) store.upsertThread({ id, status: "active", title: "展览筹备" });
    threads.forEach((thread, i) => {
      const r = records[i]!, id = "f" + i;
      store.createFrame({ id, key: id, record_ids: [r.id], t_start_ms: Date.parse(r.t_start),
        t_end_ms: Date.parse(r.t_end ?? r.t_start), chars: r.body.length, private: 0, status: "new" });
      store.assign(id, thread, "llm", 1);
    });
    run(ctx.db);
  } finally { ctx.cleanup(); }
}

for (const delay of [1799,1800,1801,9000]) test(`AI 回复晚了 ${delay} 秒，要求和结果仍只归到发起的那件事`, () => {
  const first = session("dates#0", 0, 480, "[我] 改一下展览日期。\n\n[AI] 已经改到周三。");
  const second = session("mail#0", 240, 240, "[我] 快递改送北门。");
  const reply = session("mail#1", 240 + delay, 240 + delay, "[AI] 已将收货地址改为北门。");
  seeded([first,second,reply], ["dates","mail","mail"], db => {
    const expected = [[first.id],[second.id,reply.id]];
    const plan = reviewPlan(db, base, end);
    expect(plan.segments.map(s => recordsOf(s.records))).toEqual(expected);
    expect(plan.segments.map(s => [...new Set(s.evidence.map(e => e.reference.id))])).toEqual(expected);
    expect(plan.segments[1]!.seconds).toBeLessThanOrEqual(1800);
    expect(dayDrafts(db, base, end, { covered: new Set() }).map(d => d.record_ids)).toEqual(expected);
  });
});

test("同一事项中的并行会话互不借用回复、项目时长和原文", () => {
  const askA = session("art#0", 0, 0, "[我] 展签改蓝色。");
  const askB = session("print#0", 60, 60, "[我] 同意印刷两百份。");
  const doneA = session("art#1", 1560, 1560, "[AI] 展签颜色已更换。");
  const doneB = session("print#1", 1680, 1680, "[AI] 印刷已下单。");
  seeded([askA,askB,doneA,doneB], Array(4).fill("show"), db => {
    const segments = reviewPlan(db, base, end).segments;
    expect(segments.map(s => [s.seconds, recordsOf(s.records)])).toEqual([
      [1560, [askA.id, doneA.id]], [1620, [askB.id, doneB.id]],
    ]);
    const items = segments.map(s => ({ activity: s.key, title: "进展", description: "已办妥。",
      refs: [s.key + ":r2"], content: "result" as const }));
    expect(composeReview(segments, { items, highlight: null, omissions: [] }, end, at(3600), [], [])
      .items.map(s => s.record_ids)).toEqual([[askA.id,doneA.id],[askB.id,doneB.id]]);
  });
});

test("录音期间同时发生的多个瞬时输入各自保留，零时长不污染录音原文", () => {
  const talk = fixture({ source: "mac.audio", t_start: at(0), t_end: at(720), kind: "span",
    body: "[08:01:00] 我：请把展厅布置好。" });
  const a = session("flyer#0", 60, 60, "[我] 旧海报不再使用。");
  const b = session("stage#0", 60, 60, "[我] 现场选用红色背景。");
  const late = session("other#0", 90, 90, "[AI] 另外一座展馆完成了清洁。");
  seeded([talk,a,b,late], [], db => {
    const {segments} = reviewPlan(db, base, end);
    expect(segments[0]!.records.map(r => r.id)).toEqual([talk.id]);
    for (const r of [a,b]) expect(segments.find(s => s.id === r.id)?.records.map(r => r.id)).toEqual([r.id]);
    expect(dayDrafts(db, base, end, { covered: new Set() }).map(d => d.record_ids)).toEqual([[talk.id],[a.id],[b.id]]);
  });
});

test("长会话里最后改口和随后的结果优先于早先方案，旧结论不能作为当前状态发布", () => {
  const steps = Array.from({ length: 9 }, (_, i) => "[我] 继续调整第 " + i + " 版。\n\n[AI] 做完了一轮。");
  steps.push("[我] 算了，旧展板方案归档吧。\n\n[AI] 展板方案已归档。","[我] 之前的海报方案也归档。\n\n[AI] 两个方案都已停止。");
  const task = session("archive", 0, 240, steps.join("\n\n"));
  const others = Array.from({ length: 29 }, (_,i) => session("demo"+i, 360+i*600, 500+i*600, "[我] 布置展台。"));
  seeded([task,...others], [], db => {
    const s = reviewPlan(db,base,end).segments[0]!;
    expect(s.evidence.map(e => e.text)).toContain("算了，旧展板方案归档吧。");
    expect(s.evidence.at(-1)?.text).toBe("两个方案都已停止。");
    const attempt = (title: string, description: string) => composePolish([s], { highlight:null, omissions:[],
      items:[{activity:s.key, title, description, content:"result", refs: s.evidence.map(e=>s.key+":"+e.key)}] });
    expect(attempt("展板继续优化","海报已归档，展板方案还在继续验证。").items).toHaveLength(0);
    expect(attempt("展板和海报归档","先调整了展板，最终两个方案都已归档。").items).toHaveLength(1);
  });
});

test("标题不能把原因待确认升级为已定位，明确限定范围的结果仍能发布", () => {
  const task = session("lighting", 0, 600, "[我] 展厅的灯还是闪。\n\n[AI] 已复现闪烁。供电问题只是推测，原因尚未证实。");
  seeded([task], [], db => {
    const s = reviewPlan(db,base,end).segments[0]!;
    const attempt = (title: string) => composePolish([s], { highlight:null, omissions:[],
      items:[{activity:s.key,title,description:"展厅闪烁已复现，原因仍待验证。",refs:["a1:r2"],content:"result"}]});
    expect(attempt("展厅灯光闪烁已定位").items).toHaveLength(0);
    expect(attempt("展厅灯光闪烁已复现").items).toHaveLength(1);
  });
});

test("模型给文件名加的反引号不留在标题和描述里", () => {
  const task = session("config", 0, 600, "[我] 把展厅配置改一下。\n\n[AI] 已改好 hall.yaml，灯光恢复正常。");
  seeded([task], [], db => {
    const s = reviewPlan(db,base,end).segments[0]!;
    const { items } = composePolish([s], { highlight:null, omissions:[],
      items:[{activity:s.key,title:"改好 `hall.yaml`",description:"改好 `hall.yaml` 后，灯光恢复正常。",refs:[s.key+":r2"],content:"result"}]});
    expect(items).toMatchObject([{ title:"改好 hall.yaml", description:"改好 hall.yaml 后，灯光恢复正常。" }]);
  });
});

test("日志只支持现象，几个可能原因未分清时标题不能宣称定位", () => {
  const task = session("pump", 0, 300, "[我] 水池怎么干了？\n\n[AI] 有水泵超时日志，暂时看不出是断电、出水管堵塞，还是水泵老化。");
  seeded([task], [], db => {
    const { evidence } = reviewPlan(db, base, end).segments[0]!;
    expect(contradictsSession(evidence, "水池缺水定位到水泵超时", "还需要检查。")).toBe(true);
    expect(contradictsSession(evidence, "水泵超时，原因待查", "")).toBe(false);
  });
});

test("满一天时，延迟返回的明确结果不能被只有过程的长会话挤掉", () => {
  const records = Array.from({length:30}, (_,i) => session("work"+i, i*600, i*600+420, "[我] 核对照明。\n\n[AI] 正在检查。"));
  const ask = session("opening#0", 20000, 20000, "[我] 发布公告吧。");
  const reply = session("opening#1", 23000, 23000, "[AI] 开馆公告已发布。");
  seeded([...records,ask,reply],[], db => {
    const plan = reviewPlan(db,base,end);
    const items = plan.segments.map(s => ({activity:s.key,title:s.id===ask.id?"开馆公告已发布":"核对照明",
      description:s.id===ask.id?"公告已发布。":"正在核对照明。",refs:[s.key+":r2"],content:"result" as const}));
    const review = composeReview(plan.segments,{items,highlight:null,omissions:[]},end,at(25000),[],[]);
    expect(review.items).toHaveLength(30);
    expect(review.items.find(s => s.id === ask.id)?.record_ids).toEqual([ask.id,reply.id]);
  });
});

test("同一分钟连写两条手记，各自显示标题，点开只见自己的原文", () => {
  const notes = ["核对展厅座位", "取回快递纸箱"].map(title => fixture({
    source: "manual.note", title, body: title + "已经完成。", t_start: at(60),
  }));
  for (const assignments of [[], ["show","show"]]) seeded(notes, assignments, db => {
    const drafts = dayDrafts(db, base, end, { covered: new Set() });
    expect(drafts.map(d => d.title).sort()).toEqual(notes.map(n => n.title).sort());
    for (const note of notes) expect(drafts.find(d => d.title === note.title)?.record_ids).toEqual([note.id]);
  });
});

test("在会话期间补写的手记有自己的标题，并且不成为会话的原文或删除对象", () => {
  const work = session("fabric", 0, 360, "[我] 整理布样。\n\n[AI] 已核对完库存。");
  const note = fixture({ source: "manual.note", title: "归还雨伞", body: "已交回前台。", t_start: at(60) });
  seeded([work, note], [], db => {
    const drafts = dayDrafts(db, base, end, { covered: new Set() });
    expect(drafts.map(d => d.record_ids)).toEqual([[work.id], [note.id]]);
    expect(drafts[1]).toMatchObject({ title: note.title, excerpt: note.body, active_seconds: 0 });
    // Nightly closing receives the IDs of segments that were already visible.
    const members = new Set(drafts.flatMap(d => d.record_ids));
    const closing = reviewPlan(db, base, end, 30, "zh", undefined, members);
    expect(closing.segments.map(s => recordsOf(s.records))).toEqual([[work.id], [note.id]]);
  });
});

test("撤回旧结论后要保留不确定性，未确认的是时间时不误伤原因", () => {
  for (const [body, headline, contradicted] of [
    ["[我] 先不要归档展板方案。\n\n[AI] 好的。", "展板方案继续优化", false],
    ["[我] 旧方案归档。\n\n[我] 取消归档，恢复推进。", "展板方案继续优化", false],
    ["[我] The board was not canceled.\n\n[AI] Understood.", "Board still in progress", false],
    ["[我] 发现灯闪了吗？\n\n[AI] 闪烁已复现，还没确认维修时间。", "展灯故障已定位", false],
    ["[我] 已经定位原因了吗？\n\n[AI] 没有，原因仍未证实。", "展灯故障已定位", true],
    ["[我] 检查灯具。\n\n[AI] 原因已经确认。\n\n[我] 上个判断不成立，原因仍待验证。", "展灯故障已定位", true],
    ["[我] 检查灯具。\n\n[AI] 原因待确认。\n\n[AI] 补测后根因已经确认。", "展灯故障已定位", false],
    ["[我] 检查灯具。\n\n[AI] 已定位到东厅，原因仍待验证。", "展灯的根因已经查明", true],
    ["[我] 检查灯具。\n\n[AI] 已定位到东厅。原因仍待验证。", "已定位到东厅", false],
    ["[我] 检查灯具。\n\n[AI] 展灯偶尔熄灭，原因还未确认。", "展灯故障已定位", true],
    ["[我] 检查灯具。\n\n[AI] 暂未确认根因。", "已查明灯光故障原因", true],
    ["[我] 检查灯具。\n\n[AI] 原因已经确认，维修时间还未确认。", "展灯故障已定位", false],
    ["[我] 旧版归档，继续优化新版。", "新版继续优化", false],
    ["[我] 再试一版，最后还是归档吧。", "展灯设计继续优化", true],
    ["[我] Check the lamp.\n\n[AI] The root cause is unconfirmed.", "Root cause identified", true],
    ["[我] Check the lamp.\n\n[AI] A wiring issue is suspected.", "Root cause not yet identified", false],
  ] as const) {
    const task = session("hall", 0, 720, body);
    seeded([task], [], db => {
      const s = reviewPlan(db, base, end).segments[0]!;
      expect(contradictsSession(s.evidence, headline, ""), body).toBe(contradicted);
    });
  }
});

test("只有继续和等待不占草稿，有结果的回复仍留下", () => {
  for (const [result, visible] of [["正在检查。", false], ["马上继续。", false],
    ["Working on it.", false], ["开馆日期已改到周三。", true]] as const) {
    const task = session("continuation", 0, 180, "[我] 继续。\n\n[AI] " + result);
    seeded([task], [], db => {
      const drafts = dayDrafts(db, base, end, { covered: new Set() });
      expect(drafts.length > 0, result).toBe(visible);
    });
  }
});
