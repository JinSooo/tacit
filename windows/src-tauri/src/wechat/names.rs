use super::ChatView;
use fancy_regex::Regex;
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::OnceLock;
use unicode_segmentation::UnicodeSegmentation;

// Foundation's .whitespaces includes Unicode space separators, tab and zero-width space.
pub(super) fn foundation_horizontal_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200b}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}

pub(super) fn foundation_whitespace(c: char) -> bool {
    c.is_whitespace() || c == '\u{200b}'
}

pub(super) fn key(name: &str) -> String {
    name.chars()
        .filter(|&c| !foundation_whitespace(c))
        .collect()
}

fn alphanumerics() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // CharacterSet.alphanumerics also contains combining marks.
    RE.get_or_init(|| Regex::new(r"[\p{L}\p{M}\p{N}]+").unwrap())
}

pub(super) fn normalized(text: &str) -> String {
    alphanumerics()
        .find_iter(text)
        .filter_map(Result::ok)
        .map(|part| part.as_str())
        .collect()
}

fn is_cjk(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
        | '\u{20000}'..='\u{323af}')
}

pub(super) fn normalize(name: &str) -> String {
    let mut result = String::new();
    for word in name.split_whitespace() {
        if let (Some(last), Some(first)) = (result.chars().next_back(), word.chars().next()) {
            let alphanumeric = |c: char| {
                alphanumerics()
                    .is_match(c.encode_utf8(&mut [0; 4]))
                    .unwrap_or(false)
            };
            if !((is_cjk(last) && alphanumeric(first)) || (is_cjk(first) && alphanumeric(last))) {
                result.push(' ');
            }
        }
        result.push_str(word);
    }
    result
}

pub(super) fn is_file_preview(title: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "zip", "rar", "7z", "gz", "png",
        "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tif", "tiff", "mp4", "mov", "avi", "mkv",
        "mp3", "wav", "csv", "rtf", "pages", "numbers", "key",
    ];
    let file = title
        .trim_matches(foundation_whitespace)
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    file.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty() && EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
    })
}

pub(super) fn is_valid(name: &str) -> bool {
    let name = name.trim_matches(foundation_whitespace);
    let Some(first) = name.chars().next() else {
        return false;
    };
    const NAVIGATION: &str = "←→↑↓↔↕↖↗↘↙‹›<>〈〉《》❮❯❬❭⟨⟩＜＞⬅➡◀▶◁▷⏴⏵";
    !NAVIGATION.contains(first)
        && !matches!(first, '\u{2190}'..='\u{21ff}')
        && !is_file_preview(name)
        && (alphanumerics().is_match(name).unwrap_or(false) || name.chars().any(is_cjk))
}

pub(super) fn chat_title(title: &str) -> Option<(String, bool)> {
    static GROUP_SUFFIX: OnceLock<Regex> = OnceLock::new();
    let suffix = GROUP_SUFFIX.get_or_init(|| Regex::new(r"\s*[（(]\d+[）)]$").unwrap());
    let title = title.trim_matches(foundation_whitespace);
    let group = suffix.find(title).ok().flatten();
    let display = normalize(group.map_or(title, |suffix| &title[..suffix.start()]));
    is_valid(&display).then_some((display, group.is_some()))
}

pub(super) fn grapheme_count(text: &str) -> usize {
    text.graphemes(true).count()
}

pub(super) fn same_text(a: &str, b: &str) -> bool {
    let (a, b) = (normalized(a), normalized(b));
    let (x, y) = (
        a.graphemes(true).collect::<Vec<_>>(),
        b.graphemes(true).collect::<Vec<_>>(),
    );
    if x.len().min(y.len()) < 20 {
        return x == y;
    }
    within_edit_distance(&x, &y, (x.len().max(y.len()) / 20).max(1))
}

/// Consecutive screenshots of one long message can misread two characters, even below 40 characters.
pub(super) fn same_recent_text(a: &str, b: &str) -> bool {
    let (x, y) = (normalized(a), normalized(b));
    let (x, y) = (
        x.graphemes(true).collect::<Vec<_>>(),
        y.graphemes(true).collect::<Vec<_>>(),
    );
    x.len().min(y.len()) >= 20
        && message_marks(a) == message_marks(b)
        && within_edit_distance(&x, &y, (x.len().max(y.len()) / 20).max(2))
}

/// Every number with its sign, currency and arithmetic, then every `?` and `!`: what `normalized` drops although it
/// changes the meaning. Each number stays apart, so "1 23" and "12 3" differ. Same rule as `messageMarks` on the Mac.
pub(super) fn message_marks(text: &str) -> Vec<String> {
    static AMOUNTS: OnceLock<Regex> = OnceLock::new();
    let amounts = AMOUNTS.get_or_init(|| {
        let amount = r"[+-]?\s*[$¥€£]?\s*[+-]?\s*(?:\d+(?:[.,:]\d+)*|\.\d+)\s*%?(?:\s*[$¥€£])?";
        Regex::new(&format!(r"{amount}(?:\s*[-+*/×÷]\s*{amount})*")).unwrap()
    });
    let text = icu_normalizer::ComposingNormalizerBorrowed::new_nfkc()
        .normalize(text)
        .replace(['−', '–', '—'], "-");
    amounts
        .find_iter(&text)
        .filter_map(Result::ok)
        .map(|found| {
            let found = found.as_str().chars();
            found.filter(|&c| !foundation_whitespace(c)).collect()
        })
        .chain(text.matches(['?', '!']).map(str::to_owned))
        .collect()
}

