#[cfg(windows)]
use crate::panel;
use crate::{
    change_recording_pause,
    audio::{logic::{normalize_microphone_setting, MIC_BUILTIN, MIC_SYSTEM}, AudioSnapshot, MicrophoneList},
    emit_status_changed,
    extension_sources::{self, Request},
    locale::Lang,
    quit_action, set_source_enabled_inner, sync_plugins_action,
    window::{open_window_target, Delivery, WindowTarget},
    AppState, HubState, PauseAction, StatusSnapshot,
};
use chrono::{DateTime, Local};
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};

const ID: &str = "tacit-tray";
const RECORDING: &[u8] = include_bytes!("../icons/tray-recording.png");
const PAUSED: &[u8] = include_bytes!("../icons/tray-paused.png");
const WARNING: &[u8] = include_bytes!("../icons/tray-warning.png");

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Icon {
    #[default]
    Recording,
    Paused,
    Warning,
    Summary,
}

impl Icon {
    fn select(paused: bool, attention: bool, recording: bool, summarizing: bool) -> Self {
        if paused {
            Self::Paused
        } else if attention {
            Self::Warning
        } else if recording && summarizing {
            Self::Summary
        } else {
            Self::Recording
        }
    }

    fn picture(self) -> &'static [u8] {
        match self {
            Self::Paused => PAUSED,
            Self::Warning => WARNING,
            _ => RECORDING,
        }
    }

    fn label(self, lang: Lang) -> &'static str {
        if self == Self::Summary {
            lang.pick("Tacit，正在整理…", "Tacit, Summarizing…")
        } else {
            "Tacit"
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Row {
    Text(&'static str, String, bool),
    Check(Choice),
    Microphones(String, Vec<Choice>),
    Separator,
}

#[derive(Debug, PartialEq, Eq)]
struct Choice {
    id: String,
    title: String,
    enabled: bool,
    checked: bool,
}

fn clock(date: DateTime<impl chrono::TimeZone>, lang: Lang) -> String {
    let date = date.with_timezone(&Local);
    #[cfg(windows)]
    if lang == Lang::En {
        if let Some(time) = platform::english_clock(date) {
            return time;
        }
    }
    date.format(lang.pick("%H:%M", "%-I:%M %p")).to_string()
}

fn source_title(title: &str, on: bool, running: bool, error: Option<&str>, last: Option<&str>, lang: Lang) -> String {
    if on {
        if running {
            return format!("{title}{}", lang.pick("（正在运行）", " (running)"));
        }
        if let Some(error) = error.filter(|error| !error.is_empty()) {
            return format!("{title}{}{error}", lang.pick("：", ": "));
        }
        if let Some(last) = last.and_then(|last| DateTime::parse_from_rfc3339(last).ok()) {
            let time = clock(last, lang);
            return lang.pick(&format!("{title}（{time} 运行过）"), &format!("{title} (last ran at {time})")).to_owned();
        }
    }
    title.into()
}

fn microphone_choices(list: &MicrophoneList, lang: Lang, enabled: bool) -> Vec<Choice> {
    let setting = normalize_microphone_setting(&list.setting);
    let default_title = if list.devices.iter().any(|device| device.built_in) {
        lang.pick("自带麦克风（默认）", "Built-in microphone (default)")
    } else {
        lang.pick("自动（默认）", "Automatic (default)")
    };
    let choice = |value: &str, title: &str, selectable| Choice {
        id: format!("mic:{value}"),
        title: title.into(),
        enabled: enabled && selectable,
        checked: value == setting,
    };
    let mut choices = vec![
        choice(MIC_BUILTIN, default_title, true),
        choice(MIC_SYSTEM, lang.pick("跟随系统默认", "Use system default"), true),
    ];
    choices.extend(list.devices.iter().map(|device| choice(&device.id, &device.name, true)));
    if !list.listed {
        choices.push(choice("", lang.pick("无法读取输入设备", "Couldn't read input devices"), false));
    }
    if !choices.iter().any(|item| item.checked) {
        choices.push(choice(setting, lang.pick("所选设备已断开", "Selected device disconnected"), false));
    }
    choices
}

fn audio_headline(audio: &AudioSnapshot, report: &Value, lang: Lang) -> Option<&'static str> {
    let mic = report["micReport"]["phase"] == "interrupted" || audio.mic_failure.is_some()
        || audio.mic_issue.as_deref().is_some_and(|issue| issue != "quiet");
    let sys = report["sysReport"]["phase"] == "interrupted" || audio.sys_failure.is_some();
    match (mic, sys) {
        (true, true) => Some(lang.pick("录音中断", "Recording interrupted")),
        (true, false) => Some(lang.pick("麦克风中断", "Microphone interrupted")),
        (false, true) => Some(lang.pick("系统声中断", "System audio interrupted")),
        _ => None,
    }
}

fn audio_lines(audio: &AudioSnapshot, lang: Lang, headline: Option<&str>) -> Vec<String> {
    let mut lines = Vec::new();
    if audio.mic_device.is_none() {
        lines.push(lang.pick("麦克风未录音", "Microphone is idle"));
    }
    match audio.mic_notice.as_deref() {
        Some("disconnected_using_builtin") => {
            lines.push(lang.pick("所选麦克风已断开，暂用自带麦克风。", "The selected microphone is disconnected. Using the built-in microphone for now."))
        }
        Some("disconnected") => {
            lines.push(lang.pick("所选麦克风已断开，暂时自动选择。", "The selected microphone is disconnected. Choosing one automatically for now."))
        }
        Some("no_device") => lines.push(lang.pick("找不到麦克风。", "No microphone found.")),
        _ => {}
    }
    match audio.failure.as_deref() {
        Some("model_downloading") => lines.push(lang.pick("正在下载语音模型…", "Downloading the speech model…")),
        Some("model_failed") => lines.push(lang.pick("语音模型下载失败。", "Couldn't download the speech model.")),
        Some("library_missing") => lines.push(lang.pick("录音组件缺失，请重新安装 Tacit。", "A recording component is missing. Reinstall Tacit.")),
        Some("start_blocked") => lines.push(lang.pick("连续启动失败。关闭再打开录音可重试。", "Repeated start failures. Turn recording off and on to retry.")),
        Some("storage") => lines.push(lang.pick("音频存储操作失败。", "Couldn't access audio storage.")),
        Some(_) => lines.push(
            lang.pick("录音启动失败，请检查麦克风权限和输入设备。", "Recording couldn't start. Check microphone permission and the selected input."),
        ),
        _ => {}
    };
    if audio.mic_issue.as_deref() == Some("quiet") {
        lines.push(
            lang.pick(
                "麦克风已连续 10 分钟音量很低，请检查输入设备。",
                "Microphone volume has been very low for 10 minutes. Check your input device.",
            ),
        );
    } else if audio.mic_issue.as_deref() == Some("silent") {
        lines.push(lang.pick("麦克风没有声音，请检查静音和输入设备。", "No sound from the microphone. Check mute and input selection."));
    } else if audio.mic_issue.as_deref() == Some("blocked") {
        lines.push(lang.pick("请在系统设置中允许 Tacit 使用麦克风。", "Allow Tacit to use the microphone in System Settings."));
    } else if audio.mic_failure.is_some() {
        lines.push(lang.pick("麦克风中断", "Microphone interrupted"));
    }
    if audio.sys_failure.is_some() {
        lines.push(lang.pick("系统声中断", "System audio interrupted"));
    }
    if lines.is_empty() {
        lines.extend(headline);
    }
    lines.into_iter().map(|line| format!("    {line}")).collect()
}

fn upload_rows(delivery: &Delivery, problem: Option<&str>, lang: Lang) -> Vec<Row> {
    let mut rows = Vec::new();
    let waiting = match (lang, delivery.waiting) {
        (Lang::Zh, n) => format!("{n} 条记录等待保存"),
        (Lang::En, 1) => "1 record waiting to be saved".into(),
        (Lang::En, n) => format!("{n} records waiting to be saved"),
    };
    if let Some(problem) = problem {
        let title = format!("{problem}{}{waiting}", lang.pick("，", ", "));
        rows.push(Row::Text("save-issue", title, false));
    } else if delivery.waiting > 0 {
        rows.push(Row::Text("save-issue", waiting, false));
    }
    if delivery.discarded > 0 {
        let title = match (lang, delivery.discarded) {
            (Lang::Zh, n) => format!("已丢弃 {n} 条最旧的待保存记录"),
            (Lang::En, 1) => "Discarded the oldest pending record".into(),
            (Lang::En, n) => format!("Discarded the {n} oldest pending records"),
        };
        rows.push(Row::Text("discarded", title, false));
    }
    rows
}

fn installation_warning(available: bool, lang: Lang) -> Option<Row> {
    (!available).then(|| Row::Text(
        "installation", lang.pick("安装不完整，请重新安装 Tacit", "Installation incomplete. Reinstall Tacit").into(), false,
    ))
}

fn recording_title(lang: Lang, initial: bool, paused: bool, until: Option<DateTime<chrono::Utc>>, headline: Option<&str>, enabled: bool) -> String {
    if initial {
        return lang.pick("还没开始记录", "Not recording yet").into();
    }
    if paused {
        return until.map_or_else(
            || lang.pick("已暂停", "Paused").into(),
            |date| {
                let time = clock(date, lang);
                lang.pick(&format!("已暂停到 {time}"), &format!("Paused until {time}")).into()
            },
        );
    }
    headline.unwrap_or_else(|| if enabled { lang.pick("正在记录", "Recording") } else { lang.pick("未在记录", "Not recording") }).into()
}

fn presentation(
    snap: &StatusSnapshot,
    mics: &MicrophoneList,
    lang: Lang,
    summarizing: bool,
    session_inactive: bool,
) -> (Vec<Row>, Icon) {
    let settings = &snap.settings;
    let extensions = serde_json::to_value(&snap.extension_sources).unwrap_or_default();
    let installed = extensions["items"].as_array().map(Vec::as_slice).unwrap_or_default();
    let available = extensions["available"] == true;
    let initial = snap.initial_history_choice;
    let paused = snap.paused;
    let mut sources = Vec::new();
    let mut source = |id: &str, title: &str, on, running, error, last, enabled| {
        sources.push(Row::Check(Choice {
            id: id.into(),
            title: source_title(title, on, running, error, last, lang),
            checked: on,
            enabled: !initial && enabled,
        }));
    };
    let active = !paused && !initial && !session_inactive;
    let screen_error = snap.screen_exclusions_blocked.then_some(lang.pick("无法读取排除列表", "Couldn't read exclusions"));
    source("screen", lang.pick("屏幕文字", "Screen activity"), settings.screen, false, screen_error, snap.screen.last_screen_at.as_deref(), true);
    let screen = serde_json::to_value(&snap.screen).unwrap_or_default();
    let ocr_error = if !settings.screen {
        Some(lang.pick("要先打开“屏幕文字”", "Turn on Screen activity first"))
    } else if screen["ocrLanguage"] == "none" {
        Some(lang.pick("截图识字不可用", "Screen text recognition unavailable"))
    } else {
        screen_error
    };
    source("ocr", lang.pick("截图识字", "Screen text"), settings.ocr, false, ocr_error, snap.screen.last_ocr_at.as_deref(), settings.screen);
    let report = serde_json::to_value(&snap.audio).unwrap_or_default();
    let headline = (settings.audio && !paused).then(|| audio_headline(&snap.audio, &report, lang)).flatten();
    let audio_lines = audio_lines(&snap.audio, lang, headline);
    let audio_error = if paused || !settings.audio {
        None
    } else {
        headline.or_else(|| {
            snap.audio
                .failure
                .as_ref()
                .and_then(|_| audio_lines.iter().find(|line| !line.contains(lang.pick("麦克风未录音", "Microphone is idle"))))
                .map(|line| line.trim_start())
        })
    };
    source(
        "audio",
        lang.pick("录音", "Recording"),
        settings.audio,
        active && snap.audio.state == "recording" && audio_error.is_none(),
        audio_error,
        snap.audio.last_saved_at.as_deref(),
        true,
    );
    if settings.audio && snap.audio.mic_issue.as_deref() == Some("blocked") {
        sources.push(Row::Text("mic-permission", lang.pick("    授权麦克风…", "    Grant Microphone permission…").into(), true));
    }
    sources.push(Row::Microphones(lang.pick("    麦克风", "    Microphone").into(), microphone_choices(mics, lang, !initial)));
    if settings.audio {
        for line in &audio_lines {
            sources.push(Row::Text("audio-status", line.clone(), false));
        }
    }

    let mut source = |id: &str, title: &str, on, run: &Value, error: Option<&str>| {
        sources.push(Row::Check(Choice {
            id: id.into(),
            title: source_title(title, on, run["running"] == true, error.or(run["error"].as_str()), run["lastRunAt"].as_str(), lang),
            checked: on,
            enabled: !initial,
        }));
    };
    let wechat = serde_json::to_value(&snap.wechat).unwrap_or_default();
    let wechat_error = wechat["error"].as_str().map(|error| match error {
        "recognizer_unavailable" => lang.pick("截图识字不可用", "Screen text recognition unavailable"),
        "input_bounds_unavailable" => lang.pick("找不到微信输入框", "WeChat input box unavailable"),
        _ => lang.pick("读不到微信对话", "Couldn't read WeChat conversations"),
    });
    let settings_json = serde_json::to_value(settings).unwrap_or_default();
    if settings.wechat || settings_json["wechatAdded"] == true {
        source("wechat", lang.pick("微信对话", "WeChat conversations"), settings.wechat, &wechat, wechat_error);
    }
    sources.extend(installation_warning(available, lang));
    for (id, title, on, run) in [
        ("agent-sessions", lang.pick("AI 会话", "AI sessions"), settings.agent_sessions, serde_json::to_value(&snap.agent_sessions)),
        ("browser", lang.pick("浏览器", "Browser"), settings.browser, serde_json::to_value(&snap.browser)),
    ] {
        let run = run.unwrap_or_default();
        sources.push(Row::Check(Choice {
            id: id.into(),
            title: source_title(title, on, run["running"] == true, run["error"].as_str(), run["lastRunAt"].as_str(), lang),
            checked: on,
            enabled: !initial,
        }));
    }
    for plugin in installed {
        let (Some(id), Some(name)) = (plugin["id"].as_str(), plugin["name"].as_str()) else { continue };
        let on = plugin["enabled"] == true;
        sources.push(Row::Check(Choice {
            id: id.into(),
            title: source_title(name, on, plugin["running"] == true, plugin["error"].as_str(), plugin["lastRunAt"].as_str(), lang),
            checked: on,
            enabled: !initial,
        }));
    }
    let any_enabled = sources.iter().any(|row| matches!(row, Row::Check(item) if item.checked && item.id != "ocr"));
    let title = recording_title(lang, initial, paused, snap.paused_until, headline, any_enabled);
    let mut delivery = upload_rows(&snap.delivery, snap.delivery_problem.as_deref(), lang);
    if let Some(warning) = snap.pause_save_warning {
        delivery.insert(0, Row::Text("pause-save-warning", warning.into(), false));
        delivery.insert(1, Row::Text("retry-pause-save", lang.pick("重试保存记录状态", "Retry saving recording status").into(), true));
    }
    if snap.remote.frozen && snap.remote.binding_error.is_none() {
        delivery.insert(0, Row::Text("backend", lang.pick("这台电脑的配对已失效，前往后台服务…",
            "Pairing is no longer valid. Open Background service…").into(), true));
    }
    let rows = menu_rows(lang, title, delivery, sources, initial, paused, any_enabled, available,
        crate::agent_command::recent_deletion_available(snap));
    let attention = snap.pause_save_warning.is_some() || headline.is_some()
        || audio_error.is_some() && snap.audio.failure.as_deref() != Some("model_downloading")
        || settings.screen && screen_error.is_some()
        || matches!(snap.hub, HubState::Failed { .. });
    (rows, Icon::select(paused, attention, active && any_enabled, summarizing))
}

fn menu_rows(
    lang: Lang,
    title: String,
    upload: Vec<Row>,
    sources: Vec<Row>,
    initial: bool,
    paused: bool,
    any_enabled: bool,
    available: bool,
    can_delete_recent: bool,
) -> Vec<Row> {
    let mut rows = vec![Row::Text("capture-status", title, false)];
    rows.extend(upload);
    rows.push(Row::Separator);
    if !initial && paused {
        rows.push(Row::Text("resume", lang.pick("继续记录", "Resume recording").into(), true));
    } else if !initial && any_enabled {
        rows.push(Row::Text("pause-hour", lang.pick("暂停 1 小时", "Pause for 1 hour").into(), true));
        rows.push(Row::Text("pause-tomorrow", lang.pick("暂停到明天", "Pause until tomorrow").into(), true));
    }
    if can_delete_recent {
        rows.push(Row::Text("forget", lang.pick("删除最近的记录…", "Delete recent records…").into(), true));
    }
    rows.push(Row::Text("open", lang.pick("打开 Tacit(&O)", "&Open Tacit").into(), true));
    rows.push(Row::Text("settings", lang.pick("设置", "Settings").into(), true));
    rows.push(Row::Separator);
    rows.extend(sources);
    rows.push(Row::Text("sync", lang.pick("同步 AI 会话和浏览器等来源", "Sync AI sessions, browser activity, and extensions").into(), available));
    rows.push(Row::Separator);
    rows.push(Row::Text("update", lang.pick("检查更新…", "Check for updates…").into(), true));
    rows.push(Row::Text("quit", lang.pick("退出", "Quit").into(), true));
    rows
}

type Checks = HashMap<String, CheckMenuItem<Wry>>;

fn tray_menu<M: Manager<Wry>>(app: &M, rows: &[Row]) -> tauri::Result<(Menu<Wry>, Checks)> {
    let menu = Menu::new(app)?;
    let mut checks = HashMap::new();
    let mut check = |choice: &Choice| {
        let title = choice.title.replace('&', "&&");
        let item = CheckMenuItem::with_id(app, choice.id.as_str(), title, choice.enabled, choice.checked, None::<&str>)?;
        checks.insert(choice.id.clone(), item.clone());
        Ok::<_, tauri::Error>(item)
    };
    for row in rows {
        match row {
            Row::Text(id, title, enabled) => menu.append(&MenuItem::with_id(app, *id, title, *enabled, None::<&str>)?)?,
            Row::Check(choice) => menu.append(&check(choice)?)?,
            Row::Microphones(title, choices) => {
                let submenu = Submenu::new(app, title, true)?;
                for (index, choice) in choices.iter().enumerate() {
                    if index == 2 {
                        submenu.append(&PredefinedMenuItem::separator(app)?)?;
                    }
                    submenu.append(&check(choice)?)?;
                }
                menu.append(&submenu)?;
            }
            Row::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
        }
    }
    Ok((menu, checks))
}

fn menu_action(app: &AppHandle, id: &str) {
    #[cfg(windows)]
    panel::dismiss(app);
    let checked = with_ui(|ui| {
        let checked = ui.rows.iter().find_map(|row| match row {
            Row::Check(item) if item.id == id => Some(item.checked),
            Row::Microphones(_, choices) => choices.iter().find(|choice| choice.id == id).map(|choice| choice.checked),
            _ => None,
        });
        checked.zip(ui.checks.get(id).cloned())
    })
    .flatten();
    // Windows flips the tick itself. It follows once the change went through.
    if let Some((checked, item)) = &checked {
        let _ = item.set_checked(*checked);
    }
    let state = app.state::<Arc<AppState>>();
    match id {
        "open" => open_window_target(app, Some(WindowTarget::Timeline)),
        "settings" => open_window_target(app, Some(WindowTarget::Settings)),
        "backend" => open_window_target(app, Some(WindowTarget::Backend)),
        "mic-permission" => {
            let _ = crate::audio::audio_open_microphone_settings();
        }
        "forget" => {
            let (app, state) = (app.clone(), Arc::clone(&state));
            tauri::async_runtime::spawn(async move {
                if let Some(generation) = crate::agent_command::confirm_recent_deletion(&state).await {
                    open_window_target(&app, Some(WindowTarget::RecentDeletion { generation }));
                }
            });
        }
        "update" => open_window_target(app, Some(WindowTarget::Update)),
        "pause-hour" | "pause-tomorrow" | "resume" | "retry-pause-save" => {
            let (action, button) = match id {
                "pause-hour" => (PauseAction::Hour, Some("capture.pause")),
                "pause-tomorrow" => (PauseAction::Tomorrow, Some("capture.pause")),
                "resume" => (PauseAction::Resume, Some("capture.resume")),
                _ => (PauseAction::RetrySave, None),
            };
            let (app, state) = (app.clone(), Arc::clone(&state));
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(button) = button {
                    state.uploader.journal.note_button(button);
                }
                change_recording_pause(&app, &state, action);
            });
        }
        "sync" => sync_plugins_action(app),
        "quit" => quit_action(app),
        "audio" | "screen" | "ocr" | "wechat" | "agent-sessions" | "browser" => {
            let (app, state, id) = (app.clone(), Arc::clone(&state), id.to_owned());
            tauri::async_runtime::spawn(async move {
                let settings = state.settings.read().await;
                let on = match id.as_str() {
                    "audio" => settings.audio,
                    "screen" => settings.screen,
                    "ocr" => settings.ocr,
                    "wechat" => settings.wechat,
                    "agent-sessions" => settings.agent_sessions,
                    _ => settings.browser,
                };
                drop(settings);
                if let Err(error) = set_source_enabled_inner(&app, &state, &id, !on).await {
                    eprintln!("Could not change the Tacit source: {error}");
                }
            });
        }
        id if id.starts_with("mic:") => {
            let (app, state, setting) = (app.clone(), Arc::clone(&state), id.trim_start_matches("mic:").to_owned());
            tauri::async_runtime::spawn_blocking(move || {
                if state.audio.set_microphone(&setting).is_ok() {
                    emit_status_changed(&app);
                }
            });
        }
        id if extension_sources::extension_id(id) => {
            let (app, id) = (app.clone(), id.to_owned());
            // Use the settings command so cancellation, permission journaling and status changes match.
            if let Some((checked, _)) = checked {
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<Arc<AppState>>();
                    let _ = extension_sources::extension_manage(app.clone(), state, Request::Enable { id, enabled: !checked }).await;
                });
            }
        }
        _ => {}
    }
}

