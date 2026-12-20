use super::forward_format::{parse, Message};
use chrono::TimeZone;
use flate2::{Decompress, FlushDecompress, Status};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const TEXT_LIMIT: usize = 16 * 1024 * 1024;
const TRANSCRIPTS: [&str; 3] = ["聊天记录.txt", "Chat History.txt", "聊天記錄.txt"];
const LOCAL: u32 = 0x04034b50;
const CENTRAL: u32 = 0x02014b50;
const END: u32 = 0x06054b50;

struct Entry {
    raw_name: Vec<u8>,
    flags: u16,
    method: u16,
    crc: u32,
    packed: usize,
    unpacked: usize,
    offset: usize,
    zip64: bool,
}

pub(super) fn read(path: &Path, zone: &impl TimeZone) -> Option<Vec<Message>> {
    if !path.metadata().ok()?.is_file() {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len().try_into().ok()?;
    archive(&mut file, size, zone)
}

fn archive(file: &mut impl ReadSeek, size: usize, zone: &impl TimeZone) -> Option<Vec<Message>> {
    if size < 26 || u32_at(&bytes(file, 0, 4)?, 0) != LOCAL {
        return None;
    }
    let tail_start = size.saturating_sub(22 + u16::MAX as usize);
    let tail = bytes(file, tail_start, size - tail_start)?;
    let end = (0..=tail.len() - 22).rev().find(|&at| {
        u32_at(&tail, at) == END && at + 22 + u16_at(&tail, at + 20) as usize == tail.len()
    })?;
    let count = u16_at(&tail, end + 10);
    let length = u32_at(&tail, end + 12);
    let directory = u32_at(&tail, end + 16);
    let directory_end = tail_start + end;
    if u16_at(&tail, end + 4) != 0
        || u16_at(&tail, end + 6) != 0
        || u16_at(&tail, end + 8) != count
        || count == 0
        || count == u16::MAX
        || length == u32::MAX
        || directory == u32::MAX
        || directory < 4
        || (directory as usize).checked_add(length as usize)? != directory_end
        || u32::from(count) > length / 46
    {
        return None;
    }

    let directory = directory as usize;
    let mut at = directory;
    let mut entries = Vec::new();
    let mut root = None;
    let mut nested = None;
    for _ in 0..count {
        if directory_end.checked_sub(at)? < 46 {
            return None;
        }
        let header = bytes(file, at, 46)?;
        if u32_at(&header, 0) != CENTRAL {
            return None;
        }
        let name_len = u16_at(&header, 28) as usize;
        let extra_len = u16_at(&header, 30) as usize;
        let fields = at + 46;
        at = fields.checked_add(name_len + extra_len + u16_at(&header, 32) as usize)?;
        if at > directory_end {
            return None;
        }
        let raw_name = bytes(file, fields, name_len)?;
        let flags = u16_at(&header, 8);
        let Some(name) = decode(&raw_name, flags & 0x0800 != 0)
            .filter(|name| name.to_lowercase().ends_with(".txt"))
        else {
            continue;
        };
        let extra = bytes(file, fields + name_len, extra_len)?;
        let packed = u32_at(&header, 20);
        let unpacked = u32_at(&header, 24);
        let offset = u32_at(&header, 42);
        let zip64 = [packed, unpacked, offset].contains(&u32::MAX) || has_zip64(&extra);
        if u16_at(&header, 34) != 0 && !zip64 {
            return None;
        }
        if TRANSCRIPTS.contains(&name.as_ref()) {
            root.get_or_insert(entries.len());
        } else if name
            .rsplit(['/', '\\'])
            .next()
            .is_some_and(|leaf| TRANSCRIPTS.contains(&leaf))
        {
            nested.get_or_insert(entries.len());
        }
        entries.push(Entry {
            raw_name,
            flags,
            method: u16_at(&header, 10),
            crc: u32_at(&header, 16),
            packed: packed as usize,
            unpacked: unpacked as usize,
            offset: offset as usize,
            zip64,
        });
    }
    if at != directory_end {
        return None;
    }
    if let Some(exact) = root.or(nested) {
        return transcript(file, &entries[exact], directory, zone);
    }
    // Select the first longest valid transcript, as the Mac does for unnamed exports.
    let mut best: Option<Vec<Message>> = None;
    for entry in entries {
        if let Some(messages) = transcript(file, &entry, directory, zone) {
            if best.as_ref().is_none_or(|best| messages.len() > best.len()) {
                best = Some(messages);
            }
        }
    }
    best
}

fn transcript(
    file: &mut impl ReadSeek,
    entry: &Entry,
    directory: usize,
    zone: &impl TimeZone,
) -> Option<Vec<Message>> {
    if entry.zip64
        || entry.flags & 0x2041 != 0
        || entry.unpacked > TEXT_LIMIT
        || directory.checked_sub(entry.offset)? < 30
        || !matches!(entry.method, 0 | 8)
    {
        return None;
    }
    let local = bytes(file, entry.offset, 30)?;
    let name_len = u16_at(&local, 26) as usize;
    let extra_len = u16_at(&local, 28) as usize;
    let fields = entry.offset + 30;
    let start = fields.checked_add(name_len + extra_len)?;
    if u32_at(&local, 0) != LOCAL
        || u16_at(&local, 6) != entry.flags
        || u16_at(&local, 8) != entry.method
        || u32_at(&local, 18) == u32::MAX
        || u32_at(&local, 22) == u32::MAX
        || entry.packed > directory.checked_sub(start)?
        || name_len != entry.raw_name.len()
        || bytes(file, fields, name_len)? != entry.raw_name
        || has_zip64(&bytes(file, fields + name_len, extra_len)?)
    {
        return None;
    }
    let data = if entry.method == 0 {
        if entry.packed != entry.unpacked {
            return None;
        }
        bytes(file, start, entry.packed)?
    } else {
        file.seek(SeekFrom::Start(start as u64)).ok()?;
        inflate(file.take(entry.packed as u64), entry.packed, entry.unpacked)?
    };
    if crc32fast::hash(&data) != entry.crc {
        return None;
    }
    parse(&decode(&data, false)?, zone)
}

fn inflate(mut file: impl Read, packed: usize, unpacked: usize) -> Option<Vec<u8>> {
    let mut stream = Decompress::new(false);
    let mut result = Vec::with_capacity(unpacked + 1);
    let mut input = [0; 64 * 1024];
    let mut remaining = packed;
    while remaining > 0 {
        let count = remaining.min(input.len());
        file.read_exact(&mut input[..count]).ok()?;
        remaining -= count;
        let mut consumed = 0;
        loop {
            let before = stream.total_in();
            let status = stream
                .decompress_vec(&input[consumed..count], &mut result, FlushDecompress::None)
                .ok()?;
            consumed += (stream.total_in() - before) as usize;
            if result.len() > unpacked {
                return None;
            }
            if status == Status::StreamEnd {
                return (remaining == 0 && consumed == count && result.len() == unpacked)
                    .then_some(result);
            }
            if consumed == count {
                break;
            }
            if stream.total_in() == before {
                return None;
            }
        }
    }
    None
}

fn has_zip64(extra: &[u8]) -> bool {
    let mut at = 0;
    while at + 4 <= extra.len() {
        if u16_at(extra, at) == 1 {
            return true;
        }
        at += 4 + u16_at(extra, at + 2) as usize;
    }
    false
}

fn decode(data: &[u8], utf8_only: bool) -> Option<std::borrow::Cow<'_, str>> {
    std::str::from_utf8(data).ok().map(Into::into).or_else(|| {
        if utf8_only {
            return None;
        }
        encoding_rs::GB18030.decode_without_bom_handling_and_without_replacement(data)
    })
}

trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

fn bytes(file: &mut impl ReadSeek, at: usize, count: usize) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(at as u64)).ok()?;
    let mut result = vec![0; count];
    file.read_exact(&mut result).ok()?;
    Some(result)
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(bytes[at..at + 2].try_into().unwrap())
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}
