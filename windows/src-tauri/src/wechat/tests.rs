use super::{layout::with_pass1, names, time, *};
use chrono::{DateTime, FixedOffset, TimeZone};
use serde_json::json;

// Mac fixtures use 1053 × 770 logical points. At 100% DPI these are also OCR pixels.
const W: i32 = 1053;
const H: i32 = 770;

fn line(text: &str, left: i32, right: i32, top: i32, height: i32) -> OcrLine<'_> {
    (text, (left, top, right, top + height))
}

fn sidebar() -> Vec<OcrLine<'static>> {
    vec![
        line("Search", 98, 139, 23, 11),
        line("合成会话甲", 118, 202, 69, 15),
        line("12:38", 251, 279, 70, 10),
        line("白塔群合成预览", 118, 272, 89, 15),
        line("合成会话乙", 117, 172, 133, 15),
        line("12:18", 249, 279, 135, 11),
        line("合成会话丙", 118, 196, 219, 15),
        line("Yesterday 19:22", 202, 279, 265, 11),
        line("合成会话丁", 118, 176, 349, 15),
        line("11/03", 249, 279, 395, 11),
    ]
}

fn message(sender: Option<&str>, text: &str, shown_time: &str) -> Message {
    Message {
        sender: sender.map(str::to_owned),
        from_me: sender.is_none(),
        text: text.to_owned(),
        pass1_text: text.to_owned(),
        shown_time: shown_time.to_owned(),
    }
}