struct TrayUi {
    tray: TrayIcon,
    rows: Vec<Row>,
    checks: Checks,
    pending: Option<Vec<Row>>,
    menu_open: bool,
    revision: u64,
    icon: Icon,
    label: &'static str,
    #[cfg(windows)]
    animation: platform::Animation,
}

thread_local! { static UI: RefCell<Option<TrayUi>> = const { RefCell::new(None) }; }

/// Calls into the taskbar and into menus can run the tray's own window procedure before they return. Nothing is
/// borrowed across them: take out what is needed, then call.
fn with_ui<T>(work: impl FnOnce(&mut TrayUi) -> T) -> Option<T> {
    UI.with(|ui| ui.try_borrow_mut().ok()?.as_mut().map(work))
}

fn install_pending_menu(app: &AppHandle) {
    let pending = with_ui(|ui| {
        if ui.menu_open {
            return None;
        }
        let rows = ui.pending.take()?;
        (ui.rows != rows).then(|| (ui.tray.clone(), rows))
    });
    let Some((tray, rows)) = pending.flatten() else { return };
    if let Ok((menu, checks)) = tray_menu(app, &rows) {
        if tray.set_menu(Some(menu)).is_ok() {
            with_ui(|ui| {
                ui.rows = rows;
                ui.checks = checks;
            });
        }
    }
}

