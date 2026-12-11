const now = Date.now();
const midnight = new Date(now).setHours(0, 0, 0, 0);
const minutesAgo = minutes => new Date(Math.max(midnight, now - minutes * 60_000)).toISOString();
const session = {
  session_id: "moon-garden",
  title: "月球温室种植计划",
  cwd: process.platform === "win32" ? "C:/fictional/moon-garden" : "/fictional/moon-garden",
};
const initial = {
  batch_id: "b1", t_start: minutesAgo(14), t_end: minutesAgo(8),
  messages: [
    { role: "user", text: "温室入口统一使用蓝莓探针，先更新种植计划。" },
    { role: "assistant", text: "已更新种植计划，蓝莓探针会在开门前完成自检。" },
  ],
};
const appended = {
  batch_id: "b2", t_start: minutesAgo(6), t_end: minutesAgo(1),
  messages: [
    { role: "user", text: "门牌改用白色，晚上也能看清楚。" },
    { role: "assistant", text: "已把门牌改成白色，夜间试读通过。" },
  ],
};

console.log(JSON.stringify({ ...session, ...(process.argv.includes("--append") ? appended : initial) }));
