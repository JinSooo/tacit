use super::*;
use crate::audio::logic::{AudioSegment, Track};

const ID: &str = "01J00000000000000000000001";
const OP: &str = "01J00000000000000000000002";
const START: i64 = 1_800_000_000_000_000;
const CUT: [i64; 2] = [START + 500_000, START + 1_500_000];
const MARKER: i32 = 23456;
const KEY: [u8; 32] = [31; 32];

fn setup(base: &Path) -> (AudioStore, AudioMetadata) {
    let store = AudioStore::with_key(base, KEY).unwrap();
    let mut meta = AudioMetadata::with_id(ID.into(), START as f64 / 1e6);
    meta.status = AudioStatus::Done;
    meta.meeting_periods = Some(vec![]);
    meta.t_end = Some(crate::audio::logic::iso(START as f64 / 1e6 + 4.0));
    for (file, track, offset, frames, removed) in [
        ("mic-0001.enc", Track::Mic, 0, 32_000, 8000..24000),
        ("sys-0001.enc", Track::Sys, 1_000_000, 16_000, 0..8000),
        ("mic-0002.enc", Track::Mic, 3_000_000, 16_000, 0..0),
    ] {
        let start = (START + offset) as f64 / 1e6;
        let mut segment = AudioSegment::new(file.into(), track, start, start + frames as f64 / 16000.0, -16.0);
        segment.sample_start_us = Some(START + offset);
        meta.segments.push(segment);
        let mut pcm: Vec<i32> = (0..frames as i32).map(|sample| (sample % 937) - 5000).collect();
        pcm[removed].fill(MARKER);
        store.write_segment(&meta, file, &codec::encode_pcm(&pcm).unwrap()).unwrap();
    }
    store.write_metadata(&meta).unwrap();
    (store, meta)
}

fn original(store: &AudioStore, meta: &AudioMetadata) -> Vec<Vec<u8>> {
    let dir = store.directory(meta).unwrap();
    meta.segments.iter().map(|segment| fs::read(dir.join(&segment.file)).unwrap()).collect()
}

fn assert_replacement(store: &AudioStore, meta: &AudioMetadata, before: &[Vec<u8>]) {
    let dir = store.directory(meta).unwrap();
    let after = original(store, meta);
    for i in 0..after.len() {
        let mut expected = codec::decode_pcm(&open(&KEY, &before[i], b"").unwrap()).unwrap();
        expected.iter_mut().filter(|sample| **sample == MARKER).for_each(|sample| *sample = 0);
        let actual = codec::decode_pcm(&open(&KEY, &after[i], b"").unwrap()).unwrap();
        assert_eq!(actual, expected);
    }
    assert_eq!(before[2], after[2], "the disjoint block stays byte-identical on disk");
    let names: std::collections::BTreeSet<_> = fs::read_dir(dir).unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names, ["meta.json", JOURNAL, "mic-0001.enc", "mic-0002.enc", "sys-0001.enc"].map(str::to_owned).into());
}

#[test]
fn replaces_overlapping_tracks_without_changing_retained_pcm_or_disjoint_ciphertext() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let before = original(&store, &meta);
    let mut cut = Cut::prepare(&store, &meta, OP, CUT, &mut || {}).unwrap();
    assert_eq!(original(&store, &meta), before);
    cut.switch(&store, &meta, &mut || {}).unwrap();
    assert_replacement(&store, &meta, &before);
    Cut::load(&store, &meta).unwrap().unwrap().switch(&store, &meta, &mut || {}).unwrap();
    assert_replacement(&store, &meta, &before);
}

#[test]
fn failed_stage_leaves_the_original_and_authenticated_abort_can_release_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let dir = store.directory(&meta).unwrap();
    let before = original(&store, &meta);
    let bad = dir.join(stage_name("sys-0001.enc"));
    fs::create_dir(&bad).unwrap();
    assert!(Cut::prepare(&store, &meta, OP, CUT, &mut || {}).is_err());
    assert_eq!(original(&store, &meta), before);
    let cut = Cut::load(&store, &meta).unwrap().unwrap();
    assert_eq!(cut.phase, Phase::Staging);
    fs::remove_dir(bad).unwrap();
    cut.abort(&store, &meta).unwrap();
    assert!(!dir.join(JOURNAL).exists());
    assert_eq!(original(&store, &meta), before);
}

