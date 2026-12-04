use super::{names, time, ChatView, Message};
use chrono::{DateTime, TimeZone};
use std::collections::HashMap;
use std::ops::Range;

const SPAN_SECS: i64 = 5 * 60;
const LIVE_WINDOW_SECS: i64 = 30;
const MESSAGE_LIMIT: usize = 200;
const CHAT_LIMIT: usize = 50;
const OWN_SENDER_KEY: &str = "\u{1}me";

/// A message with a resolved timestamp. `message.shown_time` carries the owning separator's
/// original UI wording even after that separator has scrolled out of view.
pub(super) struct DatedMessage {
    pub(super) message: Message,
    /// Owning separator in local `yyyy-MM-dd HH:mm` form.
    pub(super) separator: String,
    /// Message timestamp in whole Unix seconds.
    pub(super) at: i64,
}

#[derive(Clone)]
struct Group {
    separator: i64,
    minute: String,
    shown: String,
}

#[derive(Clone)]
struct Known {
    who: String,
    text: String,
    key: String,
    key_len: usize,
    group: Group,
    at: i64,
    seen: i64,
}

/// Assigns timestamps to one WeChat screen at a time (in-memory only), ported from Mac's
/// `WeChatTimes`. Messages under a visible separator use it directly; messages above the first
/// separator inherit a remembered separator only when they connect unambiguously to prior reads
/// of the same chat. Shared cases live in `schema/fixtures/wechat-times.json`.
#[derive(Default)]
pub(super) struct WeChatTimes {
    /// Keyed by `ChatNameResolver` cluster id; entries within a chat are ordered earliest first.
    chats: HashMap<usize, Vec<Known>>,
}

