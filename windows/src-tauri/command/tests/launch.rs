#![cfg(windows)]

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn launcher_preserves_utf16_arguments_and_utf8_streams_through_create_process() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = Fixture(std::env::temp_dir().join(format!("Tacit launcher {stamp}")));
    let install = dir.0.join("安装 folder");
    let bin = install.join("bin");
    let runtime = install.join("runtime");
    let caller = dir.0.join("调用 folder");
    for folder in [&bin, &runtime, &caller] {
        fs::create_dir_all(folder).unwrap();
    }
    fs::write(install.join("Tacit.exe"), []).unwrap();
    let launcher = bin.join("tacit.exe");
    fs::copy(env!("CARGO_BIN_EXE_tacit"), &launcher).unwrap();
    let stand_in = dir.0.join("stand_in.rs");
    fs::write(
        &stand_in,
        r#"
        use std::io::Read;
        fn main() {
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            println!("{:?}", std::env::args().skip(1).collect::<Vec<_>>());
            println!("{}", std::env::current_dir().unwrap().display());
            println!("{}", std::env::var("TACIT_CWD").unwrap());
            print!("{input}");
            eprint!("错误");
            std::process::exit(23);
        }
    "#,
    )
    .unwrap();
    assert!(
        Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .arg(&stand_in)
            .arg("-o")
            .arg(runtime.join("bun.exe"))
            .status()
            .unwrap()
            .success()
    );

    let long = "长".repeat(12_000);
    let arguments = [
        "中文",
        "with spaces",
        "",
        r#"two\\\"quotes""#,
        r"C:\two words\",
        &long,
    ];
    let isolated = [
        "RA_DATA_DIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
    ];
    let mut child = Command::new(launcher)
        .args(arguments)
        .current_dir(&caller)
        .env_clear()
        .envs(isolated.map(|key| (key, &dir.0)))
        .env("PATH", &caller)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all("输入文字\n".as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    let expected: Vec<_> = ["--config=NUL", "--no-env-file", "hub/src/cli.ts", "agent"]
        .into_iter()
        .chain(arguments)
        .collect();
    assert_eq!(output.status.code(), Some(23));
    assert_eq!(String::from_utf8(output.stderr).unwrap(), "错误");
    let stdout = String::from_utf8(output.stdout).unwrap();
    let mut lines = stdout.lines();
    assert_eq!(lines.next(), Some(format!("{expected:?}").as_str()));
    assert_eq!(PathBuf::from(lines.next().unwrap()), runtime);
    assert_eq!(PathBuf::from(lines.next().unwrap()), caller);
    assert_eq!(lines.next(), Some("输入文字"));
}
