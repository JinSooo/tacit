import {expect,test} from "bun:test";
import {mkdtempSync,rmSync,openSync,closeSync,writeSync,readFileSync,statSync,symlinkSync,writeFileSync,mkdirSync,chmodSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {appendLog,rotateLog,startLogRetention} from "../src/log-retention.ts";

test("轮转限制活动日志和两份副本，已有 append fd 继续写入，拒绝链接",()=>{
  const dir=mkdtempSync(join(tmpdir(),"ra-log-")),file=join(dir,"test.log");
  const fd=openSync(file,"a",0o600);
  try {
    for (const text of ["11111111","22222222","33333333"]) {writeSync(fd,text);expect(rotateLog(file,8)).toBe(true);}
    writeSync(fd,"new"); expect(readFileSync(file,"utf8")).toBe("new");
    expect(readFileSync(file+".1","utf8")).toBe("33333333");expect(readFileSync(file+".2","utf8")).toBe("22222222");
    if (process.platform !== "win32") expect(statSync(file+".1").mode&0o777).toBe(0o600);
    expect(rotateLog(file,8)).toBe(false);
    const other=join(dir,"other");writeFileSync(other,"keep");symlinkSync(other,join(dir,"link"));
    expect(()=>rotateLog(join(dir,"link"),1)).toThrow();expect(readFileSync(other,"utf8")).toBe("keep");
  } finally {closeSync(fd);rmSync(dir,{recursive:true,force:true});}
});

test("后台启动时轮转达到 5 MiB 的 setup.log，并收紧活动文件和副本权限", () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-log-"));
  let stop: (() => void) | undefined;
  try {
    const logs = join(dir, "logs"), file = join(logs, "setup.log");
    mkdirSync(logs);
    const content = Buffer.alloc(5 * 1024 * 1024, "a");
    writeFileSync(file, content);
    chmodSync(file, 0o644);
    stop = startLogRetention(dir);
    expect(statSync(file).size).toBe(0);
    expect(readFileSync(file + ".1")).toEqual(content);
    if (process.platform !== "win32") for (const path of [file, file + ".1"]) expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally { stop?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("后台自己写的日志逐行追加，轮转后接着写，不跟随链接，写不进去时不报错", () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-log-")), file = join(dir, "logs", "distill.log");
  try {
    appendLog(dir, "distill", '{"code":"one"}');
    appendLog(dir, "distill", '{"code":"two"}');
    expect(readFileSync(file, "utf8")).toBe('{"code":"one"}\n{"code":"two"}\n');
    expect(rotateLog(file, 8)).toBe(true);
    appendLog(dir, "distill", '{"code":"three"}');
    expect(readFileSync(file, "utf8")).toBe('{"code":"three"}\n');
    const other = join(dir, "other");
    writeFileSync(other, "keep");
    symlinkSync(other, join(dir, "logs", "hub.log"));
    appendLog(dir, "hub", '{"code":"four"}');
    expect(readFileSync(other, "utf8")).toBe("keep");
    appendLog(other, "hub", '{"code":"five"}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