impl WeChatTimes {
    /// Return all messages whose timestamp can be determined, from top to bottom.
    pub(super) fn date<Tz: TimeZone>(
        &mut self,
        view: &ChatView,
        chat: usize,
        now: &DateTime<Tz>,
    ) -> Vec<DatedMessage> {
        let rows = &view.messages;
        let now_sec = now.timestamp();
        let mut known = self.chats.remove(&chat).unwrap_or_default();
        let keys: Vec<_> = rows.iter().map(|r| names::normalized(&r.pass1_text)).collect();
        let key_lens: Vec<_> = keys.iter().map(|k| names::grapheme_count(k)).collect();
        let same: Vec<Vec<bool>> = rows
            .iter()
            .enumerate()
            .map(|(i, row)| {
                let row_who = who(view.is_group, row);
                known
                    .iter()
                    .map(|k| k.who == row_who && same_message(k, &row.pass1_text, &keys[i], key_lens[i]))
                    .collect()
            })
            .collect();

        // Visible separators. WeChat orders messages top-to-bottom, so a separator missing its
        // "Yesterday" prefix cannot be later than a morning separator below it.
        let mut groups: Vec<Option<Group>> = vec![None; rows.len()];
        let mut latest = now_sec + 60;
        for (i, row) in rows.iter().enumerate().rev() {
            let Some(at) = time::resolve(&row.shown_time, now) else { continue };
            let sep = at.timestamp();
            if sep > latest { continue; }
            latest = sep;
            groups[i] = Some(Group {
                separator: sep,
                minute: at.naive_local().format("%Y-%m-%d %H:%M").to_string(),
                shown: row.shown_time.clone(),
            });
        }

        // Messages above the first visible separator (or when the whole screen has none):
        // there is no separator between them, so they share the group of any anchored message.
        let top = rows.iter().take_while(|r| r.shown_time.is_empty()).count();
        let anchors: Vec<_> = (0..top)
            .map(|i| anchor(i, top, &same, key_lens[i] >= 4, &known))
            .collect();
        if anchors.iter().any(Option::is_some) {
            for (i, slot) in groups[..top].iter_mut().enumerate() {
                let above = anchors[..=i].iter().rev().find_map(Option::as_ref);
                let below = anchors[i..].iter().find_map(Option::as_ref);
                let Some(group) = above.or(below) else { continue };
                if below.is_some_and(|b| b.separator != group.separator)
                    || (top < rows.len() && group.separator >= latest)
                {
                    continue;
                }
                *slot = Some(group.clone());
            }
        }

        // Align against remembered messages per separator group; known messages keep their time.
        let mut matched: Vec<Option<usize>> = vec![None; rows.len()];
        let mut order = vec![0usize; rows.len()];
        let mut start = 0;
        while start < rows.len() {
            let Some(group) = groups[start].as_ref() else {
                start += 1;
                continue;
            };
            let sep = group.separator;
            let end = (start..rows.len())
                .find(|&i| groups[i].as_ref().map(|g| g.separator) != Some(sep))
                .unwrap_or(rows.len());
            for (idx, slot) in order[start..end].iter_mut().enumerate() { *slot = idx; }
            let candidates: Vec<_> = known
                .iter()
                .enumerate()
                .filter_map(|(j, k)| (k.group.separator == sep).then_some(j))
                .collect();
            align(start..end, &candidates, &same, &mut matched);
            for (slot, &m) in groups[start..end].iter_mut().zip(&matched[start..end]) {
                if let Some(j) = m { *slot = Some(known[j].group.clone()); }
            }
            start = end;
        }
        let first = matched.iter().position(Option::is_some).unwrap_or(rows.len());
        let last = matched.iter().rposition(Option::is_some);
        // The very top bubble may only be half visible; wait until it appears in full.
        if top > 0 && matched[0].is_none() && first < rows.len() { groups[0] = None; }

        // Latest allowed timestamp for each row: not after `now`, below separators, or next row.
        let mut limit = now_sec;
        let mut upper = vec![now_sec; rows.len()];
        for i in (0..rows.len()).rev() {
            let Some(group) = groups[i].as_ref() else { continue };
            upper[i] = matched[i].map_or(limit, |j| known[j].at);
            limit = limit.min(upper[i]) - 1;
            if order[i] == 0 && i >= top { limit = limit.min(group.separator - 1); }
        }

        // If the last previously-seen message is still on screen and recent, rows below it are live.
        let live = last.is_some_and(|l| (0..=LIVE_WINDOW_SECS).contains(&(now_sec - known[matched[l].unwrap()].seen)));
        let mut out = Vec::new();
        let mut fresh = Vec::new();
        for (i, row) in rows.iter().enumerate() {
            let Some(group) = groups[i].as_ref() else { continue };
            let mut message = row.clone();
            message.shown_time = group.shown.clone();
            let at = if let Some(j) = matched[i] {
                known[j].seen = now_sec;
                known[j].at
            } else {
                let arrived = live
                    && last.is_some_and(|l| i > l)
                    && (0..=SPAN_SECS).contains(&(now_sec - group.separator));
                // Messages above a known row are only known to precede it; pack right before it.
                let wanted = if arrived || (i < top && i < first) {
                    now_sec
                } else {
                    group.separator + order[i] as i64
                };
                let previous = out.last().map(|d: &DatedMessage| d.at);
                let earliest = previous.map_or(wanted, |p| wanted.max(p + 1));
                // When seconds run out, share the previous second instead of going backwards.
                let at = earliest.min(upper[i]).max(previous.unwrap_or(i64::MIN));
                fresh.push(Known {
                    who: who(view.is_group, &message).to_owned(),
                    text: message.pass1_text.clone(),
                    key: keys[i].clone(),
                    key_len: key_lens[i],
                    group: group.clone(),
                    at,
                    seen: now_sec,
                });
                at
            };
            out.push(DatedMessage { message, separator: group.minute.clone(), at });
        }
        for item in fresh { insert_known(&mut known, item); }
        self.remember(known, chat);
        out
    }

    /// Carry over remembered entries when `ChatNameResolver` merges older cluster ids into `target`.
    pub(super) fn merge_absorbed(&mut self, target: usize, root: impl Fn(usize) -> usize) {
        let absorbed: Vec<_> = self
            .chats
            .keys()
            .copied()
            .filter(|&id| id != target && root(id) == target)
            .collect();
        if absorbed.is_empty() { return; }
        let mut known = self.chats.remove(&target).unwrap_or_default();
        for old in absorbed {
            for item in self.chats.remove(&old).unwrap_or_default() {
                if !known.iter().any(|k| {
                    k.group.separator == item.group.separator
                        && k.who == item.who
                        && same_message(k, &item.text, &item.key, item.key_len)
                }) {
                    insert_known(&mut known, item);
                }
            }
        }
        self.remember(known, target);
    }

