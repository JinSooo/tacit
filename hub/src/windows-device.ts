import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { base32 } from "./devices/envelope.ts";
import { publishPrivateFile } from "./file-operations.ts";

const fileOf = (dataDir: string) => join(dataDir, "windows-device.json");

export function readWindowsDevice(dataDir: string): string {
  const { device } = JSON.parse(readFileSync(fileOf(dataDir), "utf8")) ?? {};
  if (typeof device !== "string" || !/^win-[a-z2-7]{8}$/.test(device)) {
    throw new Error("Windows 设备号无效，请检查 windows-device.json");
  }
  return device;
}

/** The id this computer's own recorder uses on the local interface. A PC has its own, a Mac keeps the historical "mac". */
export function localRecorderDevice(dataDir: string): string | null {
  try { return readWindowsDevice(dataDir); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "mac" : null; }
}

export function ensureWindowsDevice(dataDir: string): string {
  try { return readWindowsDevice(dataDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const device = `win-${base32(randomBytes(5))}`;
  return publishPrivateFile(fileOf(dataDir), JSON.stringify({ device }) + "\n") ? device : readWindowsDevice(dataDir);
}
