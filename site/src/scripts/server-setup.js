// Keep addresses out of URLs, storage and requests. Only validated values are
// interpolated into the Compose file and the terminal's single-use invite command.
const setup = document.getElementById("deploy");
const form = setup.querySelector("form");
const field = setup.querySelector("#deploy-address");
const zone = setup.querySelector("#deploy-zone");
const shell = setup.querySelector("select");
const hint = setup.querySelector("#deploy-hint");
const portHint = hint.textContent;
const message = setup.querySelector('[role="status"]');
const error = setup.querySelector('[role="alert"]');
const preview = setup.querySelector("[data-command]");
const invite = setup.querySelector("[data-invite]");
const template = setup.querySelector("template").content.textContent.trim();
const zh = document.documentElement.lang.startsWith("zh");
const text = (cn, en) => zh ? cn : en;

function privateAddress(input) {
  const parts = /^(?:http:\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::([1-9]\d{0,4}))?\/?$/.exec(input);
  if (!parts) return;
  const [, ip, port = "47824"] = parts;
  const octets = ip.split(".").map(Number);
  if (octets.join(".") !== ip || octets.some(n => n > 255) || +port < 1024 || +port > 65535) return;
  const [a, b] = octets;
  if (ip === "127.0.0.1" || a === 10 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return { ip, port };
}

function timeZoneValid(value) {
  // Intl alone also accepts offset strings in some browsers.
  if (value.length > 100 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}

let reset;
let revision = 0;
function refresh(report = false) {
  revision++;
  clearTimeout(reset);
  field.removeAttribute("aria-invalid");
  zone.removeAttribute("aria-invalid");
  message.textContent = error.textContent = "";
  for (const el of setup.querySelectorAll("[data-original]")) el.textContent = el.dataset.original;
  function invalid(input, reason) {
    if (report) {
      input.setAttribute("aria-invalid", "true");
      error.textContent = reason;
      input.focus();
    }
    for (const block of [preview, invite]) block.querySelector("pre code").textContent = reason;
  }
  const addr = privateAddress(field.value.trim());
  hint.textContent = addr?.ip === "127.0.0.1" ? text(
    "127.0.0.1 只能在服务器本机连接。要连接其他设备，请填服务器的局域网或 Tailscale 地址。",
    "127.0.0.1 only works on the server itself. To connect another device, enter the server’s LAN or Tailscale IP.") : portHint;
  if (!addr) return invalid(field, text(
    "请填局域网或 Tailscale 的 IPv4 地址，端口可选，范围为 1024 到 65535。",
    "Enter a LAN or Tailscale IPv4 address, optionally followed by a port from 1024 to 65535."));
  const tz = zone.value.trim();
  if (!timeZoneValid(tz)) return invalid(zone, text(
    "请填有效的时区名，如 Asia/Shanghai。", "Enter a time zone name such as Asia/Shanghai."));
  const values = {
    TACIT_VERSION: setup.dataset.version, TACIT_BIND: addr.ip, TACIT_PORT: addr.port, TACIT_TZ: tz,
    TACIT_LANGUAGE: zh ? "zh" : "en",
  };
  const yaml = template.replace(/\$\{(TACIT_\w+):-([^}]+)\}/g, (_, name, otherwise) => values[name] ?? otherwise);
  // A failed port bind can leave a networkless container even after the port
  // is free. Recreate on explicit deployment, never on invite renewal.
  const start = "docker compose -p tacit-server -f - up -d --force-recreate --wait --wait-timeout 120";
  const pair = "docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address http://" + addr.ip + ":" + addr.port;
  const code = preview.querySelector("pre code");
  if (shell.value === "ps") {
    // Keep commands together on paste and propagate failures without exiting the user's shell.
    code.textContent = "& {\n@'\n" + yaml + "\n'@ | " + start
      + "\nif (-not $?) { throw 'docker compose up failed' }\n" + pair
      + "\nif (-not $?) { throw 'Tacit pairing command failed' }\n}";
  } else {
    // Old interactive shells can corrupt a pasted multi-line here-document.
    // Single-quote each line as a literal argument. Only CSS adds visual breaks.
    const lines = yaml.split("\n").map(line => "'" + line.replaceAll("'", "'\\''") + "'");
    const parts = ["printf '%s\\n'", ...lines, "| " + start + " && " + pair];
    code.replaceChildren(...parts.map((part, index) => {
      const span = document.createElement("span");
      span.textContent = (index ? " " : "") + part;
      return span;
    }));
  }
  invite.querySelector("pre code").textContent = pair;
  return { yaml, command: code.textContent, pair, address: addr.ip + ":" + addr.port };
}

async function copy(block, label) {
  const config = refresh(true);
  const current = revision;
  if (!config) return;
  try {
    await navigator.clipboard.writeText(block === invite ? config.pair : config.command);
    if (current !== revision) return;
    label.style.minWidth = label.offsetWidth + "px";
    label.dataset.original = label.textContent;
    label.textContent = text("已复制", "Copied");
    message.textContent = text("已复制。在服务器终端运行后，5 分钟内把邀请粘贴到 Tacit 的「设置 › 设备 › 使用邀请链接」。",
      "Copied. Run it on the server, then paste the invite into Tacit under Settings › Devices › Use invite link within 5 minutes.");
    reset = setTimeout(() => { label.textContent = label.dataset.original; }, 1500);
  } catch {
    if (current !== revision) return;
    block.open = true;
    block.querySelector("pre").focus();
    document.getSelection()?.selectAllChildren(block.querySelector("pre code"));
    message.textContent = text("无法自动复制，请手动复制下方命令。", "Select the command below and copy it manually.");
  }
}

form.addEventListener("input", () => refresh());
form.addEventListener("submit", event => {
  event.preventDefault();
  copy(preview, form.querySelector('[type="submit"] span'));
});
invite.querySelector("button").addEventListener("click", event => copy(invite, event.currentTarget));
form.querySelector("[data-compose-download]").addEventListener("click", () => {
  const config = refresh(true);
  if (!config) return;
  const download = document.createElement("a");
  download.href = URL.createObjectURL(new Blob([config.yaml + "\n"], { type: "application/yaml" }));
  download.download = "tacit-server.yaml";
  download.click();
  setTimeout(() => URL.revokeObjectURL(download.href), 1000);
  invite.open = true;
  message.textContent = text(`在面板中选择刚下载的文件，核对地址 ${config.address} 后部署。启动后用下方命令生成邀请。`,
    `Select the latest download in your panel. Check ${config.address} before deploying, then run the invite command below.`);
});

zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone || text("Asia/Shanghai", "UTC");
refresh();
setup.querySelector("[data-controls]").hidden = false;
