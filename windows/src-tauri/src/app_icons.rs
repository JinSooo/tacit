// The renderer can request an exe name, never a filesystem path.
pub(crate) async fn app_icon(exe: String) -> Option<String> {
    #[cfg(windows)]
    {
        let exe = exe.to_ascii_lowercase();
        let stem = exe.strip_suffix(".exe")?;
        if stem.is_empty()
            || stem.len() > 120
            || stem.contains("..")
            || !stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b" -_.()".contains(&b))
        {
            return None;
        }
        tauri::async_runtime::spawn_blocking(move || windows::icon(&exe))
            .await
            .ok()
            .flatten()
    }
    #[cfg(not(windows))]
    {
        let _ = exe;
        None
    }
}

#[cfg(any(windows, test))]
mod candidates {
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};

    // A matching file can be an iconless launcher. Stop only after decoding an icon.
    pub(super) fn first_icon(
        paths: impl IntoIterator<Item = PathBuf>,
        mut extract: impl FnMut(&Path) -> Option<String>,
    ) -> Option<String> {
        let mut seen = HashSet::new();
        paths
            .into_iter()
            .filter(|path| path.is_absolute() && seen.insert(path.clone()) && path.is_file())
            .find_map(|path| extract(&path))
    }

    pub(super) fn known_apps(exe: &str, roots: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
        let relative = match exe {
            "weixin.exe" => r"Tencent\Weixin\Weixin.exe",
            "wechat.exe" => r"Tencent\WeChat\WeChat.exe",
            "chrome.exe" => r"Google\Chrome\Application\chrome.exe",
            "msedge.exe" => r"Microsoft\Edge\Application\msedge.exe",
            "firefox.exe" => r"Mozilla Firefox\firefox.exe",
            "brave.exe" => r"BraveSoftware\Brave-Browser\Application\brave.exe",
            "code.exe" => r"Microsoft VS Code\Code.exe",
            "zen.exe" => r"Zen Browser\zen.exe",
            "zed.exe" => r"Zed\zed.exe",
            "t3 code.exe" => r"T3 Code\T3 Code.exe",
            "t3 code (nightly).exe" => r"T3 Code (Nightly)\T3 Code (Nightly).exe",
            "claude.exe" => r"Claude\Claude.exe",
            "antigravity.exe" => r"Antigravity\Antigravity.exe",
            _ => return Vec::new(),
        };
        roots
            .into_iter()
            .flat_map(|root| [root.join(relative), root.join("Programs").join(relative)])
            .collect()
    }

    #[test]
    fn find_installed_wechat_without_a_running_process_or_registration() {
        let root = tempfile::tempdir().unwrap();
        for (exe, relative) in [
            ("weixin.exe", r"Tencent\Weixin\Weixin.exe"),
            ("wechat.exe", r"Tencent\WeChat\WeChat.exe"),
        ] {
            let file = root.path().join(relative);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"synthetic icon source").unwrap();
            let paths = known_apps(exe, [root.path().to_owned()]);
            let found = first_icon(paths, |p| (p == file).then(|| exe.to_owned()));
            assert_eq!(found.as_deref(), Some(exe));
        }
    }

    #[test]
    fn continue_after_an_installed_copy_without_an_icon() {
        let root = tempfile::tempdir().unwrap();
        let app = r"Microsoft VS Code\Code.exe";
        let old = root.path().join(app);
        let new = root.path().join("Programs").join(app);
        for path in [&old, &new] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"synthetic executable").unwrap();
        }
        let paths = known_apps("code.exe", [root.path().to_owned()]);
        let mut attempts = Vec::new();
        let icon = first_icon(paths, |path| {
            attempts.push(path.to_owned());
            (path == new).then(|| "desktop".to_owned())
        });
        assert_eq!(icon.as_deref(), Some("desktop"));
        assert_eq!(attempts, [old, new]);
    }
}

