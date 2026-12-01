import { expect, test } from "bun:test";
import { join, win32 } from "node:path";
import { dataDirOf, hubModeOf, legacyDataDirOf } from "../src/hub-json.ts";
import { windowsSystemPath } from "../src/windows-env.ts";

test("Windows and macOS use the existing local mode value by default", () => {
  expect(hubModeOf({}, "win32")).toBe("mac");
  expect(hubModeOf({}, "darwin")).toBe("mac");
  expect(hubModeOf({}, "linux")).toBe("server");
  expect(hubModeOf({ RA_HUB_MODE: "server" }, "win32")).toBe("server");
});

test("Windows resolves the data directory from the override, LocalAppData, or the user home", () => {
  const home = win32.join("C:\\", "Users", "Example");
  const local = win32.join("D:\\", "Local Data");
  expect(dataDirOf({ RA_DATA_DIR: "override", LOCALAPPDATA: local }, "win32", home)).toBe("override");
  expect(dataDirOf({ LocalAppData: local }, "win32", home)).toBe(win32.join(local, "tacit-data"));
  expect(dataDirOf({}, "win32", home)).toBe(win32.join(home, "AppData", "Local", "tacit-data"));
  expect(dataDirOf({}, "darwin", home)).toBe(join(home, "Library", "Application Support", "tacit"));
  expect(legacyDataDirOf({ LocalAppData: local }, "win32", home)).toBe(win32.join(local, "record-anything"));
  expect(legacyDataDirOf({ RA_DATA_DIR: "override", LOCALAPPDATA: local }, "win32", home)).toBeNull();
});

test("Windows system executables resolve without searching the working directory or PATH", () => {
  expect(windowsSystemPath("reg.exe", { SYSTEMROOT: "D:\\System Folder" })).toBe("D:\\System Folder\\System32\\reg.exe");
  expect(windowsSystemPath("reg.exe", { SystemRoot: "relative" })).toBe("C:\\Windows\\System32\\reg.exe");
});
