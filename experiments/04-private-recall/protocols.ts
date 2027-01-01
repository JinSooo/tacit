// Runs real WebDAV and S3 protocol implementations over loopback, with disposable storage.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absent, loopback, randomID, withLocalState, type Store } from "./transport.ts";

export async function service<T>(provider: "s3" | "webdav", run: (store: Store) => Promise<T>) {
  const binary = Bun.which(process.env.RECALL_RCLONE || "rclone");
  if (!binary) throw Error("supply a local rclone binary via RECALL_RCLONE");
  const dir = await mkdtemp(join(tmpdir(), "tacit-protocol-"));
  const bucket = "fixtures", username = randomID().slice(0, 18), password = randomID();
  const env: Record<string, string> = { HOME: dir, TMPDIR: dir, RCLONE_CONFIG: "/dev/null", NO_PROXY: "127.0.0.1" };
  if (provider === "s3") env.RCLONE_AUTH_KEY = username + "," + password;
  else Object.assign(env, { RCLONE_USER: username, RCLONE_PASS: password });
  const args = [binary, "serve", provider, "--addr", "127.0.0.1:0", "--log-level", "INFO", dir];
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(join(dir, bucket));
    const proc = Bun.spawn(args, { env, stdout: "ignore", stderr: "pipe" });
    child = proc;
    const watchdog = setTimeout(() => proc.kill(), 10_000);
    const address = (async () => {
      let text = "";
      const log = proc.stderr.getReader();
      for (;;) {
        const { done, value } = await log.read();
        if (done) throw Error("test service did not start");
        text += new TextDecoder().decode(value);
        const url = text.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[0];
        if (url) {
          void (async () => { while (!(await log.read()).done) {} })().catch(() => {});
          return url;
        }
      }
    })();
    const endpoint = await address.finally(() => clearTimeout(watchdog));
    const target = { provider, endpoint, username, password, bucket, region: "us-east-1" };
    return await withLocalState(local => run(loopback(target, local,
      name => absent(join(dir, provider === "s3" ? bucket : "", name)))));
  } finally {
    if (child) {
      child.kill();
      await child.exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