/// One recognized screen on its way to records, as the collector passes it on.
fn read_screen(
    poll: &mut super::poll::Poll,
    lines: &[layout::ReadLine<'_>],
    frame: (i32, i32, f64),
    composer_left: Option<i32>,
    now: &DateTime<FixedOffset>,
) -> Vec<crate::record::Record> {
    let view = layout::parse_with_sidebar_hint(lines, frame, composer_left, None);
    poll.records(view, "win-fixture", now)
}

#[test]
fn group_chat_splits_messages_and_skips_sidebar_quote_draft_and_image_text() {
    let mut lines = sidebar();
    lines.extend([
        line("合成项目群（19）", 304, 502, 19, 18),
        line("合成甲", 360, 409, 52, 14),
        line("上面这条在第一个时间分隔之前", 370, 523, 78, 15),
        line("17:00", 652, 686, 210, 14),
        line("合成乙", 358, 384, 246, 14),
        line("第一行", 370, 473, 277, 15),
        line("第二行", 370, 470, 296, 15),
        line("合成甲", 357, 395, 404, 16),
        line("工具栏收起后和菜单栏融合", 370, 450, 435, 15),
        line("合成乙：被引用的内容", 361, 537, 466, 20),
        line("我发的消息", 880, 966, 493, 17),
        line("图里的小字", 753, 923, 520, 8),
        line("输入框草稿", 306, 504, 592, 18),
        line("行", 955, 970, 625, 15),
        line("Send", 987, 1018, 731, 13),
    ]);
    let view = parse(&lines, W, H, 1.0).unwrap();
    assert_eq!(view.chat, "合成项目群");
    assert!(view.is_group);
    assert_eq!(
        view.messages,
        [
            message(Some("合成甲"), "上面这条在第一个时间分隔之前", ""),
            message(Some("合成乙"), "第一行\n第二行", "17:00"),
            message(Some("合成甲"), "工具栏收起后和菜单栏融合", "17:00"),
            message(None, "我发的消息", "17:00"),
            message(None, "行", "17:00"),
        ]
    );
    let mut builder = RecordBuilder::default();
    let records = builder.records(view, "win-test", &at(2026, 11, 10, 17, 5));
    let bodies: Vec<&str> = records.iter().map(|r| r.body.as_str()).collect();
    assert_eq!(
        bodies,
        ["第一行\n第二行", "工具栏收起后和菜单栏融合", "我发的消息", "行"]
    );
    let area = chat_area_lines(&lines, W, 1.0);
    assert!(!area.iter().any(|(text, _)| text.contains("白塔群")));
    assert!(area
        .iter()
        .any(|&(text, _)| text == "工具栏收起后和菜单栏融合"));
}

#[test]
fn direct_chat_uses_chat_name_and_wide_window_keeps_offsets() {
    let lines = [
        line("合成同事", 305, 363, 18, 18),
        line("Yesterday 15:33", 957, 1060, 115, 15),
        line("对方说的话", 372, 618, 241, 20),
        line("我回的很长一段话", 1027, 1640, 339, 18),
    ];
    let view = parse(&lines, 1728, 1084, 1.0).unwrap();
    assert_eq!(view.chat, "合成同事");
    assert!(!view.is_group);
    assert_eq!(
        view.messages,
        [
            message(Some("合成同事"), "对方说的话", "Yesterday 15:33"),
            message(None, "我回的很长一段话", "Yesterday 15:33"),
        ]
    );
}

#[test]
fn not_a_chat_view_and_fingerprint_stability() {
    assert_eq!(parse(&sidebar(), W, H, 1.0), None);
    let received = message(Some("合成乙"), "好的", "17:00");
    let mine = message(None, "好的", "17:00");
    assert_eq!(
        fingerprint("群", &received, "2026-11-10 17:00"),
        fingerprint("群", &received, "2026-11-10 17:00")
    );
    assert_ne!(
        fingerprint("群", &received, "2026-11-10 17:00"),
        fingerprint("别的群", &received, "2026-11-10 17:00")
    );
    assert_ne!(
        fingerprint("群", &received, "2026-11-10 17:00"),
        fingerprint("群", &mine, "2026-11-10 17:00")
    );
}

fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<FixedOffset> {
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .with_ymd_and_hms(year, month, day, hour, minute, 0)
        .unwrap()
}

#[test]
fn shown_time_resolves_to_dates() {
    let now = at(2026, 11, 10, 16, 0); // Tuesday
    let november = |day, hour, minute| at(2026, 11, day, hour, minute);
    for (shown, expected) in [
        ("15:33", Some(november(10, 15, 33))),
        ("昨天 15:33", Some(november(9, 15, 33))),
        ("Yesterday 12:17", Some(november(9, 12, 17))),
        ("星期日 10:00", Some(november(8, 10, 0))),
        ("11/03 09:57", Some(november(3, 9, 57))),
        ("2025/12/31 23:00", Some(at(2025, 12, 31, 23, 0))),
        ("17:30", None),
        ("02/31 10:00", None),
        ("2025/13/01 10:00", None),
        ("2025/02/29 10:00", None),
        ("2024/02/29 10:00", Some(at(2024, 2, 29, 10, 0))),
        ("11/03", None),
    ] {
        assert_eq!(time::resolve(shown, &now), expected, "{shown}");
    }
}

#[test]
fn ocr_jitter_is_treated_as_the_same_message() {
    let a = message(
        Some("合成乙"),
        "合成的一段长消息，内容大约一百字。第二行 v3.6.beta",
        "11:11",
    );
    let b = message(
        Some("合成乙"),
        "合成的一段长消息，内容大约一百字第二行 v3.6.beta",
        "11:11",
    );
    assert_eq!(
        fingerprint("群", &a, "2026-11-10 11:11"),
        fingerprint("群", &b, "2026-11-10 11:11")
    );
    let long = "合成文字".repeat(25);
    assert!(names::same_text(&format!("{long}字"), &format!("{long}子")));
    assert!(names::same_text(&long, &format!("{long}多")));
    assert!(!names::same_text("好的", "不行"));
    assert!(!names::same_text(&long, &"别的内容".repeat(25)));
}

#[test]
fn chat_name_normalization_and_comparison() {
    for (raw, expected) in [
        (" C 合成小甲 \n", "C合成小甲"),
        ("C 合成小乙", "C合成小乙"),
        ("合 成 工程 样例", "合成工程样例"),
        ("群 123 A", "群123 A"),
        (" File   Transfer ", "File Transfer"),
        ("C合成小甲", "C合成小甲"),
    ] {
        assert_eq!(names::normalize(raw), expected);
    }
    assert_eq!(names::key("C 合成小甲"), names::key("C合成小甲"));
    assert_eq!(names::key("File Transfer"), names::key("FileTransfer"));
}

#[test]
fn rejects_noise_without_falling_back_to_another_title() {
    for name in [
        "←品",
        "←→品",
        "●••",
        "●",
        "→群",
        "‹群",
        "›群",
        "<群",
        ">群",
        "",
        "  ",
    ] {
        assert!(!names::is_valid(name));
        let lines = [
            line(name, 304, 400, 19, 18),
            line("合成会话", 500, 600, 19, 18),
            line("正文", 370, 470, 100, 15),
        ];
        assert_eq!(parse(&lines, W, H, 1.0), None);
    }
    let chat_lines = |name| {
        [
            line(name, 304, 500, 19, 18),
            line("正文", 370, 470, 100, 15),
        ]
    };
    for name in ["File Transfer", "合成工程样例", "C合成小甲"] {
        assert!(names::is_valid(name));
        let view = parse(&chat_lines(name), W, H, 1.0).unwrap();
        assert_eq!(view.chat, name);
        assert_eq!(view.messages.len(), 1);
    }
    for name in ["図", "群"] {
        assert!(names::is_valid(name));
        assert_eq!(parse(&chat_lines(name), W, H, 1.0), None);
        let mut listed = sidebar();
        listed.extend(chat_lines(name));
        assert_eq!(parse(&listed, W, H, 1.0), None);
        listed.extend([
            line(name, 118, 140, 433, 15),
            line("12:01", 251, 279, 434, 10),
        ]);
        assert_eq!(parse(&listed, W, H, 1.0).unwrap().chat, name);
    }
    let view = parse(&[line("C 合成小甲（19）", 304, 600, 19, 18)], W, H, 1.0).unwrap();
    assert_eq!(view.chat, "C合成小甲");
    assert!(view.is_group);
}

#[test]
fn file_previews_are_not_chats() {
    for name in [
        "2026010112000000001.pdf",
        "合成小甲-简历-定稿V2-20260102（1）.pdf",
        "报告.PDF",
        "表格.xlsx",
        "归档.ZIP",
        "照片.JPEG",
        "视频.MOV",
        "文档.docx",
        "演示.pptx",
        "说明.txt",
        "归档.rar",
        "照片.png",
        "照片.jpg",
        "视频.mp4",
        "旧文档.doc",
        "旧表格.xls",
        "旧演示.ppt",
    ] {
        assert!(names::is_file_preview(name), "{name}");
        assert!(!names::is_valid(name), "{name}");
        let lines = [
            line(name, 304, 800, 19, 18),
            line("文件内容", 370, 470, 100, 15),
        ];
        assert_eq!(parse(&lines, W, H, 1.0), None, "{name}");
    }
    for name in [
        "File Transfer",
        "合成工程样例",
        "C合成小甲",
        "pdf讨论群",
        "文档.pdf讨论",
    ] {
        assert!(!names::is_file_preview(name), "{name}");
    }
}

#[test]
fn reads_main_window_and_skips_viewers() {
    for title in ["Weixin", "微信", " WeChat "] {
        assert_eq!(window_rank(title), Some(0), "{title}");
    }
    for title in [
        "Photos and Videos",
        "图片和视频",
        "图片与视频",
        "图片",
        "视频",
        "报告.pdf",
    ] {
        assert_eq!(window_rank(title), None, "{title}");
    }
    assert_eq!(window_rank("合成会话甲"), Some(1));
    let windows = ["照片.png", "合成会话甲", "Weixin"];
    let selected = |candidates: &[&'static str]| {
        candidates
            .iter()
            .copied()
            .filter_map(|title| Some((window_rank(title)?, title)))
            .min_by_key(|(rank, _)| *rank)
            .map(|(_, title)| title)
    };
    assert_eq!(selected(&windows), Some("Weixin"));
    assert_eq!(selected(&windows[..2]), Some("合成会话甲"));
}

fn direct_view(chat: &str, texts: &[&str], shown_time: &str) -> ChatView {
    ChatView {
        chat: chat.to_owned(),
        is_group: false,
        sidebar_name: false,
        messages: texts
            .iter()
            .map(|text| message(Some(chat), text, shown_time))
            .collect(),
    }
}

#[test]
fn misread_chat_names_sharing_a_message_become_one_chat() {
    let mut names = names::ChatNameResolver::default();
    let first = names.resolve(&direct_view(
        "C合成文科",
        &["展板明天上午送到", "好的"],
        "17:00",
    ));
    assert_eq!(first.0, "C合成文科");
    let misread = names.resolve(&direct_view(
        "C合戊文科",
        &["展板明天上午送到", "好的"],
        "17:00",
    ));
    assert_eq!(misread, first);
    names.resolve(&direct_view("C合成文科", &["展板明天上午送到"], "17:00"));
    assert_eq!(
        names.resolve(&direct_view("C合戊文料", &["展板明天上午送到"], "17:00")),
        first
    );
    for _ in 0..5 {
        names.resolve(&direct_view("C合戊文科", &["展板明天上午送到"], "17:00"));
    }
    assert_eq!(
        names.resolve(&direct_view("C合成文科", &["展板明天上午送到"], "17:00")),
        ("C合戊文科".to_owned(), first.1)
    );
}

#[test]
fn different_chats_are_not_merged_on_names_or_short_messages_alone() {
    let mut names = names::ChatNameResolver::default();
    let a = names.resolve(&direct_view("合成张伟群", &["收到"], "17:00"));
    let b = names.resolve(&direct_view("合成张玮群", &["收到"], "17:00"));
    assert_ne!(a.1, b.1);
    let c = names.resolve(&direct_view("合成项目甲", &["展板明天上午送到"], "17:00"));
    let d = names.resolve(&direct_view("另一个讨论组", &["展板明天上午送到"], "17:00"));
    assert_ne!(c.1, d.1);
    assert!(!names::near("図", "国"));
    assert!(!names::near("合成项目1群", "合成项目10群"));
    let e = names.resolve(&direct_view("合成甲组", &["展板明天上午送到"], ""));
    let f = names.resolve(&direct_view("合成乙组", &["展板明天上午送到"], ""));
    assert_ne!(e.1, f.1);
    assert!(names::near("AlTeam", "AITeam"));
    assert!(names::near(
        "定制开发—示例设备检测系统",
        "定制开发一示例设备检测系统"
    ));
}

#[test]
fn fingerprint_matches_swift_byte_for_byte() {
    // Generated by the original Swift implementation. The first two are the Mac test inputs.
    assert_eq!(
        fingerprint("群", &message(Some("合成乙"), "好的", "17:00"), "17:00"),
        "fp:1860cf24c211a33a4fd78407"
    );
    assert_eq!(
        fingerprint("群", &message(None, "好的", "17:00"), "17:00"),
        "fp:9ccc369922fb3b690c8fe1e1"
    );
    let unicode = message(Some("合成甲"), "e\u{301} Ⅳ! 次", "昨天 15:33");
    assert_eq!(
        fingerprint("C 合成\u{200b}组", &unicode, "昨天 15:33"),
        "fp:e17b45c6a10c10651728f9a3"
    );
}

#[test]
fn top_left_ocr_pixels_scale_with_the_image_for_dpi_and_resize() {
    let lines = [
        line("合成同事", 304, 500, 18, 18),
        line("17:00", 650, 680, 100, 14),
        line("合成正文", 370, 470, 160, 16),
        line("发出消息", 880, 966, 230, 16),
        line("［图片］", 370, 470, 340, 16),
        line("[语音]", 880, 966, 420, 16),
        line("底部草稿", 370, 470, 725, 16),
        line("发送", 987, 1018, 731, 13),
    ];
    let view = parse(&lines, W, H, 1.0).unwrap();
    assert_eq!(
        view.messages,
        [
            message(Some("合成同事"), "合成正文", "17:00"),
            message(None, "发出消息", "17:00")
        ]
    );
    for scale in [0.5_f64, 1.25, 2.0] {
        let px = |point| (f64::from(point) * scale).round() as i32;
        let scaled: Vec<_> = lines
            .iter()
            .map(|&(text, (left, y, right, bottom))| {
                (text, (px(left), px(y), px(right), px(bottom)))
            })
            .collect();
        assert_eq!(parse(&scaled, px(W), px(H), scale), Some(view.clone()));
    }
}

#[test]
fn unresolved_chat_times_wait_for_a_complete_separator() {
    let now = at(2026, 4, 8, 9, 0);
    let mut builder = RecordBuilder::default();
    for label in ["16:40", "", "04/07"] {
        assert!(builder.records(direct_view("示例同事", &["样品已送达"], label), "win-test", &now).is_empty());
    }
    let old = direct_view("示例同事", &["样品已送达"], "Yesterday 16:40");
    let recovered = builder.records(old.clone(), "win-test", &now);
    assert_eq!(recovered.len(), 1);
    assert_eq!(DateTime::parse_from_rfc3339(&recovered[0].t_start).unwrap(), at(2026, 4, 7, 16, 40));
    assert!(builder.records(old, "win-test", &now).is_empty());
}

#[test]
fn records_follow_windows_contract_and_redact_secrets() {
    let now = at(2026, 11, 10, 18, 0);
    let mut builder = RecordBuilder::default();
    let records = builder.records(
        ChatView {
            chat: "合成项目群".into(),
            is_group: true,
            sidebar_name: false,
            messages: vec![
                message(None, "我发的消息", "17:00"),
                message(Some("合成甲"), "密码: Abc123!xyz", "17:20"),
            ],
        },
        "win-abcdefgh",
        &now,
    );
    assert_eq!(records.len(), 2);
    let mine = serde_json::to_value(&records[0]).unwrap();
    assert_eq!(mine["schema"], 1);
    assert_eq!(mine["source"], "windows.wechat");
    assert_eq!(mine["kind"], "event");
    assert_eq!(mine["device"], "win-abcdefgh");
    assert_eq!(mine["title"], "微信 · 合成项目群 · 我");
    assert_eq!(mine["body"], "我发的消息");
    assert_eq!(mine["capture"], json!({"method": "ocr", "confidence": 0.7}));
    assert_eq!(
        mine["context"],
        json!({"app": "com.tencent.xinWeChat", "chat": "合成项目群", "extra":
            {"sender": "我", "from_me": 1, "group": 1, "shown_time": "17:00"}})
    );
    assert_eq!(
        records[0].source_ref.as_deref(),
        Some(
            fingerprint(
                "合成项目群",
                &message(None, "我发的消息", "17:00"),
                "2026-11-10 17:00"
            )
            .as_str()
        )
    );
    let start =
        |record: &crate::record::Record| DateTime::parse_from_rfc3339(&record.t_start).unwrap();
    assert_eq!(start(&records[0]), at(2026, 11, 10, 17, 0));
    assert_eq!(start(&records[1]), at(2026, 11, 10, 17, 20));
    assert_eq!(records[1].sensitivity, "redacted");
    assert_eq!(records[1].redactions, Some(1));
    assert_eq!(records[1].body, "密码: [已脱敏:密码]");
    let other = serde_json::to_value(&records[1]).unwrap();
    assert_eq!(
        other["context"]["extra"],
        json!({"sender": "合成甲", "from_me": 0, "group": 1, "shown_time": "17:20"})
    );
}

#[test]
fn masks_wechat_ocr_before_layout_discards_a_short_footer() {
    use super::poll::Poll;

    let now = at(2026, 11, 10, 18, 0);
    let mut poll = Poll::default();
    let key_line = "FakeFixtureOnlyFirstLine12345678";
    let frame = vec![
        line("合成联系人", 380, 480, 20, 20),
        line("17:00", 682, 722, 90, 14),
        line(key_line, 447, 510, 155, 16),
    ];
    let first = read_screen(&mut poll, &with_pass1(&frame), (W, H, 1.0), None, &now);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].body, key_line);

    let mut frame = with_pass1(&frame);
    frame.push(("-----END PRIVATE KEY-----", (447, 176, 565, 184), "-----END PRIVATE KEY----"));
    let masked = read_screen(&mut poll, &frame, (W, H, 1.0), None, &now);
    assert_eq!(masked.len(), 1);
    assert_eq!(masked[0].body, "[已脱敏:私钥]");
    assert_eq!(masked[0].redactions, Some(1));
    assert_ne!(masked[0].source_ref, first[0].source_ref);
    assert!(read_screen(&mut poll, &frame, (W, H, 1.0), None, &now).is_empty());
}

