use super::files::{self, Cut, Error};
use crate::audio::retention::Proof;
use crate::audio::{
    logic::{valid_id, AudioMetadata},
    store::{AudioStore, StoreError},
};
use crate::transcribe::registration::{cut_locators, micros, segment_mapping, Locator};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io, path::Path};

pub(crate) const STATE: &str = ".cut-state";
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct Line {
    line: usize,
    span: [i64; 2],
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct Fragment {
    pub record: String,
    pub reference: String,
    pub span: [i64; 2],
    pub locators: Vec<Locator>,
    lines: Vec<Line>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Mapping {
    manifest: String,
    start: String,
    span: [i64; 2],
    lines: Vec<Line>,
}

#[derive(Debug, Deserialize)]
pub(super) struct Task {
    pub root: String,
    pub revision: String,
    pub owner: String,
    pub origin: String,
    pub manifest: String,
    pub ticket: String,
    pub epoch: String,
    pub generation: u64,
    pub cut: [i64; 2],
    pub removed: Vec<Line>,
    pub keep: Vec<Vec<usize>>,
    samples: Vec<Samples>,
}

#[derive(Debug, Deserialize)]
struct Samples {
    id: String,
    range: [usize; 2],
}

#[derive(Debug, Deserialize)]
pub(super) struct Row {
    pub root: String,
    pub origin: String,
    pub epoch: String,
    pub generation: u64,
    pub proof: String,
    pub versions: Vec<String>,
    pub fragments: Vec<WireFragment>,
}

#[derive(Debug, Deserialize)]
pub(super) struct WireFragment {
    ordinal: usize,
    new_id: String,
    new_ref: String,
    start_us: i64,
    end_us: i64,
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Pending {
    pub op: String,
    pub hub: String,
    pub device: String,
    pub root: String,
    epoch: i64,
    range: [i64; 2],
    expected: Vec<(Vec<Line>, [i64; 2])>,
    locators: Vec<Locator>,
    pub proof: Option<String>,
    pub commit: Option<Commit>,
    remove: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Commit {
    pub seq: u64,
    pub versions: Vec<String>,
    fragments: Vec<Fragment>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub(super) struct State {
    origin: String,
    generation: u64,
    manifest: String,
    fragments: Vec<Fragment>,
    hashes: Vec<[u8; 32]>,
    pub pending: Option<Pending>,
    pub receipt: Option<(String, u64, bool)>,
    removed: Vec<String>,
    journal_op: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kept_remainder: Option<Proof>,
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|_| Error::NeedsReview)
}

pub(super) fn save(store: &AudioStore, meta: &AudioMetadata, state: &State) -> Result<()> {
    store.write_private(meta, STATE, &serde_json::to_vec(state).map_err(|_| Error::NeedsReview)?)?;
    files::flush_directory(&store.directory(meta)?)?;
    Ok(())
}

pub(super) fn load(store: &AudioStore, meta: &AudioMetadata) -> Result<State> {
    let state = store.read_private(meta, STATE)?.map(|bytes| decode::<State>(&bytes)).transpose()?;
    match state {
        Some(state) if state.origin == meta.id => Ok(state),
        Some(_) => Err(Error::NeedsReview),
        None => Ok(State { origin: meta.id.clone(), ..State::default() }),
    }
}

pub(crate) fn fenced(store: &AudioStore, dir: &Path) -> bool {
    // A damaged marker must never turn into permission to access the original.
    let journal = dir.join(files::JOURNAL);
    if !fs::symlink_metadata(journal).is_err_and(|err| err.kind() == io::ErrorKind::NotFound) {
        return true;
    }
    match store.read_private_at(dir, STATE) {
        Ok(None) => false,
        Ok(Some(data)) => !decode::<State>(&data).is_ok_and(|state|
            dir.file_name().is_some_and(|name| name == state.origin.as_str()) && state.pending.is_none() && !state.receipt.is_some_and(|(_, _, confirmed)| !confirmed)),
        Err(_) => true,
    }
}

fn hashes(store: &AudioStore, meta: &AudioMetadata) -> Result<Vec<[u8; 32]>> {
    let dir = store.directory(meta)?;
    meta.segments.iter().map(|segment| {
        let path = dir.join(&segment.file);
        crate::audio::store::reject_link(&path)?;
        Ok(Sha256::digest(fs::read(path)?).into())
    }).collect()
}

fn files_gone(store: &AudioStore, meta: &AudioMetadata) -> bool {
    let Ok(dir) = store.directory(meta) else { return false };
    !meta.segments.is_empty() && meta.segments.iter().all(|segment|
        fs::symlink_metadata(dir.join(&segment.file)).is_err_and(|err| err.kind() == io::ErrorKind::NotFound))
}

fn intersects(a: [i64; 2], b: [i64; 2]) -> bool {
    a[0] < b[1] && b[0] < a[1]
}

pub(super) fn prepare(
    store: &AudioStore, meta: &AudioMetadata, state: &mut State, hub: &str, device: &str, op: &str, task: &Task,
    withdraw: impl FnOnce(), checkpoint: &mut impl FnMut(),
) -> Result<String> {
    let epoch: i64 = task.epoch.parse().map_err(|_| Error::NeedsReview)?;
    let [lo, hi] = task.cut;
    let range = [epoch.checked_add(lo), epoch.checked_add(hi)];
    let [Some(lo_us), Some(hi_us)] = range else { return Err(Error::NeedsReview) };
    if !valid_id(op) || !valid_id(&task.root) || task.origin != meta.id || task.root != task.revision || task.owner != device
        || task.generation != state.generation || lo < 0 || lo >= hi || state.generation == u64::MAX
        || meta.removing_original_audio == Some(true) || meta.transcript_device.as_deref() != Some(device)
    {
        return Err(Error::NeedsReview);
    }
    let (mapping, locators) = if state.generation == 0 {
        if task.root != meta.id { return Err(Error::NeedsReview); }
        let wire = segment_mapping(store, meta, device).ok_or(Error::NeedsReview)?;
        (serde_json::from_value::<Mapping>(wire).map_err(|_| Error::NeedsReview)?,
            cut_locators(store, meta, device).ok_or(Error::NeedsReview)?)
    } else {
        if hashes(store, meta)? != state.hashes { return Err(Error::NeedsReview); }
        let fragment = state.fragments.iter().find(|f| f.record == task.root).ok_or(Error::NeedsReview)?;
        let span = [fragment.span[0].checked_sub(epoch), fragment.span[1].checked_sub(epoch)];
        let [Some(from), Some(to)] = span else { return Err(Error::NeedsReview) };
        (Mapping { manifest: state.manifest.clone(), start: micros(&meta.t_start).ok_or(Error::NeedsReview)?.to_string(),
            span: [from, to], lines: fragment.lines.clone() }, fragment.locators.clone())
    };
    if mapping.start != task.epoch || mapping.manifest != task.manifest || !intersects(mapping.span, task.cut)
        || mapping.lines.iter().filter(|line| intersects(line.span, task.cut)).ne(task.removed.iter())
        || task.removed.iter().any(|line| line.span[0] < lo || line.span[1] > hi)
    {
        return Err(Error::NeedsReview);
    }
    let expected = [[mapping.span[0], lo], [hi, mapping.span[1]]].into_iter().filter_map(|span| {
        let lines: Vec<_> = mapping.lines.iter().filter(|line| span[0] <= line.span[0] && line.span[1] <= span[1]).cloned().collect();
        (!lines.is_empty()).then_some((lines, span))
    }).collect::<Vec<_>>();
    if expected.iter().map(|(lines, _)| lines.iter().map(|line| line.line))
        .zip(&task.keep).any(|(expected, got)| expected.ne(got.iter().copied())) || expected.len() != task.keep.len() {
        return Err(Error::NeedsReview);
    }
    if let Some(old) = &state.pending {
        if old.op != op || old.hub != hub || old.device != device || old.root != task.root || old.range != [lo_us, hi_us]
            || old.expected != expected || old.locators != locators || old.commit.is_some() || old.remove.is_some()
        {
            return Err(Error::NeedsReview);
        }
    } else {
        state.manifest = mapping.manifest;
        if state.generation == 0 {
            state.kept_remainder = store.keep_after_cut(meta, device);
        }
        state.pending = Some(Pending { op: op.into(), hub: hub.into(), device: device.into(), root: task.root.clone(),
            epoch, range: [lo_us, hi_us], expected, locators, proof: None, commit: None, remove: None });
        save(store, meta, state)?;
        checkpoint();
    }
    withdraw();
    let cut = Cut::prepare(store, meta, op, [lo_us, hi_us], checkpoint)?;
    if cut.samples(meta).ne(task.samples.iter().map(|sample| (sample.id.clone(), sample.range))) { return Err(Error::NeedsReview); }
    let proof = cut.proof()?;
    let pending = state.pending.as_mut().ok_or(Error::NeedsReview)?;
    if pending.proof.as_ref().is_some_and(|old| old != &proof) { return Err(Error::NeedsReview); }
    pending.proof = Some(proof.clone());
    save(store, meta, state)?;
    checkpoint();
    Ok(proof)
}

pub(super) fn validate_commit(
    state: &State, meta: &AudioMetadata, hub: &str, device: &str, op: &str, row: &Row, seq: u64,
) -> Result<Commit> {
    let pending = state.pending.as_ref().ok_or(Error::NeedsReview)?;
    if seq == 0 || pending.hub != hub || pending.device != device || pending.op != op || pending.root != row.root
        || meta.id != row.origin || state.generation != row.generation || row.epoch != pending.epoch.to_string()
        || pending.proof.as_ref() != Some(&row.proof) || !row.versions.contains(&row.root)
        || !row.versions.iter().all(|id| valid_id(id)) || pending.expected.len() != row.fragments.len()
    {
        return Err(Error::NeedsReview);
    }
    let mut ids = std::collections::HashSet::new();
    let mut refs = std::collections::HashSet::new();
    let fragments = pending.expected.iter().zip(&row.fragments).enumerate().map(|(ordinal, ((lines, span), f))| {
        if f.ordinal != ordinal || !valid_id(&f.new_id) || !valid_reference(&f.new_ref)
            || row.versions.contains(&f.new_id) || !ids.insert(&f.new_id) || !refs.insert(&f.new_ref)
            || *span != [f.start_us, f.end_us] || state.fragments.iter().any(|part| part.reference == f.new_ref || part.record == f.new_id)
        {
            return Err(Error::NeedsReview);
        }
        let [Some(start), Some(end)] = span.map(|us| pending.epoch.checked_add(us)) else { return Err(Error::NeedsReview) };
        let offset = lines.first().ok_or(Error::NeedsReview)?.line;
        let locators = lines.iter().map(|line| {
            let mut locator = pending.locators.iter().find(|locator| locator.index == line.line).ok_or(Error::NeedsReview)?.clone();
            locator.index -= offset;
            Ok(locator)
        }).collect::<Result<Vec<_>>>()?;
        let lines = lines.iter().map(|line| Line { line: line.line - offset, span: line.span }).collect();
        Ok(Fragment { record: f.new_id.clone(), reference: f.new_ref.clone(), span: [start, end], locators, lines })
    }).collect::<Result<Vec<_>>>()?;
    Ok(Commit { seq, versions: row.versions.clone(), fragments })
}

pub(super) fn abort(store: &AudioStore, meta: &AudioMetadata, state: &mut State, hub: &str, device: &str, op: &str) -> Result<()> {
    let Some(p) = &state.pending else { return Ok(()) };
    if p.hub != hub || p.device != device || p.op != op || p.commit.is_some() || p.remove.is_some() { return Err(Error::NeedsReview); }
    if let Some(cut) = Cut::load(store, meta)? {
        if !cut.belongs_to(op) { return Err(Error::NeedsReview); }
        cut.abort(store, meta)?;
    }
    state.pending = None;
    if state.generation == 0 { state.kept_remainder = None; }
    save(store, meta, state)
}

pub(super) fn install(
    store: &AudioStore, meta: &AudioMetadata, state: &mut State, checkpoint: &mut impl FnMut(),
) -> Result<()> {
    let p = state.pending.as_ref().ok_or(Error::NeedsReview)?;
    let removed = p.remove.clone();
    let commit = p.commit.as_ref();
    // Once committed, resume only from the authenticated journal. Whole-fragment
    // deletion can stage locally because its authorization is already persisted.
    let journal = Cut::load(store, meta)?;
    if journal.as_ref().is_some_and(|cut| !cut.belongs_to(&p.op)) { return Err(Error::NeedsReview); }
    let mut cut = match (journal, &removed) {
        (Some(cut), _) if removed.is_none() || !cut.is_staging() => cut,
        (Some(_), Some(_)) => Cut::prepare(store, meta, &p.op, p.range, checkpoint)?,
        (Some(cut), None) => cut,
        (None, Some(_)) => Cut::prepare(store, meta, &p.op, p.range, checkpoint)?,
        (None, None) => return Err(Error::NeedsReview),
    };
    cut.switch(store, meta, checkpoint)?;

    let mut cleaned = meta.clone();
    cleaned.relisten = None;
    cleaned.cut_registration_pending = None;
    store.update_metadata(&cleaned)?;
    let dir = store.directory(meta)?;
    for file in crate::audio::store::PRIVATE_FILES {
        files::retry_sharing(|| match fs::remove_file(dir.join(file)) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        })?;
    }
    files::flush_directory(&dir)?;
    checkpoint();
    state.fragments.retain(|f| f.record != p.root);
    state.hashes = hashes(store, meta)?;
    if let Some(commit) = commit {
        state.generation += 1;
        state.fragments.extend(commit.fragments.iter().cloned());
        state.receipt = Some((p.op.clone(), commit.seq, false));
    }
    if let Some(reference) = removed { state.removed.push(reference); }
    // The encrypted cut state publishes the new grant and the surviving
    // fragments together, including on crash recovery. Never reuse a grant
    // for erased samples or after the last surviving fragment is removed.
    if state.fragments.is_empty() {
        state.kept_remainder = None;
    } else if let Some(proof) = &mut state.kept_remainder {
        store.rebind_remainder(meta, proof, &state.hashes)?;
    }

    // Install the index before discarding the replacement journal. The journal
    // itself remains a fence if the process exits between these two writes.
    state.journal_op = Some(p.op.clone());
    state.pending = None;
    save(store, meta, state)?;
    checkpoint();
    cut.finish(store, meta)?;
    checkpoint();
    Ok(())
}

pub(super) fn recover(
    store: &AudioStore, meta: &AudioMetadata, state: &mut State, checkpoint: &mut impl FnMut(),
) -> Result<bool> {
    if let Some(p) = &state.pending {
        if p.commit.is_some() || p.remove.is_some() {
            install(store, meta, state, checkpoint)?;
            return Ok(true);
        }
    } else if let Some(cut) = Cut::load(store, meta)? {
        if hashes(store, meta)? != state.hashes || !state.journal_op.as_ref().is_some_and(|op| cut.belongs_to(op))
        { return Err(Error::NeedsReview); }
        cut.finish(store, meta)?;
        return Ok(true);
    }
    Ok(false)
}

pub(crate) fn valid_reference(reference: &str) -> bool {
    reference.strip_prefix("cut-").is_some_and(valid_id)
}

pub(crate) fn fragment(store: &AudioStore, reference: &str) -> std::result::Result<Option<(AudioMetadata, Fragment)>, StoreError> {
    if !valid_reference(reference) { return Ok(None); }
    let mut found = None;
    for meta in store.cut_conversations()?.conversations {
        let Ok(state) = load(store, &meta) else { continue };
        if let Some(part) = state.fragments.into_iter().find(|f| f.reference == reference) {
            if store.cut_fenced(&meta) { return Err(StoreError::Busy); }
            if found.is_some() { return Err(StoreError::Crypto); }
            found = Some((meta, part));
        }
    }
    Ok(found)
}

pub(crate) fn fragment_roots(store: &AudioStore, roots: &[String]) -> Vec<(AudioMetadata, Fragment)> {
    let Ok(scan) = store.cut_conversations() else { return Vec::new() };
    scan.conversations.into_iter().filter(|meta| !store.cut_fenced(meta)).flat_map(|meta| {
        let fragments = load(store, &meta).map(|state| state.fragments).unwrap_or_default();
        fragments.into_iter().filter(|part| roots.contains(&part.record)).map(move |part| (meta.clone(), part))
    }).collect()
}

pub(crate) fn is_replaced(store: &AudioStore, meta: &AudioMetadata) -> bool {
    load(store, meta).map_or(true, |state| state.generation != 0)
}

pub(crate) fn remainder_proof(store: &AudioStore, meta: &AudioMetadata) -> std::result::Result<Option<Proof>, StoreError> {
    let state = load(store, meta).map_err(|_| StoreError::Crypto)?;
    if state.generation == 0 || state.fragments.is_empty() || state.pending.is_some() { return Ok(None); }
    Ok(state.kept_remainder)
}

pub(crate) fn release_remainder(store: &AudioStore, meta: &AudioMetadata, grant: [u8; 16]) -> std::result::Result<(), StoreError> {
    let mut state = load(store, meta).map_err(|_| StoreError::Crypto)?;
    if store.cut_fenced(meta) || state.generation == 0 || state.kept_remainder.take().map(|proof| proof.grant) != Some(grant) {
        return Err(StoreError::Busy);
    }
    save(store, meta, &state).map_err(|_| StoreError::Crypto)?;
    if remainder_proof(store, meta)?.is_some() { return Err(StoreError::Crypto); }
    Ok(())
}

pub(crate) fn remove_fragments(
    store: &AudioStore, ids: &[String], device: &str,
) -> std::result::Result<Vec<String>, StoreError> {
    let mut done = Vec::new();
    let mut missing: Vec<_> = ids.iter().filter(|id| valid_reference(id)).collect();
    if missing.is_empty() { return Ok(done); }
    let scan = store.cut_conversations()?;
    // A recording that cannot be read, or whose deletion is not finished, may still hold a requested fragment.
    let mut settled = scan.unreadable == 0;
    for meta in scan.conversations {
        if meta.transcript_device.as_deref() != Some(device) { continue; }
        let Ok(mut state) = load(store, &meta) else { settled = false; continue };
        if store.cut_fenced(&meta) {
            if state.pending.as_ref().is_some_and(|p| p.remove.is_some()) {
                let _ = recover(store, &meta, &mut state, &mut || {});
            }
            if store.cut_fenced(&meta) { settled = false; continue; }
        }
        for id in ids {
            if state.removed.contains(id) {
                missing.retain(|missing| *missing != id);
                done.push(id.clone());
                continue;
            }
            let Some(part) = state.fragments.iter().find(|f| &f.reference == id) else { continue };
            missing.retain(|missing| *missing != id);
            if files_gone(store, &meta) {
                // Clearing space already took every file of this recording, and the fragment's sound with them.
                state.fragments.retain(|f| &f.reference != id);
                state.removed.push(id.clone());
                if save(store, &meta, &state).is_err() { settled = false; break; }
                done.push(id.clone());
                continue;
            }
            if !hashes(store, &meta).is_ok_and(|current| current == state.hashes) { continue; }
            state.pending = Some(Pending { op: part.record.clone(), hub: String::new(), device: device.into(),
                root: part.record.clone(), epoch: 0, range: part.span, expected: Vec::new(), locators: Vec::new(), proof: None,
                commit: None, remove: Some(id.clone()) });
            // The rest of this recording's requests stay unchecked, so none of them may be reported as gone.
            if save(store, &meta, &state).is_err() || install(store, &meta, &mut state, &mut || {}).is_err() {
                settled = false;
                break;
            }
            done.push(id.clone());
        }
    }
    // Otherwise the sound went with its whole recording, for example when the retention period ended.
    if settled { done.extend(missing.into_iter().cloned()); }
    Ok(done)
}
