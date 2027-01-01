use super::*;
use original::Cursor;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, SeekFrom};
use std::net::TcpListener;
use std::thread;

fn request(port: u16, size: u64) -> Value {
    json!({
        "v": 1, "url": format!("http://127.0.0.1:{port}/original"), "token": "a".repeat(64),
        "kind": "video", "mime": "video/mp4", "size": size
    })
}

#[test]
fn rejects_invalid_input_before_starting_a_decoder() {
    let valid = request(4197, 10);
    let mut bad = vec![
        format!("{valid}\n{valid}"),
        format!("{valid}{}", " ".repeat(8192)),
        format!(r#"{{"v":1,{}"#, &valid.to_string()[1..]),
        format!(r#"[1,"http://127.0.0.1:4197/original","{}","video","video/mp4",10]"#, "a".repeat(64)),
    ];
    for (field, value) in [
        ("v", json!(2)),
        ("token", json!("A".repeat(64))),
        ("token", json!("a".repeat(63))),
        ("token", json!(format!("{}\n", "a".repeat(63)))),
        ("size", json!(0)),
        ("size", json!(-1)),
        ("kind", json!("audio")),
        ("mime", json!("application/vnd.apple.mpegurl")),
        ("file", json!("demo.mp4")),
        ("url", json!("https://127.0.0.1:4197/original")),
        ("url", json!("http://localhost:4197/original")),
        ("url", json!("http://127.0.0.1:4197@localhost:4198/original")),
        ("url", json!("http://127.0.0.1:4197/original?file=1")),
        ("url", json!("http://127.0.0.1:0/original")),
        ("url", json!("http://127.0.0.1:65536/original")),
        ("url", json!("http://127.0.0.1:4197/../original")),
    ] {
        let mut input = valid.clone();
        input[field] = value;
        bad.push(input.to_string());
    }
    for data in bad {
        let mut output = Vec::new();
        assert!(execute(data.as_bytes(), &mut output, |_, _| panic!("invalid request reached the decoder")).is_err());
        assert!(output.is_empty());
    }
}

fn serve(responses: Vec<Vec<u8>>) -> (u16, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        responses
            .into_iter()
            .map(|response| {
                let (mut socket, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(&socket).lines().map(|s| s.unwrap().to_ascii_lowercase());
                assert_eq!(lines.next().unwrap(), "get /original http/1.1");
                let headers: Vec<_> = lines.take_while(|s| !s.is_empty()).collect();
                assert!(headers.contains(&format!("authorization: bearer {}", "a".repeat(64))));
                let range = headers.iter().find_map(|s| s.strip_prefix("range: bytes=")).unwrap();
                socket.write_all(&response).unwrap();
                range.to_owned()
            })
            .collect()
    });
    (port, server)
}

fn page(range: &str, body: &[u8]) -> Vec<u8> {
    let mut bytes = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {range}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

#[test]
fn range_reads_are_authenticated_bounded_and_seekable() {
    let (port, server) =
        serve(vec![page("0-1048575/1048580", &vec![42; 1024 * 1024]), page("1048576-1048579/1048580", b"tail")]);
    let input = request(port, 1048580).to_string();
    let mut reader = Cursor::new(Arc::new(Original::read_request(input.as_bytes()).unwrap()));
    let mut bytes = Vec::new();
    reader.read(1, |p| bytes.extend_from_slice(p)).unwrap();
    reader.seek(SeekFrom::Start(1048575)).unwrap();
    reader.read(4, |p| bytes.extend_from_slice(p)).unwrap();
    let mut second = reader.clone();
    second.seek(SeekFrom::Current(-1)).unwrap();
    second.read(10, |p| bytes.extend_from_slice(p)).unwrap();
    reader.read(1, |p| bytes.extend_from_slice(p)).unwrap();
    assert_eq!(bytes, b"**taiill");
    assert_eq!(reader.seek(SeekFrom::End(0)), Ok(1048580));
    reader.read(10, |_| panic!("read beyond EOF")).unwrap();
    assert!(reader.seek(SeekFrom::End(-1048581)).is_err());
    assert_eq!(server.join().unwrap(), ["0-1048575", "1048576-1048579"]);
}

#[test]
fn never_follows_redirects_or_decodes_mismatched_ranges() {
    let other = TcpListener::bind("127.0.0.1:0").unwrap();
    other.set_nonblocking(true).unwrap();
    let target = other.local_addr().unwrap();
    for response in [
        format!("HTTP/1.1 302 Found\r\nLocation: http://{target}/original\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes(),
        page("1-3/4", b"ab"),
        page("0-1/3", b"ab"),
        page("0-1/2", b"a"),
        page("0-1/2", b"abc"),
        b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1/2\r\nConnection: close\r\n\r\nabc".to_vec(),
    ] {
        let (port, server) = serve(vec![response]);
        let input = request(port, 2).to_string();
        let mut reader = Cursor::new(Arc::new(Original::read_request(input.as_bytes()).unwrap()));
        assert!(reader.read(2, |_| panic!("unverified bytes were returned")).is_err());
        server.join().unwrap();
    }
    assert_eq!(other.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[test]
fn keeps_the_observation_times_of_continuous_and_reappearing_ocr_lines() {
    let fixture: Value =
        serde_json::from_slice(&std::fs::read("../../schema/fixtures/media-import.json").unwrap()).unwrap();
    for case in fixture["frame_observations"].as_array().unwrap() {
        let frames = case["frames"].as_array().unwrap();
        let mut reply = Reply::new(Kind::Video);
        for pair in frames {
            reply.ocr(pair[0].as_u64().unwrap(), [pair[1].as_str().unwrap().to_string()].into_iter()).unwrap();
        }
        let mut out = Vec::new();
        reply.finish(&mut out).unwrap();
        let result: Value = serde_json::from_slice(&out).unwrap();
        let cues = result["cues"].as_array().unwrap();
        let mut samples = Vec::new();
        for cue in cues.iter().filter(|c| c["text"] == "琥珀展台") {
            samples.push(cue["at_ms"].clone());
            if let Some(times) = cue["repeats_ms"][0].as_array() {
                samples.extend(times.iter().cloned());
            }
        }
        let expected: Vec<_> = frames.iter().filter(|p| p[1] == "琥珀展台").map(|p| p[0].clone()).collect();
        assert_eq!(samples, expected);
        if frames.len() > 10 {
            assert_eq!(cues.len(), 1);
        }
    }
}

#[test]
fn tracks_each_line_separately_when_only_part_of_a_slide_changes() {
    let mut reply = Reply::new(Kind::Video);
    reply.ocr(0, ["展台".into(), "左门".into()].into_iter()).unwrap();
    reply.ocr(2000, ["右门".into(), "展台".into(), "展 台".into()].into_iter()).unwrap();
    reply.ocr(4000, ["右门".into(), "左门".into()].into_iter()).unwrap();
    assert_eq!(
        serde_json::to_value(reply).unwrap()["cues"],
        json!([
            {"kind":"ocr","at_ms":0,"text":"展台\n左门","repeats_ms":[[2000],[]]},
            {"kind":"ocr","at_ms":2000,"text":"右门","repeats_ms":[[4000]]},
            {"kind":"ocr","at_ms":4000,"text":"左门"}
        ])
    );
}

#[test]
fn combines_speech_and_distinct_ocr_lines_in_media_time_order() {
    let fixture: Value =
        serde_json::from_slice(&std::fs::read("../../schema/fixtures/media-import.json").unwrap()).unwrap();
    let item = &fixture["info"]["items"][0];
    let mut request = request(4197, item["size"].as_u64().unwrap());
    for key in ["kind", "mime"] {
        request[key] = item[key].clone();
    }
    let input = request.to_string();
    let mut output = Vec::new();
    execute(input.as_bytes(), &mut output, |source, reply| {
        assert!(source.kind() == Kind::Video);
        assert_eq!(source.mime(), "video/mp4");
        reply.duration_ms = Some(25000);
        reply.ocr(18000, [" 展厅北门 ".into()].into_iter())?;
        reply.ocr(21000, ["展厅 北门".into(), String::new()].into_iter())?;
        reply.speech(3.4, 6.2, "左侧入口暂时保留")
    })
    .unwrap();
    let mut cues = item["cues"].clone();
    cues[1]["repeats_ms"] = json!([[21000]]);
    assert_eq!(
        serde_json::from_slice::<Value>(&output).unwrap(),
        json!({ "duration_ms": item["duration_ms"], "cues": cues })
    );
}

#[test]
fn distinguishes_blank_media_from_failed_and_retriable_reads() {
    let input = request(4197, 7).to_string();
    let mut output = Vec::new();
    assert!(execute(input.as_bytes(), &mut output, |_, _| Err(())).is_err());
    assert!(output.is_empty());
    execute(input.as_bytes(), &mut output, |_, _| Ok(())).unwrap();
    assert_eq!(output, br#"{"cues":[]}"#);
    output.clear();
    execute(input.as_bytes(), &mut output, |_, reply| {
        reply.speech(1.25, 1.9, "开始")?;
        reply.failed("speech");
        reply.failed("speech");
        Ok(())
    })
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&output).unwrap(),
        json!({
            "partial":true, "failed_tracks":["speech"],
            "cues":[{"kind":"speech","at_ms":1250,"end_ms":1900,"text":"开始"}]
        })
    );
}

#[test]
fn output_limit_counts_escaped_bytes_and_keeps_complete_cues() {
    let text = "x\n\"\\".repeat(4096);
    let mut output = Vec::new();
    execute(request(4197, 12).to_string().as_bytes(), &mut output, |_, reply| {
        for at_ms in 0..180 {
            reply.push(Cue::Ocr { at_ms, text: text.clone(), repeats_ms: Vec::new() })?;
        }
        Ok(())
    })
    .unwrap();
    assert!(output.len() <= 4 * 1024 * 1024);
    let result: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(result["partial"], true);
    let cues = result["cues"].as_array().unwrap();
    assert!(!cues.is_empty());
    assert!(cues.iter().all(|cue| cue["text"] == text));
}

#[test]
fn still_image_keeps_repeated_lines_and_has_no_fabricated_duration() {
    let mut image = request(9400, 23);
    image["kind"] = json!("image");
    image["mime"] = json!("image/heif");
    let mut output = Vec::new();
    execute(image.to_string().as_bytes(), &mut output, |source, reply| {
        assert!(source.kind() == Kind::Image);
        reply.ocr(0, ["出口".into(), "出口".into()].into_iter())
    })
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&output).unwrap(),
        json!({
            "cues":[{"kind":"ocr","at_ms":0,"text":"出口\n出口"}]
        })
    );
}

#[test]
fn pcm_downmix_resampling_gaps_and_last_short_buffer_keep_the_media_clock() {
    use crate::audio::vad::{tests::FakeVad, SpeechSegment};
    let mut pcm = pcm::Pcm::new(2, 48000, FakeVad::new()).unwrap();
    let mut pieces = Vec::new();
    let mut emit = |s: SpeechSegment| {
        pieces.push(((s.start * 1000.0).round() as u64, (s.end * 1000.0).round() as u64, s.samples.len()));
        Ok(())
    };
    // Only the right channel has signal. Split the first half-second at a
    // non-window boundary and leave a one-second discontinuity before EOF.
    let samples = [0, 0, 0, 32].repeat(24_000);
    pcm.packet(3.4, &samples[..4004], &mut emit).unwrap();
    pcm.packet(3.4 + 1001.0 / 48_000.0, &samples[4004..], &mut emit).unwrap();
    pcm.packet(4.9, &samples[..48_000], &mut emit).unwrap();
    assert_eq!(pcm.finish(&mut emit), Ok(5150));
    assert_eq!(pieces, [(3400, 3900, 8000), (4900, 5150, 4000)]);
}

#[test]
fn silent_pcm_is_a_success_but_bad_or_absent_samples_are_failures() {
    use crate::audio::vad::tests::FakeVad;
    let mut pcm = pcm::Pcm::new(1, 16_000, FakeVad::new()).unwrap();
    let mut emit = |_| panic!("silence became a speech cue");
    assert!(pcm.finish(&mut emit).is_err());
    assert!(pcm.packet(0.0, &[7], &mut emit).is_err());
    pcm.packet(0.0, &[0; 16000], &mut emit).unwrap();
    assert_eq!(pcm.finish(&mut emit), Ok(500));
}

#[test]
fn video_frames_respect_bottom_up_rows_padding_and_phone_rotation() {
    let pixels: Vec<u8> = [4u8, 5, 6, 0, 1, 2, 3, 0].into_iter().flat_map(|n| [n, 0, 0, 0]).collect();
    let mut frame = video::Frame { width: 3, height: 2, stride: -16, rotation: 0 };
    let blue = |frame: &video::Frame, w, h| {
        let bgra = frame.bgra(&pixels, w, h).unwrap();
        let (pixels, _) = bgra.as_chunks::<4>();
        assert!(pixels.iter().all(|p| p[3] == 255));
        pixels.iter().map(|p| p[0]).collect::<Vec<_>>()
    };
    assert_eq!(blue(&frame, 3, 2), [1, 2, 3, 4, 5, 6]);
    frame.rotation = 90;
    assert_eq!(blue(&frame, 2, 3), [4, 1, 5, 2, 6, 3]);
    frame.rotation = 270;
    assert_eq!(blue(&frame, 2, 3), [3, 6, 2, 5, 1, 4]);
    frame.rotation = 180;
    assert_eq!(blue(&frame, 3, 2), [6, 5, 4, 3, 2, 1]);
    assert!(frame.bgra(&pixels[..20], 3, 2).is_err());
    frame.stride = 4;
    assert!(frame.bgra(&pixels, 3, 2).is_err());
}

#[test]
fn long_videos_cover_the_tail_instead_of_only_the_first_minutes() {
    let duration = 14_400_013;
    let step = video::interval(Some(duration));
    let positions: Vec<_> = (0..duration).step_by(step as usize).collect();
    assert_eq!(positions[0], 0);
    assert!(positions.len() <= video::MAX_FRAMES as usize);
    assert!(*positions.last().unwrap() > 14_340_000);
    let fixture: Value =
        serde_json::from_slice(&std::fs::read("../../schema/fixtures/media-import.json").unwrap()).unwrap();
    for sample in fixture["video_sampling"].as_array().unwrap() {
        assert_eq!(video::interval(sample["duration_ms"].as_u64()), sample["interval_ms"].as_u64().unwrap());
    }
    assert_eq!(video::interval(None), 2000);
}

#[cfg(windows)]
pub(super) fn with_original(bytes: &[u8], kind: &str, mime: &str, run: impl FnOnce(Arc<Original>)) {
    let size = bytes.len();
    let (port, server) = serve(vec![page(&format!("0-{}/{size}", size - 1), bytes)]);
    let mut input = request(port, size as u64);
    input["kind"] = json!(kind);
    input["mime"] = json!(mime);
    let source = Original::read_request(input.to_string().as_bytes()).unwrap();
    run(Arc::new(source));
    assert_eq!(server.join().unwrap(), [format!("0-{}", size - 1)]);
}