#[test]
fn wechat_keeps_message_identity_when_model_improves_body_text() {
    use super::poll::Poll;

    let now = at(2026, 11, 10, 18, 0);
    let mut frame = [
        ("合成联系人", (380, 20, 480, 40), "合成联系人"),
        ("17:00", (682, 90, 722, 104), "17:00"),
        ("Build AO", (447, 155, 510, 171), "Build AO"),
    ];
    let mut poll = Poll::default();
    let first = read_screen(&mut poll, &frame, (W, H, 1.0), None, &now);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].body, "Build AO");

    frame[2].2 = "Build A0";
    assert!(read_screen(&mut poll, &frame, (W, H, 1.0), None, &now).is_empty());

    let reread = read_screen(&mut Poll::default(), &frame, (W, H, 1.0), None, &now);
    assert_eq!(reread.len(), 1);
    assert_eq!(reread[0].body, "Build A0");
    assert_eq!(first[0].source_ref, reread[0].source_ref);
}

#[test]
fn locally_deduplicates_when_canonical_direct_chat_spelling_changes() {
    let now = at(2026, 11, 10, 18, 0);
    let mut builder = RecordBuilder::default();
    let first = direct_view("C合成文科", &["展板明天上午送到"], "17:00");
    assert_eq!(builder.records(first, "win-abcdefgh", &now).len(), 1);
    let misread = direct_view("C合戊文科", &["展板明天上午送到"], "17:00");
    for _ in 0..3 {
        assert!(builder
            .records(misread.clone(), "win-abcdefgh", &now)
            .is_empty());
    }
    let incoming = direct_view("C合成文科", &["资料明天也送到"], "17:00");
    let records = builder.records(incoming, "win-abcdefgh", &now);
    assert_eq!(records[0].title, "微信 · C合戊文科 · C合戊文科");
}