pub(crate) fn setup(app: &tauri::App, lang: Lang) -> tauri::Result<()> {
    let rows = menu_rows(lang, lang.pick("还没开始记录", "Not recording yet").into(), Vec::new(), Vec::new(), true, false, false, false, false);
    let (menu, checks) = tray_menu(app, &rows)?;
    let tray = TrayIconBuilder::with_id(ID)
        .icon(Image::from_bytes(RECORDING)?)
        .tooltip("Tacit")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| menu_action(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } => {
                #[cfg(windows)]
                panel::toggle(tray.app_handle(), rect);
                #[cfg(not(windows))]
                {
                    let _ = rect;
                    open_window_target(tray.app_handle(), Some(WindowTarget::Timeline));
                }
            }
            #[cfg(windows)]
            TrayIconEvent::Click { button: MouseButton::Right, button_state, .. } => {
                panel::dismiss(tray.app_handle());
                // The menu opens when the button comes up again. Counts and times are fresh by then.
                if button_state == MouseButtonState::Down {
                    emit_status_changed(tray.app_handle());
                }
            }
            _ => {}
        })
        .build(app)?;
    #[cfg(windows)]
    panel::register(app.handle(), &tray)?;
    #[cfg(windows)]
    let animation = platform::register(&tray)?;
    UI.with_borrow_mut(|ui| {
        *ui = Some(TrayUi {
            tray,
            rows,
            checks,
            pending: None,
            menu_open: false,
            revision: 0,
            icon: Icon::Recording,
            label: "Tacit",
            #[cfg(windows)]
            animation,
        })
    });
    Ok(())
}

