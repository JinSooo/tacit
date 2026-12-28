import { readFileSync } from "node:fs";
import { basename } from "node:path";

type CheckSignature = (bytes: Buffer) => boolean;
type ReleaseProof = { checksum: string; verify?: CheckSignature } | { signature: string; verify: CheckSignature };

export type Download = (url: string, init: RequestInit) => Promise<Response>;

export async function sha256(stream: ReadableStream<Uint8Array>): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

/** A release URL can resolve to an earlier upload with the very same name and size.
 * Compare both public attachments before touching the mirror or the site's feeds. */
export async function verifyReleaseAsset(
  url: string, artifact: string, proof: ReleaseProof, download: Download = fetch,
): Promise<string> {
  const file = Bun.file(artifact);
  if (!file.size) throw new Error(`找不到安装包或文件为空：${artifact}`);
  // Hash exactly the bytes checked by the updater, even if a build replaces the file.
  const bytes = proof.verify && readFileSync(artifact);
  const digest = bytes ? new Bun.CryptoHasher("sha256").update(bytes).digest("hex") : await sha256(file.stream());
  const isChecksum = "checksum" in proof;
  if (isChecksum) {
    const entry = /^([0-9a-f]{64}) [ *]([^\r\n]+)\r?\n?$/i.exec(proof.checksum);
    if (entry?.[1]?.toLowerCase() !== digest || entry[2] !== basename(artifact)) {
      throw new Error(`${artifact} 与 .sha256 中的摘要或文件名不一致，请重新打包`);
    }
  }
  if (bytes && proof.verify && !proof.verify(bytes)) throw new Error(`${artifact} 与应用内更新签名不匹配，请重新打包`);
  const sidecar = isChecksum ? proof.checksum : proof.signature;
  const suffix = isChecksum ? ".sha256" : ".sig";
  const attachments = [
    { name: url, hash: digest },
    { name: url + suffix, hash: new Bun.CryptoHasher("sha256").update(sidecar).digest("hex") },
  ];
  for (const { name, hash } of attachments) {
    const response = await download(name, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`无法完整下载 GitHub Release 的 ${basename(name)}（HTTP ${response.status}）`);
    }
    if (await sha256(response.body) !== hash) {
      throw new Error(`GitHub Release 的 ${basename(name)} 与本地文件的 SHA-256 不一致`);
    }
  }
  return digest;
}