#[test]
fn enabled_ocr_poll_produces_redacted_history_records_once_and_skips_input() {
    use super::poll::{chat_lines, Poll};
    use std::time::{Duration, Instant};

    let now = at(2026, 11, 10, 18, 0);
    let start = Instant::now();
    let mut poll = Poll::default();
    let mut reads = 0;
    let mut read = |enabled, elapsed, lines: Vec<OcrLine<'_>>| {
        if !poll.begin(enabled, true, start + Duration::from_secs(elapsed)) {
            return Vec::new();
        }
        reads += 1;
        let lines = chat_lines(with_pass1(&lines).into_iter(), 560);
        read_screen(&mut poll, &lines, (W, H, 1.0), None, &now)
    };
    let mut direct = sidebar();
    direct.extend([
        line("文件传输助手", 304, 502, 19, 18),
        line("17:00", 652, 686, 210, 14),
        line("明天下午三点开会", 370, 495, 277, 15),
        line("The quick brown fox", 810, 966, 341, 17),
        line("跨过输入框边界的合成草稿", 370, 507, 550, 17),
        line("对齐气泡的合成草稿", 370, 507, 576, 17),
        line("对齐气泡的合成草稿续行", 880, 966, 605, 17),
    ]);
    assert!(read(false, 0, direct.clone()).is_empty());
    let got = read(true, 0, direct.clone());
    assert_eq!(
        got.iter()
            .map(|r| (r.title.as_str(), r.body.as_str()))
            .collect::<Vec<_>>(),
        [
            ("微信 · 文件传输助手 · 文件传输助手", "明天下午三点开会"),
            ("微信 · 文件传输助手 · 我", "The quick brown fox"),
        ]
    );
    assert_eq!(got[0].source, "windows.wechat");
    assert_eq!(
        got[0].context.as_ref().unwrap().app.as_deref(),
        Some("com.tencent.xinWeChat")
    );
    assert_eq!(got[0].capture.method, "ocr");
    assert!(read(true, 3, direct).is_empty());

    let mut group = sidebar();
    group.extend([
        line("合成测试群（3）", 304, 502, 19, 18),
        line("17:10", 652, 686, 210, 14),
        line("测试成员甲", 358, 440, 246, 14),
        line("测试消息 一", 370, 495, 277, 15),
    ]);
    let got = read(true, 16, group);
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].title, "微信 · 合成测试群 · 测试成员甲");
    assert_eq!(got[0].body, "测试消息 一");
    assert_eq!(reads, 3);
}

#[test]
fn ocr_spaced_timestamps_normalize_and_resolve() {
    let now = at(2026, 11, 29, 18, 0);
    for (raw, cleaned, expected) in [
        ("14 ： 39", "14:39", Some(at(2026, 11, 29, 14, 39))),
        ("1 6 ： 24", "16:24", Some(at(2026, 11, 29, 16, 24))),
        ("1 7 ： 45", "17:45", Some(at(2026, 11, 29, 17, 45))),
        ("昨天 1 5 ： 3 3", "昨天 15:33", Some(at(2026, 11, 28, 15, 33))),
        (
            "1 1 / 0 3 0 9 ： 5 7",
            "11/03 09:57",
            Some(at(2026, 11, 3, 9, 57)),
        ),
        (
            "2 0 2 5 / 1 2 / 3 1 2 3 ： 0 0",
            "2025/12/31 23:00",
            Some(at(2025, 12, 31, 23, 0)),
        ),
        (
            "8 月 2 6 日 0 9 ： 5 7",
            "8/26 09:57",
            Some(at(2026, 8, 26, 9, 57)),
        ),
    ] {
        assert_eq!(time::clean(raw), cleaned, "{raw}");
        assert!(time::looks_like_time(raw), "{raw}");
        assert_eq!(time::resolve(raw, &now), expected, "{raw}");
    }
    assert!(!time::looks_like_time("123 456"));
}

#[cfg(windows)]
#[test]
fn windows_direct_chat_keeps_wrapped_incoming_text_and_its_time() {
    let lines = [
        line("合成联系人", 486, 590, 72, 20),
        line("8 月 2 6 日 0 9 ： 5 7", 939, 1056, 144, 16),
        line("第一行的内容", 584, 1235, 211, 21),
        line("第二行", 584, 738, 239, 21),
        line("我发出的回复", 707, 1407, 323, 22),
    ];
    let view =
        super::layout::parse_with_sidebar_hint(&with_pass1(&lines), (1551, 1160, 1.5), Some(491), None)
            .unwrap();
    assert_eq!(view.chat, "合成联系人");
    assert!(!view.is_group);
    assert_eq!(
        view.messages,
        [
            message(Some("合成联系人"), "第一行的内容\n第二行", "8/26 09:57"),
            message(None, "我发出的回复", "8/26 09:57"),
        ]
    );
}

#[cfg(windows)]
#[test]
fn windows_4_1_15_144_dpi_synthetic_probe_parses_chat_wrapped_own_bubble_and_spaced_times() {
    use super::poll::{chat_lines, Poll};

    // Exact pixel geometry captured from Windows WeChat 4.1.15 at 144 DPI (1551x1160,
    // pixels_per_point = 1.5, input_left = 491, input_top = 946) with all text replaced by
    // fictional content. Sidebar timestamps are omitted because Windows.Media.Ocr misses them.
    let raw_lines: Vec<OcrLine<'static>> = vec![
        ("图", (43, 79, 73, 110)),
        ("搜索", (131, 75, 197, 93)),
        ("合成会话甲", (188, 145, 240, 163)),
        ("十", (409, 71, 435, 97)),
        ("文件传输助手", (485, 71, 611, 92)),
        ("合成会话甲的最新一条预览消息", (189, 177, 433, 195)),
        ("文件传输助手", (188, 241, 314, 262)),
        ("件", (131, 254, 161, 278)),
        ("周五 review 一下 PR 的改动", (188, 274, 413, 291)),
        ("合成会话乙", (188, 339, 272, 359)),
        ("合成会话乙的预览文字", (188, 371, 430, 388)),
        ("14 ： 39", (976, 144, 1020, 158)),
        ("合成短消息 Alpha 123", (1195, 212, 1406, 234)),
        ("1 6 ： 24", (976, 290, 1020, 304)),
        (
            "这是一条合成的长消息第一行用来测试窗口自动折行",
            (757, 356, 1407, 377),
        ),
        ("这是紧接在下面的第二行较短续行", (758, 384, 1183, 406)),
        ("好的", (1366, 470, 1407, 490)),
        ("收到", (1366, 554, 1407, 573)),
        ("1 7 ： 45", (976, 632, 1019, 646)),
        ("明天下午三点开会", (1241, 699, 1408, 718)),
        (
            "The quick brown fox jumps over the lazy dog",
            (955, 783, 1406, 805),
        ),
        ("周五 review 一下 PR 的改动", (1144, 866, 1406, 887)),
        // Right-side avatar OCR noise must be ignored and must not split bubbles.
        ("头", (1452, 348, 1492, 388)),
        ("像", (1452, 460, 1492, 500)),
        // Unsent draft below input_top = 946 must be filtered out.
        ("这是一条不发送的草稿", (510, 965, 740, 987)),
    ];
    let lines = chat_lines(with_pass1(&raw_lines).into_iter(), 946);
    let view = super::layout::parse_with_sidebar_hint(&lines, (1551, 1160, 1.5), None, None).unwrap();
    assert_eq!(view.chat, "文件传输助手");
    assert!(!view.is_group);
    assert_eq!(
        view.messages,
        [
            message(None, "合成短消息 Alpha 123", "14:39"),
            message(
                None,
                "这是一条合成的长消息第一行用来测试窗口自动折行\n这是紧接在下面的第二行较短续行",
                "16:24"
            ),
            message(None, "好的", "16:24"),
            message(None, "收到", "16:24"),
            message(None, "明天下午三点开会", "17:45"),
            message(
                None,
                "The quick brown fox jumps over the lazy dog",
                "17:45"
            ),
            message(None, "周五 review 一下 PR 的改动", "17:45"),
        ]
    );

    // Also verify composer_left hint resolves the chat title even when sidebar previews are short.
    let short_sidebar: Vec<OcrLine<'static>> = vec![
        ("图", (43, 79, 73, 110)),
        ("搜索", (131, 75, 197, 93)),
        ("十", (409, 71, 435, 97)),
        ("文件传输助手", (485, 71, 611, 92)),
        ("1 7 ： 45", (976, 632, 1019, 646)),
        ("明天下午三点开会", (1241, 699, 1408, 718)),
    ];
    let now = at(2026, 11, 29, 17, 50);
    let mut poll = Poll::default();
    let records = read_screen(&mut poll, &with_pass1(&short_sidebar), (1551, 1160, 1.5), Some(491), &now);
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].title, "微信 · 文件传输助手 · 我");
    assert_eq!(records[0].body, "明天下午三点开会");

    // Short incoming bubbles form a left-aligned column too. With the composer hint present they
    // must not be mistaken for the sidebar, which would hide the chat title.
    let mut incoming = short_sidebar.clone();
    incoming.extend([
        ("合成对方一", (580, 700, 680, 718)),
        ("合成对方二", (580, 780, 690, 798)),
        ("合成对方三", (580, 860, 700, 878)),
    ]);
    let mut poll = Poll::default();
    let records = read_screen(&mut poll, &with_pass1(&incoming), (1551, 1160, 1.5), Some(491), &now);
    let bodies: Vec<&str> = records.iter().map(|r| r.body.as_str()).collect();
    assert_eq!(bodies, ["明天下午三点开会", "合成对方一", "合成对方二", "合成对方三"]);
}

