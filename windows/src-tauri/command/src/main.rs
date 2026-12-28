#[cfg(any(windows, test))]
use std::ffi::OsString;

#[cfg(any(windows, test))]
fn bun_args(args: impl IntoIterator<Item = OsString>) -> impl Iterator<Item = OsString> {
    ["--config=NUL", "--no-env-file", "hub/src/cli.ts", "agent"]
        .map(OsString::from)
        .into_iter()
        .chain(args)
}

#[cfg(windows)]
mod windows {
    use super::bun_args;
    use std::ffi::OsString;
    use std::io;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};
    use std::process::Command;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetConsoleCP() -> u32;
        fn GetConsoleOutputCP() -> u32;
        fn SetConsoleCP(code_page: u32) -> i32;
        fn SetConsoleOutputCP(code_page: u32) -> i32;
        fn SetConsoleCtrlHandler(handler: extern "system" fn(u32) -> i32, add: i32) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            key: isize,
            subkey: *const u16,
            value: *const u16,
            flags: u32,
            kind: *mut u32,
            data: *mut u16,
            bytes: *mut u32,
        ) -> i32;
    }

    const UTF8: u32 = 65001;
    const HKCU: isize = 0x80000001_u32 as i32 as isize;
    const RRF_RT_REG_SZ: u32 = 2;

    extern "system" fn keep_waiting(event: u32) -> i32 {
        // Both processes receive Ctrl+C and Ctrl+Break. Let Bun handle them and return its exit code.
        i32::from(event <= 1)
    }

    struct ConsoleEncoding(u32, u32);

    impl ConsoleEncoding {
        fn utf8() -> Self {
            unsafe {
                let before = Self(GetConsoleCP(), GetConsoleOutputCP());
                SetConsoleCtrlHandler(keep_waiting, 1);
                if before.0 != 0 {
                    SetConsoleCP(UTF8);
                }
                if before.1 != 0 {
                    SetConsoleOutputCP(UTF8);
                }
                before
            }
        }
    }

    impl Drop for ConsoleEncoding {
        fn drop(&mut self) {
            unsafe {
                if self.0 != 0 && GetConsoleCP() == UTF8 {
                    SetConsoleCP(self.0);
                }
                if self.1 != 0 && GetConsoleOutputCP() == UTF8 {
                    SetConsoleOutputCP(self.1);
                }
                SetConsoleCtrlHandler(keep_waiting, 0);
            }
        }
    }

    fn bundled_runtime(file: &Path) -> Option<PathBuf> {
        let bin = file.parent()?;
        if !bin.file_name()?.to_str()?.eq_ignore_ascii_case("bin") {
            return None;
        }
        let root = bin.parent()?;
        let runtime = root.join("runtime");
        let binary = if cfg!(feature = "e2e") { "TacitE2E.exe" } else { "Tacit.exe" };
        (root.join(binary).is_file() && runtime.join("bun.exe").is_file()).then_some(runtime)
    }

    fn registered_runtime() -> Option<PathBuf> {
        let wide = |s: &str| {
            OsString::from(s)
                .encode_wide()
                .chain([0])
                .collect::<Vec<u16>>()
        };
        let product = if cfg!(feature = "e2e") {
            "TacitE2E"
        } else {
            "Tacit"
        };
        let key = wide(&format!(r"Software\{product}\Command"));
        let value = wide("InstallDir");
        // Windows paths, including their NUL terminator, fit in 32768 UTF-16 code units.
        let mut data = vec![0_u16; 32768];
        let mut bytes = (data.len() * 2) as u32;
        let result = unsafe {
            RegGetValueW(
                HKCU,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                data.as_mut_ptr(),
                &mut bytes,
            )
        };
        if result != 0 || bytes < 4 {
            return None;
        }
        let root = PathBuf::from(OsString::from_wide(&data[..bytes as usize / 2 - 1]));
        if !root.is_absolute() {
            return None;
        }
        bundled_runtime(&root.join("bin").join("tacit.exe"))
    }

    pub(super) fn run() -> io::Result<u32> {
        let exe = std::env::current_exe()?;
        let runtime = bundled_runtime(&exe)
            .or_else(registered_runtime)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Tacit is not installed."))?;
        let cwd = std::env::current_dir()?;
        let _console = ConsoleEncoding::utf8();
        // Command passes the original UTF-16 arguments to CreateProcessW with Windows CRT quoting.
        // A shell intermediary would reinterpret quotes, percent signs and empty arguments.
        let status = Command::new(runtime.join("bun.exe"))
            .current_dir(&runtime)
            .env("TACIT_CWD", cwd)
            .args(bun_args(std::env::args_os().skip(1)))
            .status()?;
        Ok(status.code().unwrap_or(1) as u32)
    }
}

#[cfg(all(windows, feature = "e2e"))]
#[path = "../../src/test_env.rs"]
mod test_env;

#[cfg(windows)]
fn main() {
    #[cfg(feature = "e2e")]
    test_env::isolate_test_build();
    match windows::run() {
        Ok(code) => std::process::exit(code as i32),
        Err(error) => {
            eprintln!("tacit: {error}");
            std::process::exit(1);
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("This launcher is for Windows.");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_without_project_configuration_and_preserves_arguments() {
        let original = ["普通话", "two words", "", r#"x\"y"#, r"C:\space here\"]
            .map(OsString::from)
            .into_iter()
            .chain([OsString::from("长".repeat(12_000))])
            .collect::<Vec<_>>();
        let args: Vec<_> = bun_args(original.clone()).collect();
        assert_eq!(
            &args[..4],
            ["--config=NUL", "--no-env-file", "hub/src/cli.ts", "agent"]
        );
        assert_eq!(&args[4..], original);
    }
}
