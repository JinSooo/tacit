// Reply table for the ignored Windows desktop smoke test. The installed
// application embeds none of these responses and never starts this process.
import { fixture } from "../src/mock";
import { shiftDay, toDayKey } from "../src/dates";

const sample = fixture(new URLSearchParams({ lang: "zh", mock: "timeline" }));
const replies: Record<string, unknown> = {
  panel_audio_level: 0,
  autostart_is_enabled: false,
  visual_settings: { local: true, save: true, selected: "off", days: 30, revision: 1, models: [] },
};
for (const command of [
  "get_status",
  "settings_local",
  "calendar_week_start",
  "audio_recovery_day",
  "waiting_records",
]) {
  replies[command] = await sample(command, {});
}
const day = toDayKey();
for (const path of [
  "status",
  "projects",
  "pending",
  "records",
  "settings/security-events",
  "settings/agents",
  "settings/models",
  "settings/hub",
  "settings/general",
  "distill/requests",
  ...[-1, 0, 1].map((n) => "days/" + shiftDay(day, n)),
]) {
  const route = "/v1/" + path;
  replies[route] = await sample("hub_request", { method: "GET", path: route, query: {} });
}
console.log(JSON.stringify(replies));