fn at_sec(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> DateTime<FixedOffset> {
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .with_ymd_and_hms(year, month, day, hour, minute, second)
        .unwrap()
}

fn parse_fixture_local(raw: &str) -> DateTime<FixedOffset> {
    let naive = chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S")
        .unwrap_or_else(|e| panic!("bad fixture timestamp {raw}: {e}"));
    FixedOffset::east_opt(8 * 3600)
        .unwrap()
        .from_local_datetime(&naive)
        .single()
        .unwrap()
}

#[derive(serde::Deserialize)]
struct TimesFixture {
    fingerprints: Vec<FingerprintCase>,
    cases: Vec<TimeCase>,
}

#[derive(serde::Deserialize)]
struct FingerprintCase {
    chat: String,
    sender: Option<String>,
    #[serde(default)]
    me: bool,
    text: String,
    separator: String,
    #[serde(rename = "ref")]
    expected_ref: String,
}

#[derive(serde::Deserialize)]
struct TimeCase {
    name: String,
    chat: String,
    needs: Option<String>,
    reads: Vec<TimeRead>,
}

#[derive(serde::Deserialize)]
struct TimeRead {
    now: String,
    chat: Option<String>,
    #[serde(default)]
    restart: bool,
    rows: Vec<TimeRow>,
    new: Vec<ExpectedRecord>,
}

#[derive(serde::Deserialize)]
struct TimeRow {
    time: Option<String>,
    text: Option<String>,
    #[serde(default)]
    me: bool,
    sender: Option<String>,
}

#[derive(serde::Deserialize)]
struct ExpectedRecord {
    text: String,
    from: String,
    to: String,
    #[serde(default, rename = "sameRefAsBefore")]
    same_ref_as_before: bool,
}

#[test]
fn shared_wechat_times_fixture_fingerprints_and_cases() {
    use std::collections::HashMap;

    let fixture: TimesFixture = serde_json::from_str(include_str!(
        "../../../../schema/fixtures/wechat-times.json"
    ))
    .unwrap();

    for entry in &fixture.fingerprints {
        let msg = Message {
            sender: if entry.me { None } else { entry.sender.clone() },
            from_me: entry.me,
            text: entry.text.clone(),
            pass1_text: entry.text.clone(),
            shown_time: String::new(),
        };
        assert_eq!(
            fingerprint(&entry.chat, &msg, &entry.separator),
            entry.expected_ref,
            "fingerprint mismatch for {:?}",
            entry.text
        );
    }

    let mut skipped_chat_list = 0usize;
    let mut ran_cases = 0usize;
    for case in &fixture.cases {
        if case.needs.as_deref() == Some("chat-list") {
            // Windows OCR cannot reliably read the faint gray sidebar chat-list timestamps.
            skipped_chat_list += 1;
            continue;
        }
        ran_cases += 1;
        let mut builder = RecordBuilder::default();
        let mut prior_refs: HashMap<String, String> = HashMap::new();

        for (read_idx, read) in case.reads.iter().enumerate() {
            if read.restart {
                builder = RecordBuilder::default();
            }
            let chat = read.chat.as_deref().unwrap_or(&case.chat);
            let now = parse_fixture_local(&read.now);
            let mut current_time = String::new();
            let mut messages = Vec::new();
            for row in &read.rows {
                if let Some(t) = &row.time {
                    current_time = time::clean(t);
                    continue;
                }
                if let Some(text) = &row.text {
                    messages.push(Message {
                        sender: if row.me {
                            None
                        } else {
                            Some(row.sender.clone().unwrap_or_else(|| chat.to_owned()))
                        },
                        from_me: row.me,
                        text: text.clone(),
                        pass1_text: text.clone(),
                        shown_time: current_time.clone(),
                    });
                }
            }
            let view = ChatView {
                chat: chat.to_owned(),
                is_group: false,
                sidebar_name: false,
                messages,
            };
            let records = builder.records(view, "win-fixture", &now);
            assert_eq!(
                records.len(),
                read.new.len(),
                "case {:?} read {read_idx}: got bodies {:?}, expected {:?}",
                case.name,
                records.iter().map(|r| &r.body).collect::<Vec<_>>(),
                read.new.iter().map(|e| &e.text).collect::<Vec<_>>(),
            );
            let mut prev_t: Option<DateTime<FixedOffset>> = None;
            for (record, expected) in records.iter().zip(&read.new) {
                assert_eq!(
                    record.body, expected.text,
                    "case {:?} read {read_idx}",
                    case.name
                );
                let t = DateTime::parse_from_rfc3339(&record.t_start).unwrap();
                let from = parse_fixture_local(&expected.from);
                let to = parse_fixture_local(&expected.to);
                assert!(
                    t >= from && t <= to,
                    "case {:?} read {read_idx} {:?}: t={t} not in [{from}, {to}]",
                    case.name,
                    expected.text
                );
                if let Some(prev) = prev_t {
                    assert!(
                        t > prev,
                        "case {:?} read {read_idx}: timestamps not strictly increasing ({prev} -> {t})",
                        case.name
                    );
                }
                prev_t = Some(t);
                let ref_val = record.source_ref.clone().expect("source_ref missing");
                if expected.same_ref_as_before {
                    assert_eq!(
                        prior_refs.get(&expected.text).map(String::as_str),
                        Some(ref_val.as_str()),
                        "case {:?} read {read_idx}: expected sameRefAsBefore for {:?}",
                        case.name,
                        expected.text
                    );
                }
                prior_refs.entry(expected.text.clone()).or_insert(ref_val);
            }
        }
    }
    assert_eq!(skipped_chat_list, 4);
    assert!(ran_cases >= 9);
}

#[test]
fn inherited_separator_keeps_original_shown_time_and_does_not_drive_name_merges() {
    let mut builder = RecordBuilder::default();
    let t1 = at_sec(2026, 4, 9, 9, 0, 0);
    let r1 = builder.records(
        direct_view(
            "C合成文科",
            &["会议室订在三楼", "投影仪要自己带"],
            "昨天 15:33",
        ),
        "win-test",
        &t1,
    );
    assert_eq!(r1.len(), 2);

    // Scrolling past the separator inherits its original UI wording in extra.shown_time.
    let t2 = at_sec(2026, 4, 9, 9, 0, 8);
    let r2 = builder.records(
        ChatView {
            chat: "C合成文科".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(Some("C合成文科"), "投影仪要自己带", ""),
                message(None, "我带转接头", ""),
            ],
        },
        "win-test",
        &t2,
    );
    assert_eq!(r2.len(), 1);
    assert_eq!(
        r2[0].context.as_ref().unwrap().extra.as_ref().unwrap()["shown_time"],
        json!("昨天 15:33")
    );

    // A misread chat name with no visible separator must NOT merge via undated messages (rule 7),
    // and therefore must NOT inherit the other cluster's remembered separator.
    let t3 = at_sec(2026, 4, 9, 9, 0, 16);
    let r3 = builder.records(
        ChatView {
            chat: "C合戊文科".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(Some("C合戊文科"), "投影仪要自己带", ""),
                message(Some("C合戊文科"), "电源线也一起带", ""),
            ],
        },
        "win-test",
        &t3,
    );
    assert!(r3.is_empty());
}