#[test]
fn refuses_legacy_metadata_without_a_sample_clock() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, mut meta) = setup(tmp.path());
    let before = original(&store, &meta);
    meta.segments[1].sample_start_us = None;
    assert!(matches!(Cut::prepare(&store, &meta, OP, CUT, &mut || {}), Err(Error::NeedsReview)));
    assert!(Cut::load(&store, &meta).unwrap().is_none());
    assert_eq!(original(&store, &meta), before);
}

#[test]
fn an_unmapped_encrypted_audio_copy_requires_review_before_any_stage() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let dir = store.directory(&meta).unwrap();
    let orphan = dir.join(".mic-0001.enc.123456.tmp");
    fs::copy(dir.join("mic-0001.enc"), &orphan).unwrap();
    assert!(matches!(Cut::prepare(&store, &meta, OP, CUT, &mut || {}), Err(Error::NeedsReview)));
    assert!(Cut::load(&store, &meta).unwrap().is_none());
    assert!(orphan.exists());
}

#[test]
fn uses_outward_rounding_on_the_shared_sample_clock_fixture() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!("../../../../schema/fixtures/segment-delete.json")).unwrap();
    let cases = fixture["audio"]["mapping"].as_array().unwrap();
    // Windows records a clock per FLAC block, where the slope is from the
    // exact 16 kHz frame count. The drifted anchor is for another platform.
    let case = cases.iter().find(|case| case["id"] == "roundOut").unwrap();
    let span: [i64; 2] = serde_json::from_value(case["span"].clone()).unwrap();
    let expected: [usize; 2] = serde_json::from_value(case["frames"].clone()).unwrap();
    let count = case["anchors"][1][1].as_u64().unwrap() as usize;
    assert_eq!(frame_range(START, count, span.map(|us| START + us)).unwrap(), Some(expected));
}

#[test]
fn a_second_cut_starts_from_already_replaced_audio() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let before = original(&store, &meta);
    let mut first = Cut::prepare(&store, &meta, OP, CUT, &mut || {}).unwrap();
    first.switch(&store, &meta, &mut || {}).unwrap();
    first.finish(&store, &meta).unwrap();

    let op = "01J00000000000000000000003";
    let range = [START, START + 250_000];
    let mut next = Cut::prepare(&store, &meta, op, range, &mut || {}).unwrap();
    next.switch(&store, &meta, &mut || {}).unwrap();
    next.finish(&store, &meta).unwrap();
    let after = original(&store, &meta);
    let mut expected = codec::decode_pcm(&open(&KEY, &before[0], b"").unwrap()).unwrap();
    expected[..4000].fill(0);
    expected[8000..24000].fill(0);
    assert_eq!(codec::decode_pcm(&open(&KEY, &after[0], b"").unwrap()).unwrap(), expected);
    let sys = codec::decode_pcm(&open(&KEY, &after[1], b"").unwrap()).unwrap();
    assert_eq!(sys[..8000], vec![0; 8000]);
    assert_eq!(before[2], after[2]);
}

#[test]
fn rebuilds_a_damaged_candidate_from_the_authenticated_old_block() {
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let before = original(&store, &meta);
    let mut cut = Cut::prepare(&store, &meta, OP, CUT, &mut || {}).unwrap();
    let stage = store.directory(&meta).unwrap().join(stage_name("sys-0001.enc"));
    fs::write(stage, b"incomplete encrypted block").unwrap();
    cut.switch(&store, &meta, &mut || {}).unwrap();
    assert_replacement(&store, &meta, &before);
}