    fn remember(&mut self, mut known: Vec<Known>, chat: usize) {
        if known.len() > MESSAGE_LIMIT {
            // Keep the most recently seen entries so scrolling up through old screens still connects.
            let mut seen_times: Vec<_> = known.iter().map(|k| k.seen).collect();
            let split = known.len() - MESSAGE_LIMIT;
            let cutoff = *seen_times.select_nth_unstable(split).1;
            known.retain(|k| k.seen >= cutoff);
            let mut excess = known.len().saturating_sub(MESSAGE_LIMIT);
            if excess > 0 {
                known.retain(|k| if excess > 0 && k.seen == cutoff { excess -= 1; false } else { true });
            }
        }
        if known.is_empty() { return; }
        self.chats.insert(chat, known);
        if self.chats.len() > CHAT_LIMIT {
            if let Some(&idle) = self
                .chats
                .iter()
                .filter(|&(&id, _)| id != chat)
                .min_by_key(|&(_, list)| list.iter().map(|k| k.seen).max().unwrap_or(i64::MIN))
                .map(|(id, _)| id)
            {
                self.chats.remove(&idle);
            }
        }
    }
}

fn insert_known(known: &mut Vec<Known>, item: Known) {
    let pos = known.iter().position(|k| k.at > item.at).unwrap_or(known.len());
    known.insert(pos, item);
}

fn who(is_group: bool, message: &Message) -> &str {
    if message.from_me {
        OWN_SENDER_KEY
    } else if is_group {
        message.sender.as_deref().unwrap_or_default()
    } else {
        ""
    }
}

/// OCR jitter falls back to `names::same_text`. Emoji-only messages (empty normalized key)
/// require exact equality so two different emojis do not match.
fn same_message(known: &Known, text: &str, key: &str, key_len: usize) -> bool {
    if known.key == key {
        return !key.is_empty() || known.text == text;
    }
    known.key_len.min(key_len) >= 20 && names::same_text(&known.key, key)
}

/// Check whether an undated row `i` connects to remembered history: either an adjacent row also
/// matches, or it has >= 4 graphemes and matches uniquely. Rejects short coincidences whose
/// neighbors in the same separator group disagree.
fn anchor(i: usize, top: usize, same: &[Vec<bool>], long: bool, known: &[Known]) -> Option<Group> {
    let run = |j: usize, step: isize| -> (usize, bool) {
        let (mut n, mut ri, mut rj) = (0usize, i as isize + step, j as isize + step);
        let same_group = |cur_j: isize| -> bool {
            cur_j >= 0
                && (cur_j as usize) < known.len()
                && known[cur_j as usize].group.separator == known[(cur_j - step) as usize].group.separator
        };
        while ri >= 0 && (ri as usize) < top && same_group(rj) && same[ri as usize][rj as usize] {
            n += 1;
            ri += step;
            rj += step;
        }
        // The top bubble may be half visible, so a mismatch at row 0 does not break the run.
        (n, ri >= 1 && (ri as usize) < top && same_group(rj))
    };

    let hits: Vec<_> = same[i].iter().enumerate().filter_map(|(j, &eq)| eq.then_some(j)).collect();
    let runs: Vec<_> = hits
        .iter()
        .filter_map(|&j| {
            let (up_len, up_broken) = run(j, -1);
            let (down_len, down_broken) = run(j, 1);
            let length = 1 + up_len + down_len;
            let ok = (length >= 2 || (hits.len() == 1 && long))
                && (length >= 3 || (!up_broken && !down_broken));
            ok.then_some((&known[j].group, length))
        })
        .collect();
    let max_len = runs.iter().map(|&(_, len)| len).max()?;
    let mut best = runs.into_iter().filter(|&(_, len)| len == max_len).map(|(g, _)| g);
    let first = best.next()?;
    best.all(|g| g.separator == first.separator).then(|| first.clone())
}

/// Align one group on its longest contiguous matching run (ties go to the later known run),
/// then recursively align above and below.
fn align(rows: Range<usize>, known: &[usize], same: &[Vec<bool>], matched: &mut [Option<usize>]) {
    let mut best = (0usize, 0usize, 0usize);
    for i in rows.clone() {
        for k in 0..known.len() {
            let mut n = 0;
            while i + n < rows.end && k + n < known.len() && same[i + n][known[k + n]] { n += 1; }
            if n > best.2 || (n == best.2 && n > 0 && k > best.1) { best = (i, k, n); }
        }
    }
    let (best_row, best_known, best_len) = best;
    if best_len == 0 { return; }
    for (slot, &known_idx) in matched[best_row..best_row + best_len]
        .iter_mut()
        .zip(&known[best_known..best_known + best_len])
    {
        *slot = Some(known_idx);
    }
    align(rows.start..best_row, &known[..best_known], same, matched);
    align(best_row + best_len..rows.end, &known[best_known + best_len..], same, matched);
}