#[test]
fn adjacent_short_messages_and_ocr_jitter_can_connect_without_separator() {
    let mut builder = RecordBuilder::default();
    let long = "合成的一段长消息用来测试识字抖动连接逻辑二十字以上";
    let long_jitter = "合成的一段长消息用来测试识字抖动连接逻辑二十字以土";
    assert!(names::same_text(long, long_jitter));

    let t1 = at_sec(2026, 4, 8, 14, 32, 10);
    let r1 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(Some("示例同事"), "好的", "14:31"),
                message(None, "收到了", "14:31"),
            ],
        },
        "win-test",
        &t1,
    );
    assert_eq!(r1.len(), 2);

    // Adjacent short messages connect once they add up to 5 characters.
    let t2 = at_sec(2026, 4, 8, 14, 32, 18);
    let r2 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(Some("示例同事"), "好的", ""),
                message(None, "收到了", ""),
                message(Some("示例同事"), "马上出发", ""),
                message(Some("示例同事"), long, ""),
            ],
        },
        "win-test",
        &t2,
    );
    assert_eq!(r2.len(), 2);
    assert_eq!(r2[0].body, "马上出发");
    assert_eq!(r2[1].body, long);

    // OCR jitter on pass1_text still connects via names::same_text.
    let t3 = at_sec(2026, 4, 8, 14, 32, 26);
    let mut jitter_msg = message(Some("示例同事"), "改进后的正文", "");
    jitter_msg.pass1_text = long_jitter.to_owned();
    let r3 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![jitter_msg, message(None, "路上小心", "")],
        },
        "win-test",
        &t3,
    );
    assert_eq!(r3.len(), 1);
    assert_eq!(r3[0].body, "路上小心");

    // A >= 4-char message that appeared under two different separators cannot connect alone.
    let t4 = at_sec(2026, 4, 8, 14, 40, 0);
    builder.records(
        direct_view("示例同事", &["马上出发"], "14:38"),
        "win-test",
        &t4,
    );
    let t5 = at_sec(2026, 4, 8, 14, 40, 8);
    let ambiguous = builder.records(
        direct_view("示例同事", &["马上出发", "楼下等你"], ""),
        "win-test",
        &t5,
    );
    assert!(ambiguous.is_empty());
}

#[test]
fn live_burst_and_below_separator_keep_strict_increasing_order() {
    let mut builder = RecordBuilder::default();
    let t1 = at_sec(2026, 4, 8, 14, 32, 10);
    let r1 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![message(Some("示例同事"), "清单我发过去了", "14:31")],
        },
        "win-test",
        &t1,
    );
    assert_eq!(r1.len(), 1);
    let t_m1 = DateTime::parse_from_rfc3339(&r1[0].t_start).unwrap();
    assert_eq!(t_m1, at_sec(2026, 4, 8, 14, 31, 0));

    // Three live messages arriving within 30s get strictly increasing timestamps <= now.
    let t2 = at_sec(2026, 4, 8, 14, 32, 18);
    let r2 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(Some("示例同事"), "清单我发过去了", ""),
                message(None, "第一条新消息", ""),
                message(None, "第二条新消息", ""),
                message(None, "第三条新消息", ""),
            ],
        },
        "win-test",
        &t2,
    );
    assert_eq!(r2.len(), 3);
    let times: Vec<_> = r2
        .iter()
        .map(|r| DateTime::parse_from_rfc3339(&r.t_start).unwrap())
        .collect();
    assert!(t_m1 < times[0] && times[0] < times[1] && times[1] < times[2]);
    assert_eq!(times[2], t2);

    // After > 30s gap, another message in the same group still stays strictly after the live one.
    let t3 = at_sec(2026, 4, 8, 14, 33, 30);
    let r3 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: vec![
                message(None, "第二条新消息", ""),
                message(None, "第三条新消息", ""),
                message(Some("示例同事"), "第四条补发消息", ""),
            ],
        },
        "win-test",
        &t3,
    );
    assert_eq!(r3.len(), 1);
    let t_m4 = DateTime::parse_from_rfc3339(&r3[0].t_start).unwrap();
    assert!(t_m4 > times[2] && t_m4 <= t3);
}

#[test]
fn remembered_history_is_bounded_per_chat() {
    let mut builder = RecordBuilder::default();
    let t1 = at_sec(2026, 4, 8, 14, 35, 0);
    let msgs: Vec<Message> = (0..220)
        .map(|i| message(Some("示例同事"), &format!("第{i:03}条测试消息"), "14:31"))
        .collect();
    let r1 = builder.records(
        ChatView {
            chat: "示例同事".into(),
            is_group: false,
            sidebar_name: false,
            messages: msgs,
        },
        "win-test",
        &t1,
    );
    assert_eq!(r1.len(), 220);

    // The oldest message (000) was evicted from the 200-entry buffer, so it cannot anchor.
    let t2 = at_sec(2026, 4, 8, 14, 35, 8);
    assert!(builder
        .records(
            direct_view("示例同事", &["第000条测试消息", "新补充消息甲"], ""),
            "win-test",
            &t2,
        )
        .is_empty());

    // The newest message (219) is still remembered and connects.
    let r3 = builder.records(
        direct_view("示例同事", &["第219条测试消息", "新补充消息乙"], ""),
        "win-test",
        &t2,
    );
    assert_eq!(r3.len(), 1);
    assert_eq!(r3[0].body, "新补充消息乙");
}