pub(super) fn near(a: &str, b: &str) -> bool {
    static DIGITS: OnceLock<Regex> = OnceLock::new();
    let (x, y) = (
        a.graphemes(true).collect::<Vec<_>>(),
        b.graphemes(true).collect::<Vec<_>>(),
    );
    if x == y {
        return true;
    }
    if x.len().min(y.len()) < 2 {
        return false;
    }
    let digits = DIGITS.get_or_init(|| Regex::new(r"\d+").unwrap());
    if digits.replace_all(a, "") == digits.replace_all(b, "") {
        return false;
    }
    let limit = if x.len().max(y.len()) >= 6 { 2 } else { 1 };
    within_edit_distance(&x, &y, limit)
}

fn within_edit_distance(x: &[&str], y: &[&str], limit: usize) -> bool {
    if x.len().abs_diff(y.len()) > limit {
        return false;
    }
    let mut previous: Vec<_> = (0..=y.len()).collect();
    let mut current = vec![limit + 1; y.len() + 1];
    for (index, a) in x.iter().enumerate() {
        let row = index + 1;
        current.fill(limit + 1);
        current[0] = row;
        let left = row.saturating_sub(limit).max(1);
        let right = (row + limit).min(y.len());
        for col in left..=right {
            let insert = current[col - 1] + 1;
            let delete = previous[col] + 1;
            let replace = previous[col - 1] + usize::from(*a != y[col - 1]);
            current[col] = insert.min(delete).min(replace);
        }
        if current.iter().all(|&cost| cost > limit) {
            return false;
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[y.len()] <= limit
}

const OWNER_LIMIT: usize = 5000;
const OWNER_EVICT_COUNT: usize = 1000;

/// Merge near spellings only when a time-stamped message supports the merge.
#[derive(Default)]
pub(super) struct ChatNameResolver {
    sidebar_votes: HashMap<String, usize>,
    cluster_of_name: HashMap<String, usize>,
    // Preserve first-seen order to break ties between spellings.
    votes: Vec<Vec<(String, usize)>>,
    owner: HashMap<[u8; 32], usize>,
    owner_order: VecDeque<[u8; 32]>,
    merged_into: HashMap<usize, usize>,
}

impl ChatNameResolver {
    pub(super) fn resolve(&mut self, view: &ChatView) -> (String, usize) {
        let chat_key = key(&view.chat);
        let mut cluster = self.cluster_of_name.get(&chat_key).copied();
        let contents: Vec<_> = view
            .messages
            .iter()
            .filter(|message| !message.shown_time.is_empty())
            .map(|message| {
                let text = normalized(&message.pass1_text);
                let strong = grapheme_count(&text) >= 4;
                let content = format!(
                    "{}\0{text}\0{}",
                    u8::from(message.from_me),
                    message.shown_time
                );
                // Exact matching only needs an identity, not a copy of the raw OCR text.
                (<[u8; 32]>::from(Sha256::digest(content.as_bytes())), strong)
            })
            .collect();
        let mut hits: BTreeMap<usize, (usize, bool)> = BTreeMap::new();
        for (content, strong) in &contents {
            if let Some(owner) = self.owner.get(content).map(|&id| self.root(id)) {
                if Some(owner) != cluster {
                    let hit = hits.entry(owner).or_default();
                    hit.0 += 1;
                    hit.1 |= strong;
                }
            }
        }
        for (other, (count, strong)) in hits {
            if (strong || count >= 2)
                && self.votes[other]
                    .iter()
                    .any(|(name, _)| near(&key(name), &chat_key))
            {
                match cluster {
                    Some(current) => self.merge(other, current),
                    None => cluster = Some(other),
                }
            }
        }
        let id = cluster.unwrap_or_else(|| {
            self.votes.push(Vec::new());
            self.votes.len() - 1
        });
        self.cluster_of_name.insert(chat_key, id);
        self.add_votes(id, view.chat.clone(), 1);
        for (content, _) in contents {
            if self.owner.insert(content, id).is_none() {
                self.owner_order.push_back(content);
            }
        }
        if self.owner_order.len() > OWNER_LIMIT {
            let drop = OWNER_EVICT_COUNT.min(self.owner_order.len());
            for old in self.owner_order.drain(..drop) {
                self.owner.remove(&old);
            }
        }
        if view.sidebar_name {
            *self.sidebar_votes.entry(view.chat.clone()).or_default() += 1;
        }
        let best = self.votes[id]
            .iter()
            .enumerate()
            .max_by_key(|&(index, (name, votes))| {
                (self.sidebar_votes.get(name).copied().unwrap_or(0), *votes, Reverse(index))
            })
            .map_or(&view.chat, |(_, (name, _))| name);
        (best.clone(), id)
    }

    pub(super) fn root(&self, mut id: usize) -> usize {
        while let Some(&next) = self.merged_into.get(&id) {
            id = next;
        }
        id
    }

    fn add_votes(&mut self, id: usize, spelling: String, count: usize) {
        if let Some((_, votes)) = self.votes[id]
            .iter_mut()
            .find(|(name, _)| name == &spelling)
        {
            *votes += count;
        } else {
            self.votes[id].push((spelling, count));
        }
    }

    fn merge(&mut self, other: usize, target: usize) {
        for (spelling, votes) in std::mem::take(&mut self.votes[other]) {
            self.add_votes(target, spelling, votes);
        }
        for id in self.cluster_of_name.values_mut().filter(|id| **id == other) {
            *id = target;
        }
        self.merged_into.insert(other, target);
    }
}
