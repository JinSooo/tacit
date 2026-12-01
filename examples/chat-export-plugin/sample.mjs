// Print fictional messages with current timestamps to exercise the first-run lookback.
const now = Date.now();
const chat = { chat_id: "moon-garden", chat: "月球菜园", group: 1 };
const midnight = new Date(now).setHours(0, 0, 0, 0);
const minutesAgo = (minutes) => new Date(Math.max(midnight, now - minutes * 60_000)).toISOString();
const initial = [
  { message_id: "m1", sender: "小陶", from_me: 0, time: minutesAgo(5), text: "月兔号温室周五开门，门牌写着蓝莓探针。" },
  { message_id: "m2", sender: "阿禾", from_me: 1, time: minutesAgo(3), text: "我带三包种子。\n请把最上面的空花盆留给我。" },
];
const appended = [
  { message_id: "m3", sender: "小陶", from_me: 0, time: minutesAgo(1), text: "蓝莓探针测试完成，空花盆已经留好了。" },
];

for (const message of process.argv.includes("--append") ? appended : initial) {
  console.log(JSON.stringify({ ...chat, ...message }));
}
