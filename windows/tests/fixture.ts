import type { Transport } from "../src/bridge";
import { fixture } from "../src/mock";

type Handler = (value: Record<string, unknown>) => unknown;
export function testHost(scenario = "timeline", changes: Record<string, Handler> = {}) {
  const mock = fixture(new URLSearchParams({ lang: "zh", mock: scenario }));
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  const commands: string[] = [];
  const transport: Transport = {
    async call<T>(_name: string, data: unknown): Promise<T> {
      const { command, args = {} } = data as { command: string; args?: Record<string, unknown> };
      commands.push(command);
      if (Object.hasOwn(changes, command)) return (await changes[command](args)) as T;
      switch (command) {
        case "take_window_target":
        case "take_agent_link":
        case "wechat_import_next":
        case "app_icon":
        case "panel_cached_reads":
        case "reads_shown":
        case "calendar_week_start":
        case "update_notice":
          return null as T;
        case "set_theme":
        case "set_reader_title":
        case "withdrawn":
        case "diagnostic_button":
        case "panel_invalidate_reads":
        case "note_page_reload":
        case "panel_fit":
        case "panel_dismiss":
        case "panel_open_target":
          return undefined as T;
        case "panel_audio_level":
          return 0 as T;
        default:
          return (await mock(command, args)) as T;
      }
    },
    on<T>(name: string, callback: (data: T) => void) {
      const receive = (value: unknown) => callback(value as T);
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set);
      set.add(receive);
      return () => {
        set.delete(receive);
      };
    },
  };
  const send = (name: string, value: unknown) => {
    handlers.get(name)?.forEach((receive) => receive(value));
  };
  return { transport, commands, send };
}