pub(crate) fn next_revision() -> u64 {
    static REVISION: AtomicU64 = AtomicU64::new(0);
    REVISION.fetch_add(1, Ordering::Relaxed) + 1
}

pub(crate) async fn refresh(app: &AppHandle, state: &AppState, snap: &StatusSnapshot, revision: u64) {
    let audio = Arc::clone(&state.audio);
    let Ok(mics) = tauri::async_runtime::spawn_blocking(move || audio.microphones()).await else { return };
    let lang = if snap.lang == "zh" { Lang::Zh } else { Lang::En };
    let (rows, icon) = presentation(snap, &mics, lang, state.hub.summarizing(), state.capture_shared.session_inactive.load(Ordering::Relaxed));
    let label = snap.pause_save_warning.unwrap_or_else(|| icon.label(lang));
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        let changed = with_ui(|ui| {
            if ui.revision >= revision {
                return None;
            }
            ui.revision = revision;
            ui.pending = (ui.rows != rows).then_some(rows);
            let label_changed = std::mem::replace(&mut ui.label, label) != label;
            let icon_changed = std::mem::replace(&mut ui.icon, icon) != icon;
            Some((ui.tray.clone(), label_changed, icon_changed))
        });
        let Some((tray, label_changed, icon_changed)) = changed.flatten() else { return };
        if label_changed {
            let _ = tray.set_tooltip(Some(label)); // Shell_NotifyIcon exposes this name to accessibility clients.
        }
        if icon_changed {
            #[cfg(windows)]
            platform::show(&tray, icon);
            #[cfg(not(windows))]
            set_icon(&tray, icon.picture());
        }
        install_pending_menu(&app);
    });
}