#[cfg(windows)]
#[test]
fn a_held_open_target_stays_fenced_until_windows_allows_the_replacement() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let (store, meta) = setup(tmp.path());
    let before = original(&store, &meta);
    let target = store.directory(&meta).unwrap().join("sys-0001.enc");
    let mut cut = Cut::prepare(&store, &meta, OP, CUT, &mut || {}).unwrap();
    // Read sharing allows the revalidation to run, but denies replacement.
    let held = fs::OpenOptions::new().read(true).share_mode(1).open(target).unwrap();
    assert!(cut.switch(&store, &meta, &mut || {}).is_err());
    assert_eq!(Cut::load(&store, &meta).unwrap().unwrap().phase, Phase::Blocked);
    drop(held);
    cut.switch(&store, &meta, &mut || {}).unwrap();
    assert_replacement(&store, &meta, &before);
}

#[test]
#[ignore = "runs and kills isolated child processes at durable checkpoints"]
fn interrupted_cut_recovers() {
    use crate::transcribe::launcher::WorkerLock;
    const DIRECTORY: &str = "TACIT_TEST_CUT_DIRECTORY";
    const STEP: &str = "TACIT_TEST_CUT_STEP";
    if let Some(base) = std::env::var_os(DIRECTORY) {
        let base = Path::new(&base);
        let _guard = WorkerLock::try_acquire(base).unwrap().unwrap();
        let store = AudioStore::with_key(base, KEY).unwrap();
        let meta = store.conversations().unwrap().conversations.remove(0);
        let stop: usize = std::env::var(STEP).unwrap().parse().unwrap();
        let mut step = 0;
        let mut check = || {
            step += 1;
            if step == stop {
                fs::write(base.join("stop"), []).unwrap();
                loop { std::thread::park(); }
            }
        };
        Cut::prepare(&store, &meta, OP, CUT, &mut check).unwrap()
            .switch(&store, &meta, &mut check).unwrap();
        panic!("checkpoint {stop} was skipped");
    }
    let name = "segment_cut::files::tests::interrupted_cut_recovers";
    for stop in 1..=8 {
        let tmp = tempfile::tempdir().unwrap();
        let (store, meta) = setup(tmp.path());
        let before = original(&store, &meta);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", name])
            .env(DIRECTORY, tmp.path()).env(STEP, stop.to_string()).spawn().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !tmp.path().join("stop").exists() {
            assert!(child.try_wait().unwrap().is_none(), "child exited before step {stop}");
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("child did not reach step {stop}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(WorkerLock::try_acquire(tmp.path()).unwrap().is_none());
        child.kill().unwrap();
        child.wait().unwrap();

        let _guard = WorkerLock::try_acquire(tmp.path()).unwrap().unwrap();
        let reopened = AudioStore::with_key(tmp.path(), KEY).unwrap();
        let mut cut = Cut::load(&reopened, &meta).unwrap().unwrap();
        if stop <= 4 {
            assert_eq!(original(&reopened, &meta), before, "old audio survives interruption at step {stop}");
            cut = Cut::prepare(&reopened, &meta, OP, CUT, &mut || {}).unwrap();
        }
        cut.switch(&reopened, &meta, &mut || {}).unwrap();
        assert_replacement(&reopened, &meta, &before);
    }
}

#[test]
fn familiar_voice_is_revoked_on_switch_but_survives_abort() {
    for abort in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (store, meta) = setup(tmp.path());
        let row = crate::audio::store::voices::SavedVoice {
            id: crate::audio::logic::ulid(), reference: meta.id.clone(), device: "synthetic".into(),
            participant: "1".into(), name: "小满".into(), start: meta.t_start.clone(), anchor: 0,
            seconds: 6, vector: vec![0.25; 512],
        };
        store.remember_voice(&meta, row).unwrap();
        let mut cut = Cut::prepare(&store, &meta, OP, CUT, &mut || {}).unwrap();
        if abort {
            cut.abort(&store, &meta).unwrap();
        } else {
            cut.switch(&store, &meta, &mut || {}).unwrap();
        }
        assert_eq!(store.saved_voices().unwrap().is_empty(), !abort);
    }
}