#[test]
fn keeps_order_and_skips_cut_off_top_bubble_across_repeated_replies() {
    let mut builder = RecordBuilder::default();
    let now = at_sec(2026, 4, 8, 14, 33, 0);
    let mut read = |secs: i64, messages: Vec<Message>| {
        let t = now + chrono::TimeDelta::seconds(secs);
        builder.records(
            ChatView {
                chat: "示例同事".into(),
                is_group: false,
                sidebar_name: false,
                messages,
            },
            "win-test",
            &t,
        )
    };
    let first = read(
        0,
        vec![
            message(Some("示例同事"), "送货单第一行\n送货单第二行", "14:31"),
            message(None, "好的", "14:31"),
            message(Some("示例同事"), "下午记得签收", "14:31"),
            message(None, "好的", "14:31"),
        ],
    );
    assert_eq!(first.len(), 3);

    let next = read(
        8,
        vec![
            message(Some("示例同事"), "送货单第二行", ""),
            message(None, "好的", ""),
            message(Some("示例同事"), "下午记得签收", ""),
            message(None, "好的", ""),
            message(Some("示例同事"), "仓库在二楼", ""),
            message(None, "我去拿", ""),
        ],
    );
    let bodies: Vec<&str> = next.iter().map(|r| r.body.as_str()).collect();
    assert_eq!(bodies, ["仓库在二楼", "我去拿"]);
    let starts: Vec<_> = next
        .iter()
        .map(|r| DateTime::parse_from_rfc3339(&r.t_start).unwrap())
        .collect();
    assert_eq!(
        starts,
        [
            now + chrono::TimeDelta::seconds(7),
            now + chrono::TimeDelta::seconds(8),
        ]
    );
    assert!(next.iter().all(|r| {
        r.context.as_ref().unwrap().extra.as_ref().unwrap()["shown_time"] == json!("14:31")
    }));

    // After a 1-minute gap, a newly visible message is no longer treated as live,
    // but still stays strictly after the previous message.
    let later = read(
        68,
        vec![
            message(Some("示例同事"), "仓库在二楼", ""),
            message(None, "我去拿", ""),
            message(Some("示例同事"), "门禁卡在前台", ""),
        ],
    );
    assert_eq!(later.len(), 1);
    assert_eq!(
        DateTime::parse_from_rfc3339(&later[0].t_start).unwrap(),
        now + chrono::TimeDelta::seconds(9)
    );
}

#[test]
fn different_emoji_only_messages_do_not_anchor_each_other() {
    let mut builder = RecordBuilder::default();
    let t1 = at_sec(2026, 4, 8, 14, 32, 0);
    assert_eq!(
        builder
            .records(direct_view("示例同事", &["👍", "👍"], "14:31"), "win-test", &t1)
            .len(),
        1
    );
    let t2 = at_sec(2026, 4, 8, 14, 32, 8);
    assert!(builder
        .records(
            direct_view("示例同事", &["😂", "😂", "旧消息不要记成今天"], ""),
            "win-test",
            &t2,
        )
        .is_empty());
}

#[test]
fn merged_chat_cluster_keeps_remembered_history_for_undated_follow_up() {
    let mut builder = RecordBuilder::default();
    let t1 = at_sec(2026, 4, 8, 14, 32, 0);
    assert_eq!(
        builder
            .records(
                direct_view("C合成文科", &["清单明天发你", "记得查收邮件附件"], "14:31"),
                "win-test",
                &t1,
            )
            .len(),
        2
    );
    // Misread spelling under a later separator initially gets its own cluster id.
    let t2 = at_sec(2026, 4, 8, 14, 36, 0);
    assert_eq!(
        builder
            .records(direct_view("C合戊文科", &["稍等我看一下"], "14:35"), "win-test", &t2)
            .len(),
        1
    );
    // A read sharing a timestamped message merges the first cluster into the second.
    let t3 = at_sec(2026, 4, 8, 14, 36, 8);
    let merge_view = ChatView {
        chat: "C合戊文科".into(),
        is_group: false,
        sidebar_name: false,
        messages: vec![
            message(Some("C合戊文科"), "清单明天发你", "14:31"),
            message(Some("C合戊文科"), "稍等我看一下", "14:35"),
        ],
    };
    builder.records(merge_view, "win-test", &t3);

    // An undated read anchored only by a message from the absorbed cluster still connects.
    let t4 = at_sec(2026, 4, 8, 14, 36, 16);
    let follow_up = builder.records(
        direct_view("C合戊文科", &["记得查收邮件附件", "附件我收到了"], ""),
        "win-test",
        &t4,
    );
    let bodies: Vec<&str> = follow_up.iter().map(|r| r.body.as_str()).collect();
    assert_eq!(bodies, ["记得查收邮件附件", "附件我收到了"]);
    assert_eq!(
        DateTime::parse_from_rfc3339(&follow_up[0].t_start).unwrap(),
        at_sec(2026, 4, 8, 14, 31, 1)
    );
    assert!(follow_up.iter().all(|r| {
        r.context.as_ref().unwrap().extra.as_ref().unwrap()["shown_time"] == json!("14:31")
    }));
}

#[test]
fn narrow_bubbles_with_overlapping_columns_keep_the_correct_speaker() {
    use super::picture::tests::Canvas;
    for (ground, other, mine) in [
        ([237, 237, 237], [255, 255, 255], [149, 236, 105]),
        ([23, 23, 23], [44, 44, 44], [62, 181, 117]),
    ] {
        for (width, scale) in [(720, 1.0), (770, 1.5)] {
            let mut canvas = Canvas::new(width, H, scale, ground);
            canvas.fill((60, 124, 290, 183), [13, 166, 92]);
            let mut rows = sidebar();
            rows.push(line("合成会话乙", 304, 440, 19, 18));
            for (text, y, color) in [("已寄出样品", 160, mine), ("已收到样品", 230, other)] {
                let row = line(text, 371, width - 95, y, 15);
                canvas.fill((360, y - 10, width - 85, y + 25), color);
                canvas.text(row.1, [0, 0, 0]);
                rows.push(row);
            }
            let lines: Vec<_> = rows.iter().map(|&(text, rect)| (text, canvas.pixels(rect))).collect();
            let (_, _, w, h) = canvas.pixels((0, 0, width, H));
            let view = layout::parse_with_sidebar_hint(&with_pass1(&lines), (w, h, scale), None, Some(&canvas.picture())).unwrap();
            assert_eq!(view.messages.iter().map(|m| (m.text.as_str(), m.from_me)).collect::<Vec<_>>(),
                [("已寄出样品", true), ("已收到样品", false)]);
        }
    }
}