#[cfg(windows)]
mod windows {
    use super::candidates::{first_icon, known_apps};
    use base64::Engine;
    use std::collections::HashMap;
    use std::env;
    use std::ffi::{OsStr, OsString};
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Registry::*;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DestroyIcon, DrawIconEx, PrivateExtractIconsW, DI_NORMAL, HICON,
    };

    /// The largest icon on a page is 30 pixels, on a screen at 200 %.
    const SIZE: usize = 64;

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain([0]).collect()
    }

    fn registered_apps(exe: &str) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        let subkey = wide(OsStr::new(&format!(
            r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}"
        )));
        for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
            let mut buffer = [0u16; 1024];
            let mut bytes = size_of::<[u16; 1024]>() as u32;
            let result = unsafe {
                RegGetValueW(
                    root,
                    subkey.as_ptr(),
                    null(),
                    RRF_RT_REG_SZ,
                    null_mut(),
                    buffer.as_mut_ptr().cast(),
                    &mut bytes,
                )
            };
            if result == 0 {
                let end = buffer
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(buffer.len());
                paths.push(PathBuf::from(OsString::from_wide(&buffer[..end])));
            }
        }
        paths
    }

    fn running_apps(exe: &str) -> Vec<PathBuf> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Vec::new();
            }
            let mut entry: PROCESSENTRY32W = zeroed();
            entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            let mut found = Vec::new();
            let mut has_entry = Process32FirstW(snapshot, &mut entry);
            while has_entry != 0 {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&unit| unit == 0)
                    .unwrap_or(entry.szExeFile.len());
                if String::from_utf16_lossy(&entry.szExeFile[..end]).eq_ignore_ascii_case(exe) {
                    let handle =
                        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                    if !handle.is_null() {
                        let mut path = [0u16; 1024];
                        let mut len = path.len() as u32;
                        let result =
                            QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut len);
                        CloseHandle(handle);
                        if result != 0 {
                            found.push(PathBuf::from(OsString::from_wide(&path[..len as usize])));
                        }
                    }
                }
                has_entry = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
            found
        }
    }

    // Store applications do not need App Paths entries or a running process. Look up
    // only known package families for this user. A CLI on PATH may have no icon.
    fn packaged_icon(exe: &str) -> Option<String> {
        use ::windows::core::HSTRING;
        use ::windows::Management::Deployment::PackageManager;
        use ::windows::Win32::System::WinRT::{
            RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
        };
        let (family, candidates): (&str, &[&str]) = match exe {
            "codex.exe" => (
                "OpenAI.Codex_2p2nqsd0c76g0",
                &[r"app\Codex.exe", r"app\ChatGPT.exe"],
            ),
            "chatgpt.exe" => ("OpenAI.Codex_2p2nqsd0c76g0", &[r"app\ChatGPT.exe"]),
            "windowsterminal.exe" => (
                "Microsoft.WindowsTerminal_8wekyb3d8bbwe",
                &["WindowsTerminal.exe"],
            ),
            _ => return None,
        };
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.ok()?;
        let icon = (|| {
            let packages = PackageManager::new()
                .ok()?
                .FindPackagesByUserSecurityIdPackageFamilyName(&HSTRING::new(), &family.into())
                .ok()?;
            packages.First().ok()?.find_map(|package| {
                let root = PathBuf::from(package.InstalledPath().ok()?.to_os_string());
                if !root.is_absolute() {
                    return None;
                }
                candidates
                    .iter()
                    .find_map(|relative| extract(&root.join(relative)))
            })
        })();
        unsafe { RoUninitialize() };
        icon
    }

    fn lookup(exe: &str) -> Option<String> {
        if let Some(icon) = first_icon(registered_apps(exe), extract) {
            return Some(icon);
        }
        if let Some(icon) = packaged_icon(exe) {
            return Some(icon);
        }
        let paths = env::var_os("PATH").unwrap_or_default();
        let roots = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(env::var_os)
            .map(PathBuf::from);
        let installed = env::split_paths(&paths)
            .filter(|path| path.is_absolute())
            .map(|path| path.join(exe))
            .chain(known_apps(exe, roots));
        first_icon(installed, extract).or_else(|| first_icon(running_apps(exe), extract))
    }

    fn extract(path: &Path) -> Option<String> {
        let mut handle = null_mut();
        let count = unsafe {
            PrivateExtractIconsW(
                wide(path.as_os_str()).as_ptr(),
                0,
                SIZE as i32,
                SIZE as i32,
                &mut handle,
                null_mut(),
                1,
                0,
            )
        };
        if count != 1 || handle.is_null() {
            return None;
        }
        let pixels = render(handle);
        unsafe { DestroyIcon(handle) };
        let pixels = pixels?;
        let mut png = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png, SIZE as u32, SIZE as u32);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            encoder
                .write_header()
                .ok()?
                .write_image_data(&pixels)
                .ok()?;
        }
        Some(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        ))
    }

    // Paint over black and white to recover opacity for both alpha and legacy masked icons.
    fn render(icon: HICON) -> Option<Vec<u8>> {
        unsafe {
            let dc = CreateCompatibleDC(null_mut());
            if dc.is_null() {
                return None;
            }
            let mut info: BITMAPINFO = zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = SIZE as i32;
            info.bmiHeader.biHeight = -(SIZE as i32);
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                if !bitmap.is_null() {
                    DeleteObject(bitmap);
                }
                DeleteDC(dc);
                return None;
            }
            let previous = SelectObject(dc, bitmap);
            if previous.is_null() {
                DeleteObject(bitmap);
                DeleteDC(dc);
                return None;
            }
            let bits = bits.cast::<u8>();
            let len = SIZE * SIZE * 4;
            bits.write_bytes(0, len);
            let dark = DrawIconEx(
                dc,
                0,
                0,
                icon,
                SIZE as i32,
                SIZE as i32,
                0,
                null_mut(),
                DI_NORMAL,
            );
            GdiFlush();
            let black = std::slice::from_raw_parts(bits, len).to_vec();
            bits.write_bytes(255, len);
            let light = DrawIconEx(
                dc,
                0,
                0,
                icon,
                SIZE as i32,
                SIZE as i32,
                0,
                null_mut(),
                DI_NORMAL,
            );
            GdiFlush();
            let mut rgba = Vec::with_capacity(black.len());
            if dark != 0 && light != 0 {
                for (dark, light) in black
                    .chunks_exact(4)
                    .zip(std::slice::from_raw_parts(bits, len).chunks_exact(4))
                {
                    let alpha = 255 - light[1].saturating_sub(dark[1]);
                    for channel in [dark[2], dark[1], dark[0]] {
                        rgba.push(
                            (u16::from(channel) * 255 / u16::from(alpha.max(1))).min(255) as u8,
                        );
                    }
                    rgba.push(alpha);
                }
            }
            SelectObject(dc, previous);
            DeleteObject(bitmap);
            DeleteDC(dc);
            rgba.chunks_exact(4).any(|px| px[3] != 0).then_some(rgba)
        }
    }

    pub(super) fn icon(exe: &str) -> Option<String> {
        static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        let cache = CACHE.get_or_init(Mutex::default);
        if let Some(hit) = cache.lock().ok()?.get(exe).cloned() {
            return Some(hit);
        }
        let png = lookup(exe)?;
        let mut cache = cache.lock().ok()?;
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(exe.to_owned(), png.clone());
        Some(png)
    }

    #[test]
    #[ignore = "requires the Windows Store Codex/ChatGPT app"]
    fn installed_codex_icon_is_available_even_when_the_cli_has_no_icon() {
        let packaged = packaged_icon("codex.exe").expect("the registered desktop app has an icon");
        assert!(packaged.starts_with("data:image/png;base64,"));
        assert_eq!(icon("codex.exe"), Some(packaged));
    }
}
