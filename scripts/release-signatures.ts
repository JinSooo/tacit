// Verify with the public keys shipped to the updater. No signing credentials are
// needed on the machine preparing the site, and no installer code is executed.
import { createHash, createPublicKey, verify } from "node:crypto";
import { installerName, tauriInstallerName } from "./windows-release.ts";

function decode(value: string): Buffer {
  const data = Buffer.from(value, "base64");
  if (data.toString("base64") !== value) throw new Error("更新签名或公钥的 Base64 格式不正确");
  return data;
}

function ed25519(bytes: Buffer) {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") }, format: "jwk" });
}

export function verifySparkleUpdate(dmg: Buffer, publicKey: string, signature: string): boolean {
  const key = decode(publicKey);
  const sig = decode(signature);
  return key.length === 32 && sig.length === 64 && verify(null, dmg, ed25519(key), sig);
}

/** Tauri's signer wraps a prehashed minisign file in Base64. Check both the
 * installer and its trusted comment, as minisign-verify in the client does. */
export function verifyTauriUpdate(installer: Buffer, publicKey: string, signature: string, version: string): boolean {
  const [, keyLine] = decode(publicKey).toString("utf8").split(/\r?\n/);
  const [, sigLine, comment, globalLine] = decode(signature).toString("utf8").split(/\r?\n/);
  const prefix = "trusted comment: ";
  if (!keyLine || !sigLine || !comment?.startsWith(prefix) || !globalLine) return false;

  // Each packet starts with a two-byte algorithm and an eight-byte key ID.
  const key = decode(keyLine);
  const packet = decode(sigLine);
  const global = decode(globalLine);
  if (key.length !== 42 || packet.length !== 74 || global.length !== 64 ||
      key.toString("latin1", 0, 2) !== "Ed" || packet.toString("latin1", 0, 2) !== "ED" ||
      !key.subarray(2, 10).equals(packet.subarray(2, 10))) return false;
  const verifier = ed25519(key.subarray(10));
  const sig = packet.subarray(10);
  const payload = createHash("blake2b512").update(installer).digest();
  const trusted = comment.slice(prefix.length);
  const metadata = Buffer.concat([sig, Buffer.from(trusted)]);
  if (!verify(null, payload, verifier, sig) || !verify(null, metadata, verifier, global)) return false;

  // The release build signs Tauri's original name before copying to the public
  // filename. An installer signed separately already carries the public name.
  const fields = trusted.split("\t");
  const files = fields.filter(value => value.startsWith("file:"));
  const versions = fields.filter(value => value.startsWith("version:"));
  return files.length === 1 && [installerName(version), tauriInstallerName(version)].includes(files[0]!.slice(5))
    && versions.every(value => value === `version:${version}`);
}
