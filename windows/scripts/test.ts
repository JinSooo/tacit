// Run domain and protocol tests in Bun. NSH exercises components with
// synthetic host replies and a separate engine per test.
function run(...args: string[]) {
  const child = Bun.spawnSync([process.execPath, ...args], {
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  if (!child.success) process.exit(child.exitCode || 1);
}

run("test", "--parallel=6", "src");
run("scripts/nsh.ts", "test", "tests", ...process.argv.slice(2));
