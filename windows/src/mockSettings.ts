import { DEFAULT_MODELS } from "../../packages/model-settings";
import { OPENAI_PRESETS, recommendedModels } from "../../packages/model-settings/openai-presets";
import type { AgentState, DistillRequest, SecurityEvent } from "./backendTypes";
import type { DeviceSettings, GeneralSettings, LanguagePreference, ModelConfig, ModelSettings, ModelTiers, RelaySettings, ServiceStatus } from "./settingsTypes";

export function createMockSettings(scenario: string, now: string) {
  let preference: LanguagePreference = "auto";
  let autostart = true;
  const invalidKey = scenario === "settings-invalid-key";
  const model: ModelConfig = {
    provider: "openai-compatible", model: "example-notebook", base_url: "https://models.example.test/v1", reasoning_effort: "medium",
  };
  const common: ModelTiers = { minute: model, hour: model, day: model };
  const models: ModelSettings = {
    tiers: scenario === "settings-split"
      ? { minute: { provider: "claude-cli", model: "haiku" }, hour: model, day: { provider: "codex-cli", model: "gpt-5" } } : common,
    keys: { anthropic: true, "openai-compatible": true },
    model_keys: [{ provider: "openai-compatible", base_url: model.base_url!, slot: "openai-compatible", set: true }],
    revision: "example-revision",
    openai_presets: OPENAI_PRESETS.map(({ request_rules: _rules, ...preset }) => ({ ...preset, alternate_models: [...preset.alternate_models] })),
    providers: [
      { id: "claude-cli", label: "Claude Code", models: DEFAULT_MODELS["claude-cli"], needs_key: false, base_url: false },
      { id: "codex-cli", label: "Codex", models: DEFAULT_MODELS["codex-cli"], needs_key: false, base_url: false },
      { id: "anthropic", label: "Anthropic API", models: DEFAULT_MODELS.anthropic, needs_key: true, base_url: true },
      { id: "openai-compatible", label: "OpenAI-compatible API", needs_key: true, base_url: true },
    ],
    config_error: null, last_failure_detail: invalidKey ? { day: "The fictional OpenAI-compatible service rejected the stored credential." } : {},
  };
  const general: GeneralSettings = {
    timeline_polish: "after_segment", daily_token_limit: null, ranges: { daily_token_limit: [1, 1_000_000_000] },
    model_usage: { days_with_usage: 6, average_daily_tokens: 7_241, average_daily_timeline_tokens: 1_879, today_tokens: 5_306 },
  };
  const tools: AgentState[] = [
    { id: "claude-code", label: "Claude Code", installed: true, connected: false },
    { id: "codex", label: "Codex", installed: true, connected: scenario !== "setup", latest_query: { at: now, ok: true, returned: true } },
    { id: "claude-desktop", label: "Claude Desktop", installed: true, connected: false },
  ];
  const mcpKeys: { id: string; name: string; created_at: string }[] = [];
  let mcpSharing = false, issuedKeys = 0;
  const otherMcp = { command: "C:\\Example\\Tacit\\runtime\\bun.exe", args: ["--config=NUL", "--no-env-file", "C:\\Example\\Tacit\\runtime\\hub\\src\\cli.ts", "mcp", "--tool", "mcp"] };
  const status: ServiceStatus = {
    listen: { host: "127.0.0.1", port: 47823 },
    hub: { started_at: now, bun: "1.4.5" },
    database: { bytes: 3_725_312 },
    records: { total: 173 },
    llm_today: { used_tokens: general.model_usage.today_tokens, token_limit: general.daily_token_limit },
    distill: {
      config_error: scenario === "setup" ? "config_error" : null,
      last_ok_at: scenario === "setup" ? null : now,
      last_error: invalidKey ? { at: now, tier: "day", error: "auth:401", recovered: false, tier_last_ok_at: null } : null,
    },
  };
  const requests: DistillRequest[] = [];
  let audioRetention = 7;
  let relay: RelaySettings = {
    mode: "off", url: null, connected: false, last_fetch_at: null, paused_until: null,
    used_bytes: null, unprocessable: 0, devices: [], usage: null, retiring: [],
  };
  const devices: DeviceSettings = {
    hub_id: "hub-sample01",
    lan: { open: false, port: 47824, addrs: ["192.168.1.20:47824"] },
    pairing: null,
    current_device_id: "win-sample01",
    devices: [
      { id: "win-sample01", name: "Example-PC", platform: "windows", paired_at: now, last_seen: now, records: 173, pending_changes: 0, role: "admin" },
    ],
  };
  const securityEvents: SecurityEvent[] = [];
  const diagnosticCases = new Map<string, object>();
  return {
    request(path: string, method: string, body: Record<string, unknown>) {
      if (path === "/v1/diagnostic-cases" && method === "POST") {
        const id = String(diagnosticCases.size + 1).padStart(26, "0");
        const to = new Date(now).valueOf(), minutes = Number(body.minutes ?? 15);
        diagnosticCases.set(id, { schema:"tacit.diagnostic.v1", id, created_at:now, category:body.category ?? "all",
          from:body.from ?? new Date(to - minutes * 60_000).toISOString(), to:body.to ?? now, expires_at:new Date(to + 30 * 86_400_000).toISOString(),
          trace_ids:[], traces:[], summary:{trace_count:0,event_count:0,truncated:false,dropped_events:0,pending_events:false,incomplete:true,failures:[]} });
        return {id};
      }
      if (path.startsWith("/v1/diagnostic-cases/") && method === "GET") return diagnosticCases.get(path.split("/").at(-1)!);
      if (path === "/v1/settings/relay") {
        if (method === "PUT") {
          relay = body.mode === "sync"
            ? { ...relay, mode: "custom", sync: true, url: String(body.url ?? "https://sync.tacit.jinso.top"), connected: true, last_fetch_at: now, usage: { day: now.slice(0, 10), requests: 3, by_kind: {}, limited_at: null, requests_before_limit: null } }
            : { ...relay, mode: "off", sync: false, url: null, connected: false, usage: null };
        }
        return relay;
      }
      if (path === "/v1/settings/relay/test" && method === "POST") {
        return { tacit_relay: 1, tacit_sync: 1, limits: { space_bytes: 50 * 1_048_576, message_bytes: 1_048_576, retention_days: 7 } };
      }
      if (path === "/v1/settings/devices") return devices;
      if (path === "/v1/settings/devices/pairing") {
        if (method === "POST") {
          const expires_at = new Date(Date.now() + 300_000).toISOString();
          devices.pairing = { expires_at, role: (body.role === "admin" ? "admin" : "view") };
          return { uri: "tacit://pair?d=mock-invite-preview", expires_at };
        }
        if (method === "DELETE") {
          devices.pairing = null;
          return { ok: true };
        }
      }
      if (path.startsWith("/v1/settings/devices/") && path.endsWith("/name") && method === "PUT") {
        const device = devices.devices.find(d => d.id === path.split("/")[4]);
        if (device && typeof body.name === "string") {
          device.name = body.name;
          return { id: device.id, name: device.name };
        }
      }
      if (path.startsWith("/v1/settings/devices/") && path.endsWith("/role") && method === "PUT") {
        const id = path.split("/")[4];
        const dev = devices.devices.find(d => d.id === id);
        if (dev && typeof body.role === "string") dev.role = body.role as DeviceSettings["devices"][number]["role"];
        return { ok: true };
      }
      if (path.startsWith("/v1/settings/devices/") && method === "DELETE") {
        const id = path.split("/")[4];
        devices.devices = devices.devices.filter(d => d.id !== id);
        return { ok: true };
      }
      if (path === "/v1/settings/security-events") return { events: securityEvents };
      if (path.startsWith("/v1/settings/security-events/") && path.endsWith("/ack") && method === "POST") {
        return { acknowledged: true };
      }
      if (path === "/v1/status") {
        status.llm_today = { used_tokens: general.model_usage.today_tokens, token_limit: general.daily_token_limit };
        return status;
      }
      if (path === "/v1/settings/models") {
        if (method === "PUT") {
          models.tiers = body.tiers as ModelTiers;
          const credentials = (body.credentials ?? {}) as Partial<Record<keyof ModelTiers, string>>;
          for (const tier of Object.keys(credentials) as (keyof ModelTiers)[]) {
            const config = models.tiers[tier];
            if (!config) continue;
            if (config.provider !== "openai-compatible" && config.provider !== "anthropic") continue;
            const address = config.base_url ?? (config.provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1");
            const key = models.model_keys!.find(key => key.provider === config.provider && key.base_url === address);
            if (key) key.set = true;
            else models.model_keys!.push({ provider: config.provider, base_url: address, set: true, slot: `model-example-${tier}` });
          }
        }
        return clone(models);
      }
      if (path === "/v1/settings/models/catalog") {
        const preset = OPENAI_PRESETS.find(item => item.id === body.preset);
        return { models: preset ? recommendedModels(preset) : [] };
      }
      if (path === "/v1/settings/models/local") return { models: ["example-local"] };
      if (path.startsWith("/v1/settings/keys/")) {
        const provider = path.split("/").at(-1) as keyof ModelSettings["keys"];
        if (provider in models.keys) models.keys[provider] = method === "PUT";
        const key = models.model_keys!.find(key => key.slot === provider);
        if (key) key.set = method === "PUT";
        if (method === "PUT" && provider === "openai-compatible") status.distill.last_error = null;
        return { provider, set: method === "PUT", deleted: method === "DELETE" };
      }
      if (path === "/v1/settings/general") {
        if (method === "PUT") Object.assign(general, body);
        return general;
      }
      if (path === "/v1/audio/settings") {
        if (method === "PUT") audioRetention = Number(body.retention_days);
        return { retention_days: audioRetention };
      }
      if (path === "/v1/audio/purge") return { purge_before: now };
      if (path === "/v1/settings/agents") return clone({ tools, other_mcp: otherMcp });
      if (path === "/v1/settings/mcp" || path.startsWith("/v1/settings/mcp/")) {
        if (method === "POST" && path.endsWith("/keys")) {
          const key = { id: String(++issuedKeys), name: String(body.name), created_at: now };
          mcpKeys.push(key);
          return { id: key.id, copied: true };
        }
        if (method === "DELETE") {
          const index = mcpKeys.findIndex(key => path.endsWith("/" + key.id));
          if (index >= 0) mcpKeys.splice(index, 1);
          if (!mcpKeys.length) mcpSharing = false;
        }
        if (method === "PUT" && path.endsWith("/sharing")) mcpSharing = !!body.enabled && !!mcpKeys.length;
        return clone({ keys: mcpKeys, url: mcpKeys.length ? "http://127.0.0.1:49155/mcp" : undefined,
          sharing: { available: true, enabled: mcpSharing, starting: false, interrupted: false,
            url: mcpSharing ? "https://orchard.example.ts.net:49155/mcp" : undefined } });
      }
      if (path.startsWith("/v1/settings/agents/") && method === "PUT") {
        const tool = tools.find(item => item.id === path.split("/").at(-1));
        if (tool) tool.connected = Boolean(body.connected);
        return clone({ tools });
      }
      if (path === "/v1/distill/requests") {
        if (method === "GET") return { requests };
        const request = { id: `summary-${requests.length + 1}`, ...body, status: "queued" } as DistillRequest;
        requests.unshift(request);
        setTimeout(() => { request.status = "done"; }, 1_000);
        return request.kind === "organize_now" ? { request, already_organizing: false, cooldown: null } : request;
      }
      if (path === "/v1/runtime/models") return { calls: [{
        id: "fictional-call", at: now, task: "day", model: model.model,
        error: invalidKey ? "auth:401" : null, ms: 932, input_tokens: 714, output_tokens: 153,
        application_state: invalidKey ? "not_applied" : "applied",
      }], next_cursor: null };
      if (path === "/v1/runtime/calls/fictional-call") return { content_state: "available", transport: "http",
        request: { sample: "Summarize the seed exchange check-in" }, response: "The label format was approved." };
      if (path === "/v1/audit") return { reads: [{
        id: "fictional-read", at: now, tool: "codex", kind: "search", args: { q: "seed exchange" }, result_ids: ["today-seed"],
      }], next_cursor: null };
      if (path === "/v1/runtime/background") return { events: [{ at: now, step: "ingest", accepted: 4 }] };
    },
    command(name: string, args: Record<string, unknown>) {
      switch (name) {
        case "settings_local": return { version: "0.1.0", port: 47823, language: preference };
        case "settings_language": preference = args.language as LanguagePreference; return;
        case "autostart_is_enabled": return autostart;
        case "autostart_set": autostart = Boolean(args.enabled); return;
        case "check_update": return { configured: scenario === "settings", currentVersion: "0.1.0", available: false, version: null };
        case "settings_test_model": return status.distill.last_error
          ? { ok: false, error: "auth:401", detail: models.last_failure_detail.day } : { ok: true, ms: 932 };
        case "settings_diagnostic": return {
          version: "0.1.0", background_service: scenario === "settings-offline" ? "background_unavailable" : "running",
          agent_sessions: { running: false, failed: false }, screen: { sent: 12, queued_batches: 0 },
        };
        case "settings_export_keys": return "Fictional key backup for interface preview only.";
        case "settings_pick_backup_destination": return "C:\\Example\\Tacit backups";
        case "settings_pick_folder": return { path: "C:\\Example\\Tacit export", option: false };
        case "settings_export_records": return;
        case "settings_import_records": return { imported: 1_284, skipped: 36, rejected: 2 };
        case "settings_create_backup": return { path: "C:\\Example\\Tacit backups\\tacit-backup-20261203-120000", records: 173, created_at: now };
        case "settings_import_history":
        case "settings_open_status": return;
        default: throw new Error(`Unknown mock command: ${name}`);
      }
    },
  };
}

export const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));
