import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// Keep one copyable line, including the independently generated recorder key when present.
// No changes to the live secret store or to the encrypted recordings are needed.
const HEADER = "# Tacit Windows 密钥备份。把下一行存进密码管理器，与数据备份分开保存。";
const AUDIO_HEADER = "# Tacit Windows 密钥备份（含录音密钥）。把下一整行存进密码管理器，与数据备份分开保存。";
// Use a secret assignment so existing capture filters also recognize a pasted line.
const PREFIX = "TACIT_WINDOWS_V1_SECRET=";
const wrappingKey = (root: Buffer) => Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "tacit-windows/audio-key-backup/v1", 32));

export function windowsBackupLines(root: Buffer, audio: Buffer | null): string[] {
  if (!audio) return [HEADER, root.toString("hex")];
  const key = wrappingKey(root);
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const sealed = Buffer.concat([nonce, cipher.update(audio), cipher.final(), cipher.getAuthTag()]);
    return [AUDIO_HEADER, PREFIX + root.toString("hex") + "." + sealed.toString("base64url")];
  } finally { key.fill(0); }
}

/** Password managers and the desktop's single-line field can flatten newlines. */
export function readWindowsBackup(input: string): { root: string; audio?: Buffer } | null {
  const text = input.trim().replace(/\s+#\s*TACIT_CUT_V1_SECRET=[A-Za-z0-9+/]+=*(?=\s|#|$)/g, "");
  const header = [HEADER, AUDIO_HEADER].find(value => text.startsWith(value));
  const line = header ? /^\s*([^\s#]+)(?=\s*#|\s*$)/.exec(text.slice(header.length))?.[1] : text;
  if (!line) return null;
  if (header !== AUDIO_HEADER && /^[0-9a-f]{64}$/i.test(line)) return { root: line };
  if (header === HEADER || !line.startsWith(PREFIX)) return null;
  const parts = /^([0-9a-f]{64})\.([a-zA-Z0-9_-]{80})$/.exec(line.slice(PREFIX.length));
  if (!parts) return null;
  const root = Buffer.from(parts[1]!, "hex");
  const sealed = Buffer.from(parts[2]!, "base64url");
  const key = wrappingKey(root);
  let plain: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    decipher.setAuthTag(sealed.subarray(-16));
    plain = decipher.update(sealed.subarray(12, -16));
    return { root: parts[1]!, audio: Buffer.concat([plain, decipher.final()]) };
  } catch {
    return null;
  } finally {
    plain?.fill(0);
    key.fill(0);
    root.fill(0);
  }
}
