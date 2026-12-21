import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

// Keep the existing v1 point format. Each purpose has a separate subkey.
const subkey = (key: string, purpose: string) => createHmac("sha256", key).update("tacit-incremental/" + purpose).digest();

export function seal(value: unknown, key: string, purpose: string, aad: string): string {
  const plain = Buffer.from(JSON.stringify(value));
  try { return sealBytes(plain, key, purpose, aad).toString("base64"); }
  finally { plain.fill(0); }
}

export function sealBytes(plain: Buffer, key: string, purpose: string, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(key, purpose), nonce);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function unseal(value: string, key: string, purpose: string, aad: string): unknown {
  let body: Buffer | undefined;
  try {
    const encrypted = Buffer.from(value, "base64");
    if (encrypted.toString("base64") !== value) throw new Error();
    body = openBytes(encrypted, subkey(key, purpose), aad);
    return JSON.parse(body.toString("utf8"));
  } catch { throw Object.assign(new Error("backup_file_changed"), { code: "backup_file_changed" }); }
  finally { body?.fill(0); }
}

export function unsealBytes(value: Buffer, key: string, purpose: string, aad: string): Buffer {
  return openBytes(value, subkey(key, purpose), aad);
}

export function openBytes(encrypted: Buffer, key: Buffer, aad: string): Buffer {
  let body: Buffer | undefined;
  try {
    if (encrypted.length < 28) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(encrypted.subarray(-16));
    body = cipher.update(encrypted.subarray(12, -16));
    const tail = cipher.final();
    return tail.length ? Buffer.concat([body, tail]) : body;
  } catch {
    body?.fill(0);
    throw Object.assign(new Error("backup_file_changed"), { code: "backup_file_changed" });
  }
}