#[test]
fn screenshot_requires_a_matching_name_on_only_the_highlighted_sidebar_row() {
    use super::picture::tests::Canvas;

    for scale in [1.0, 1.5] {
        let mut canvas = Canvas::new(W, H, scale, [51, 51, 51]);
        let green = [13, 166, 92];
        canvas.fill((60, 124, 290, 183), green);
        let mut rows = sidebar();
        rows[4].0 = "合成海岛";
        rows.extend([
            line("合成海乌（8）", 304, 440, 19, 18),
            line("合成海乌", 118, 210, 156, 15),
            line("08:20", 652, 689, 88, 15),
            line("样品已送达", W - 195, W - 88, 162, 15),
        ]);
        let read = |rows: &[OcrLine<'_>], canvas: &Canvas| {
            let rows: Vec<_> = rows.iter().map(|&(text, rect)| (text, canvas.pixels(rect))).collect();
            let (_, _, width, height) = canvas.pixels((0, 0, W, H));
            layout::parse_with_sidebar_hint(&with_pass1(&rows), (width, height, scale), None, Some(&canvas.picture()))
        };
        let view = read(&rows, &canvas).unwrap();
        assert_eq!(view.chat, "合成海岛");
        assert!(view.sidebar_name && view.is_group);
        assert_eq!(view.messages.len(), 1);
        for invalid in ["完全不同的频道", "合成海…", "合成海..."] {
            rows[4].0 = invalid;
            assert!(read(&rows, &canvas).is_none());
        }
        rows[4].0 = "合成海岛";
        canvas.fill((60, 124, 290, 183), [111, 166, 92]);
        assert!(read(&rows, &canvas).is_none(), "green must exceed red by more than 55");
        canvas.fill((60, 124, 290, 183), [13, 166, 136]);
        assert!(read(&rows, &canvas).is_none(), "green must exceed blue by more than 30");
        canvas.fill((60, 124, 290, 183), green);
        rows.push(line("合成海鸟", 118, 214, 134, 15));
        assert!(read(&rows, &canvas).is_none(), "ambiguous row name");
    }
}

#[test]
fn forwards_the_verified_chat_spelling_once_even_after_more_unverified_votes() {
    let now = at(2026, 11, 10, 18, 0);
    let mut builder = RecordBuilder::default();
    let misread = direct_view("合成海乌", &["样品已送达"], "17:00");
    let verified = ChatView {
        sidebar_name: true,
        ..direct_view("合成海岛", &["样品已送达"], "17:00")
    };
    let records = builder.records(misread.clone(), "win-fixture", &now);
    assert_eq!(records[0].context.as_ref().unwrap().chat.as_deref(), Some("合成海乌"));
    for _ in 0..3 {
        assert!(builder.records(misread.clone(), "win-fixture", &now).is_empty());
    }
    let corrected = builder.records(verified.clone(), "win-fixture", &now);
    assert_eq!(corrected.len(), 1);
    let context = corrected[0].context.as_ref().unwrap();
    assert_eq!(context.chat.as_deref(), Some("合成海岛"));
    let extra = context.extra.as_ref().unwrap();
    assert_eq!(extra["sender"], json!("合成海岛"));
    assert_eq!(extra["chat_name_source"], json!("selected_row"));
    assert!(builder.records(verified, "win-fixture", &now).is_empty());
    assert!(builder.records(misread, "win-fixture", &now).is_empty());

    let follow_up = direct_view("合成海乌", &["请放在桌上"], "17:05");
    let records = builder.records(follow_up, "win-fixture", &now);
    let context = records[0].context.as_ref().unwrap();
    assert_eq!(context.chat.as_deref(), Some("合成海岛"));
    assert!(!context.extra.as_ref().unwrap().contains_key("chat_name_source"));
}

#[test]
fn a_photo_is_neither_a_message_nor_a_speaker() {
    use super::picture::tests::Canvas;

    let mut canvas = Canvas::new(W, H, 1.0, [237, 237, 237]);
    canvas.photo((350, 204, 480, 235));
    canvas.fill((60, 124, 290, 183), [13, 166, 92]);
    let rows = sidebar().into_iter().chain([
        line("合成会话乙（8）", 304, 440, 19, 18),
        line("幻灯片署名", 357, 460, 211, 15),
        line("没有看清发言人的正文", 370, 510, 249, 15),
        line("合成成员", 357, 435, 300, 15),
        line("正常的群聊消息", 370, 510, 331, 15),
    ]).collect::<Vec<_>>();
    for &(_, bounds) in &rows {
        canvas.text(bounds, [0, 0, 0]);
    }
    let lines = with_pass1(&rows);
    let view = layout::parse_with_sidebar_hint(&lines, (W, H, 1.0), None, Some(&canvas.picture()));
    assert_eq!(
        view.unwrap().messages,
        [message(Some("合成成员"), "正常的群聊消息", "")]
    );
}

#[test]
fn joins_a_day_and_a_clock_read_as_two_lines() {
    for (day, clock, shown) in [("Yesterday", "16:40", "Yesterday 16:40"), ("8 月 2 6 日", "0 9 ： 5 7", "8/26 09:57")] {
        let rows = [
            line("示例同事", 305, 365, 18, 15),
            line(clock, 676, 710, 85, 15),
            line(day, 623, 673, 86, 15),
            line("样品已送达", 371, 460, 130, 15),
        ];
        let view = parse(&rows, W, H, 1.0).unwrap();
        assert_eq!(view.messages, [message(Some("示例同事"), "样品已送达", shown)]);
    }
}

#[test]
fn sidebar_change_retries_only_a_page_that_failed_name_verification() {
    use super::{picture::tests::Canvas, poll::{Look, Poll}};
    use std::time::{Duration, Instant};

    let mut canvas = Canvas::new(W, H, 1.0, [51, 51, 51]);
    let page = |canvas: &Canvas| canvas.chat((300, 45, 560)).page();
    let mut poll = Poll::default();
    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    let unverified = page(&canvas);
    assert_eq!(poll.look(unverified, at(0)), Look::Read);
    poll.said(unverified, None);
    assert_eq!(poll.look(unverified, at(8)), Look::Same(None));

    canvas.fill((60, 124, 290, 183), [13, 166, 92]);
    let verified = page(&canvas);
    assert_eq!(poll.look(verified, at(9)), Look::Read);
    let view = Some(ChatView { sidebar_name: true, ..direct_view("合成海岛", &[], "") });
    poll.said(verified, view.clone());

    canvas.fill((60, 200, 290, 225), [220, 220, 220]);
    assert_eq!(poll.look(page(&canvas), at(17)), Look::Same(view));
}

#[test]
fn reads_another_chat_at_once_and_never_the_same_page_twice() {
    use super::picture::tests::Canvas;
    use super::poll::{Look, Poll};
    use std::time::{Duration, Instant};

    let start = Instant::now();
    let at = |seconds| start + Duration::from_secs(seconds);
    let mut poll = Poll::default();
    assert!(!poll.begin(false, true, at(0)));
    assert!(poll.begin(true, true, at(0)));
    // Behind another app the window is looked at every 15 seconds. Coming to the front does not wait for that.
    assert!(!poll.begin(true, false, at(14)));
    assert!(poll.begin(true, false, at(15)));
    assert!(poll.begin(true, true, at(16)));

    let mut canvas = Canvas::new(W, H, 1.0, [255, 255, 255]);
    let page = |canvas: &Canvas| canvas.chat((300, 45, 560)).page();
    canvas.text((320, 18, 400, 34), [0, 0, 0]);
    let first = page(&canvas);
    let view = Some(direct_view("示例同事", &["样品已送达"], "14:31"));
    assert_eq!(poll.look(first, at(20)), Look::Read);
    poll.said(first, view.clone());
    assert_eq!(poll.look(first, at(23)), Look::Same(view));

    canvas.text((380, 200, 520, 216), [0, 0, 0]);
    let reply = page(&canvas);
    assert_eq!(poll.look(reply, at(26)), Look::Wait);
    assert_eq!(poll.look(reply, at(28)), Look::Read);
    // Nothing was recognized, so the page is still unread. It waits for the next turn.
    assert_eq!(poll.look(reply, at(31)), Look::Wait);

    canvas.text((320, 18, 440, 34), [0, 0, 0]);
    assert_eq!(poll.look(page(&canvas), at(32)), Look::Read);
}