fn set_icon(tray: &TrayIcon, png: &[u8]) {
    if let Ok(icon) = Image::from_bytes(png) {
        let _ = tray.set_icon(Some(icon));
    }
}

#[cfg(any(windows, test))]
fn animation_frame(frame: usize) -> (Option<usize>, u32) {
    match frame {
        0..=19 | 21..=29 => (Some(frame), 65),
        20 => (Some(frame), 65 + 650),
        _ => (None, 500),
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::rc::Rc;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                KillTimer, PostMessageW, SetTimer, SystemParametersInfoW, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND, SPI_GETCLIENTAREAANIMATION,
                WM_APP, WM_DEVICECHANGE, WM_ENTERMENULOOP, WM_EXITMENULOOP, WM_NCDESTROY, WM_POWERBROADCAST, WM_SETTINGCHANGE, WM_TIMER,
            },
        },
    };

    const TIMER: usize = 3001;
    const APPLY_MENU: u32 = WM_APP + 301;
    const LOADING_DELAY: u32 = 350;
    const SUMMARY_FRAMES: &[u8] = include_bytes!("../icons/tray-summary.png");

    pub(super) fn english_clock(date: DateTime<Local>) -> Option<String> {
        use chrono::{Datelike, Timelike};
        use windows::{
            core::PCWSTR,
            Win32::{
                Foundation::SYSTEMTIME,
                Globalization::{GetTimeFormatEx, GetUserDefaultLocaleName, TIME_NOSECONDS},
            },
        };
        let mut locale = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(&mut locale) };
        let english = len > 1 && String::from_utf16_lossy(&locale[..len as usize - 1]).starts_with("en");
        let system = SYSTEMTIME {
            wYear: date.year().try_into().ok()?,
            wMonth: date.month() as u16,
            wDay: date.day() as u16,
            wHour: date.hour() as u16,
            wMinute: date.minute() as u16,
            ..Default::default()
        };
        let mut time = [0u16; 32];
        let len = unsafe {
            GetTimeFormatEx(
                if english { PCWSTR::null() } else { windows::core::w!("en-US") },
                TIME_NOSECONDS,
                Some(&system),
                PCWSTR::null(),
                Some(&mut time),
            )
        };
        (len > 1).then(|| String::from_utf16_lossy(&time[..len as usize - 1]))
    }

    pub(super) struct Animation {
        window: usize,
        next: usize,
        frames: Option<Rc<Image<'static>>>,
    }

    fn show_frame(tray: &TrayIcon, frames: &Image<'_>, frame: usize) {
        let size = frames.width();
        let stride = (size * size * 4) as usize;
        if let Some(rgba) = frames.rgba().get(frame * stride..(frame + 1) * stride) {
            let _ = tray.set_icon(Some(Image::new(rgba, size, size)));
        }
    }

    /// Shows the still picture. While summaries run, the lines start being written a moment later.
    pub(super) fn show(tray: &TrayIcon, icon: Icon) {
        let frames = (icon == Icon::Summary).then(|| Image::from_bytes(SUMMARY_FRAMES).ok().map(Rc::new)).flatten();
        let Some(window) = with_ui(|ui| {
            ui.animation.next = 0;
            ui.animation.frames.clone_from(&frames);
            ui.animation.window as HWND
        }) else {
            return;
        };
        unsafe {
            KillTimer(window, TIMER);
        }
        set_icon(tray, icon.picture());
        let Some(frames) = frames else { return };
        let mut animate = 0i32;
        unsafe {
            SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&mut animate as *mut i32).cast(), 0);
        }
        if animate == 0 || unsafe { SetTimer(window, TIMER, LOADING_DELAY, None) } == 0 {
            show_frame(tray, &frames, 20);
        }
    }

    fn tick(window: HWND) {
        let step = with_ui(|ui| {
            let frames = ui.animation.frames.clone()?;
            let (frame, delay) = animation_frame(ui.animation.next);
            ui.animation.next = if frame.is_some() { ui.animation.next + 1 } else { 0 };
            Some((ui.tray.clone(), frames, frame, delay))
        });
        let Some((tray, frames, frame, delay)) = step.flatten() else { return };
        match frame {
            Some(frame) => show_frame(&tray, &frames, frame),
            None => set_icon(&tray, RECORDING),
        }
        // Re-arming avoids accumulating frames in the UI queue while Windows is busy.
        unsafe {
            SetTimer(window, TIMER, delay, None);
        }
    }

    pub(super) fn register(tray: &TrayIcon) -> tauri::Result<Animation> {
        let window = tray.with_inner_tray_icon(move |inner| unsafe {
            let hwnd = inner.window_handle().cast();
            if SetWindowSubclass(hwnd, Some(notification), 2, 0) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(hwnd as usize)
        })??;
        Ok(Animation { window, next: 0, frames: None })
    }

    unsafe extern "system" fn notification(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM, subclass: usize, _: usize) -> LRESULT {
        match message {
            WM_ENTERMENULOOP => {
                with_ui(|ui| ui.menu_open = true);
            }
            WM_EXITMENULOOP => {
                // TrackPopupMenu must return before its HMENU can be replaced.
                PostMessageW(hwnd, APPLY_MENU, 0, 0);
            }
            APPLY_MENU => {
                let app = with_ui(|ui| {
                    ui.menu_open = false;
                    ui.tray.app_handle().clone()
                });
                if let Some(app) = app {
                    install_pending_menu(&app);
                }
                return 0;
            }
            WM_DEVICECHANGE => {
                if let Some(app) = with_ui(|ui| ui.tray.app_handle().clone()) {
                    emit_status_changed(&app);
                }
            }
            WM_POWERBROADCAST if matches!(w as u32, PBT_APMSUSPEND | PBT_APMRESUMEAUTOMATIC) => {
                if let Some(app) = with_ui(|ui| ui.tray.app_handle().clone()) {
                    app.state::<Arc<AppState>>().audio.sleep(w as u32 == PBT_APMSUSPEND);
                }
            }
            WM_SETTINGCHANGE => {
                // Animation effects may have been turned on or off.
                if let Some(tray) = with_ui(|ui| (ui.icon == Icon::Summary).then(|| ui.tray.clone())).flatten() {
                    show(&tray, Icon::Summary);
                }
            }
            WM_TIMER if w == TIMER => {
                tick(hwnd);
                return 0;
            }
            WM_NCDESTROY => {
                KillTimer(hwnd, TIMER);
                RemoveWindowSubclass(hwnd, Some(notification), subclass);
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, w, l)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{audio::logic::MicDevice, uploader::{Problem, UploadStatus}};

    #[test]
    fn opening_line_obeys_setup_pause_interruption_and_enabled_sources() {
        let lang = Lang::En;
        let title = |initial, paused, headline, enabled| recording_title(lang, initial, paused, None, headline, enabled);
        assert_eq!(title(true, true, Some("Microphone interrupted"), true), "Not recording yet");
        assert_eq!(title(false, true, Some("Microphone interrupted"), true), "Paused");
        assert_eq!(title(false, false, Some("Microphone interrupted"), true), "Microphone interrupted");
        assert_eq!(title(false, false, None, false), "Not recording");
        assert_eq!(title(false, false, None, true), "Recording");
        let until = Local::now().with_timezone(&chrono::Utc);
        assert_eq!(recording_title(Lang::Zh, false, true, Some(until), None, true), format!("已暂停到 {}", clock(until, Lang::Zh)));
    }

    #[test]
    fn source_rows_prefer_live_state_then_problems_and_last_run() {
        let last = "2026-01-01T10:02:00Z";
        assert_eq!(source_title("Browser", true, true, Some("Denied"), Some(last), Lang::En), "Browser (running)");
        assert_eq!(source_title("Browser", true, false, Some("Denied"), Some(last), Lang::En), "Browser: Denied");
        assert!(source_title("Browser", true, false, None, Some(last), Lang::En).starts_with("Browser (last ran at "));
        assert_eq!(source_title("Browser", false, true, Some("Denied"), Some(last), Lang::En), "Browser");
    }

    #[test]
    fn microphone_menu_keeps_the_setting_ticked_after_disconnect() {
        let mut list = MicrophoneList {
            setting: "example-input".into(),
            listed: true,
            devices: vec![MicDevice { id: "example-input".into(), name: "Example input".into(), bluetooth: false, built_in: false }],
        };
        let choices = microphone_choices(&list, Lang::En, true);
        assert_eq!(
            choices.iter().map(|item| item.title.as_str()).collect::<Vec<_>>(),
            ["Automatic (default)", "Use system default", "Example input"]
        );
        assert!(choices[2].checked && choices[2].enabled);
        list.devices.clear();
        let choices = microphone_choices(&list, Lang::En, true);
        assert_eq!(choices[2].title, "Selected device disconnected");
        assert!(choices[2].checked && !choices[2].enabled);
    }

    #[test]
    fn microphone_menu_checks_builtin_for_legacy_settings_and_names_the_available_default() {
        let mut list = MicrophoneList {
            setting: "auto".into(),
            listed: true,
            devices: vec![MicDevice { id: "array".into(), name: "Microphone array".into(), bluetooth: false, built_in: true }],
        };
        for setting in ["builtin", "auto", ""] {
            list.setting = setting.into();
            let choices = microphone_choices(&list, Lang::En, true);
            assert_eq!(choices.first().unwrap().id, "mic:builtin");
            assert_eq!(choices[0].title, "Built-in microphone (default)");
            assert!(choices[0].checked && choices[0].enabled);
            assert_eq!(choices.len(), 3);
        }
        assert_eq!(microphone_choices(&list, Lang::Zh, true)[0].title, "自带麦克风（默认）");
        list.devices[0].built_in = false;
        let choices = microphone_choices(&list, Lang::Zh, true);
        assert_eq!(choices[0].title, "自动（默认）");
        assert!(choices[0].checked);
        assert_eq!(choices.len(), 3);
    }

    #[test]
    fn tray_explains_when_a_disconnected_microphone_falls_back_to_builtin() {
        let audio = AudioSnapshot {
            mic_device: Some("Microphone array".into()),
            mic_notice: Some("disconnected_using_builtin".into()),
            ..Default::default()
        };
        assert_eq!(audio_lines(&audio, Lang::Zh, None), ["    所选麦克风已断开，暂用自带麦克风。"]);
        assert_eq!(audio_lines(&audio, Lang::En, None), [
            "    The selected microphone is disconnected. Using the built-in microphone for now.",
        ]);
    }

    #[test]
    fn missing_installation_has_the_complete_notice_in_both_languages() {
        assert_eq!(installation_warning(false, Lang::Zh), Some(Row::Text("installation", "安装不完整，请重新安装 Tacit".into(), false)));
        assert_eq!(installation_warning(false, Lang::En), Some(Row::Text("installation", "Installation incomplete. Reinstall Tacit".into(), false)));
        assert!(installation_warning(true, Lang::Zh).is_none());
    }

    #[test]
    fn save_error_precedes_losses_and_uses_records_not_batches() {
        let mut upload = UploadStatus { problem: Some(Problem::Refused(403)), waiting: 8, dropped_memory: 1, outbox_dropped: 4, ..Default::default() };
        assert_eq!(
            upload_rows(&Delivery::new(&upload, false), upload.problem_text(false, Lang::En).as_deref(), Lang::En),
            [
                Row::Text("save-issue", "Access was denied or has expired. Check your connection settings., 8 records waiting to be saved".into(), false),
                Row::Text("discarded", "Discarded the 5 oldest pending records".into(), false),
            ]
        );
        upload = UploadStatus { problem: Some(Problem::Unreachable), waiting: 2, ..Default::default() };
        assert_eq!(upload_rows(&Delivery::new(&upload, false), upload.problem_text(false, Lang::Zh).as_deref(), Lang::Zh), [Row::Text("save-issue", "连不上后台服务，2 条记录等待保存".into(), false)]);
        // While this computer's backend starts, records just wait.
        assert_eq!(upload_rows(&Delivery::new(&upload, true), None, Lang::Zh), [Row::Text("save-issue", "2 条记录等待保存".into(), false)]);
        assert!(upload_rows(&Delivery::new(&UploadStatus::default(), false), None, Lang::Zh).is_empty());
        upload = UploadStatus { outbox_quarantined: 3, waiting: 2, ..Default::default() };
        assert_eq!(upload_rows(&Delivery::new(&upload, false), upload.problem_text(false, Lang::Zh).as_deref(), Lang::Zh),
            [Row::Text("save-issue", "已隔离 3 条损坏的待发送记录。，2 条记录等待保存".into(), false)]);
    }

    #[test]
    fn menu_shows_resume_then_open_and_keeps_installed_extensions_as_toggle_rows() {
        let extension = Row::Check(Choice { id: "ext-example".into(), title: "Example extension".into(), enabled: true, checked: true });
        let rows = menu_rows(
            Lang::Zh,
            "已暂停到 12:00".into(),
            vec![Row::Text("save-issue", "2 条记录等待保存".into(), false)],
            vec![extension],
            false,
            true,
            true,
            true,
            true,
        );
        let ids: Vec<_> = rows
            .iter()
            .map(|row| match row {
                Row::Text(id, _, _) => *id,
                Row::Check(item) => item.id.as_str(),
                Row::Separator => "-",
                Row::Microphones(..) => "microphones",
            })
            .collect();
        assert_eq!(ids, ["capture-status", "save-issue", "-", "resume", "forget", "open", "settings", "-", "ext-example", "sync", "-", "update", "quit"]);
        assert!(matches!(&rows[8], Row::Check(item) if item.checked && item.enabled));
    }

    #[test]
    fn summary_icon_preserves_attention_and_follows_the_mac_cadence() {
        assert!(Icon::select(false, false, true, true) == Icon::Summary);
        assert!(Icon::select(true, false, true, true) == Icon::Paused);
        assert!(Icon::select(false, true, true, true) == Icon::Warning);
        assert!(Icon::select(false, false, false, true) == Icon::Recording);
        assert!(Icon::select(false, false, true, false) == Icon::Recording);
        assert_eq!(Icon::Summary.label(Lang::Zh), "Tacit，正在整理…");
        assert_eq!(Icon::Summary.label(Lang::En), "Tacit, Summarizing…");
        assert_eq!(animation_frame(0), (Some(0), 65));
        assert_eq!(animation_frame(20), (Some(20), 715));
        assert_eq!(animation_frame(21), (Some(21), 65));
        assert_eq!(animation_frame(29), (Some(29), 65));
        assert_eq!(animation_frame(30), (None, 500));
    }
}
