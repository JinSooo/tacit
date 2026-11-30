use super::names::foundation_horizontal_whitespace;
use chrono::{DateTime, Datelike, Days, NaiveDate, TimeDelta, TimeZone, Weekday};
use fancy_regex::Regex;
use std::sync::OnceLock;

/// Collapse spaces that Windows OCR inserts inside timestamps (e.g. `"1 7 ： 45"` -> `"17:45"`,
/// `"1 1 / 0 3 0 9 ： 5 7"` -> `"11/03 09:57"`) while leaving non-time text untouched.
pub(super) fn clean(text: &str) -> String {
    static SEP_SPACE: OnceLock<Regex> = OnceLock::new();
    static YEAR_BEFORE_SEP: OnceLock<Regex> = OnceLock::new();
    static BEFORE_SEP: OnceLock<Regex> = OnceLock::new();
    static AFTER_SEP: OnceLock<Regex> = OnceLock::new();
    static FULLWIDTH_COLON: OnceLock<Regex> = OnceLock::new();
    static MONTH_DAY_CLOCK: OnceLock<Regex> = OnceLock::new();

    let trimmed = text.trim_matches(foundation_horizontal_whitespace);
    if !trimmed.contains([':', '：', '/', '-', '年', '月', '日']) {
        return trimmed.to_owned();
    }
    let sep_space = SEP_SPACE.get_or_init(|| Regex::new(r"\s*([:：/\-年月日])\s*").unwrap());
    let year_before_sep = YEAR_BEFORE_SEP
        .get_or_init(|| Regex::new(r"(?<!\d)(\d)\s*(\d)\s*(\d)\s*(\d)(?=[/\-年])").unwrap());
    let before_sep =
        BEFORE_SEP.get_or_init(|| Regex::new(r"(?<!\d)(\d)\s+(\d)(?=[:：/\-年月日])").unwrap());
    let after_sep =
        AFTER_SEP.get_or_init(|| Regex::new(r"(?<=[:：/\-年月日])(\d)\s+(\d)(?!\d)").unwrap());
    let colon = FULLWIDTH_COLON.get_or_init(|| Regex::new(r"(\d)：(\d)").unwrap());
    let month_day_clock = MONTH_DAY_CLOCK
        .get_or_init(|| Regex::new(r"^(\d{1,2})月(\d{1,2})日(\d{1,2}:\d{2})$").unwrap());

    let out = sep_space.replace_all(trimmed, "$1");
    let out = year_before_sep.replace_all(&out, "$1$2$3$4");
    let out = before_sep.replace_all(&out, "$1$2");
    let out = after_sep.replace_all(&out, "$1$2");
    let out = colon.replace_all(&out, "$1:$2");
    month_day_clock.replace(&out, "$1/$2 $3").into_owned()
}

pub(super) fn looks_like_time(text: &str) -> bool {
    static TIME: OnceLock<Regex> = OnceLock::new();
    let time = TIME.get_or_init(|| {
        Regex::new(concat!(
            r"^(?:\d{1,2}[:：]\d{2}|",
            r"\d{1,4}[/年-]\d{1,2}(?:[/月-]\d{1,2}日?)?(?: \d{1,2}:\d{2})?|",
            r"(?:昨天|前天|今天|星期.|周.|Yesterday|Today|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)",
            r"(?: ?\d{1,2}:\d{2})?)$",
        ))
        .unwrap()
    });
    let cleaned = clean(text);
    time.is_match(&cleaned).unwrap_or(false)
}

pub(super) fn resolve<Tz: TimeZone>(shown: &str, now: &DateTime<Tz>) -> Option<DateTime<Tz>> {
    static CLOCK: OnceLock<Regex> = OnceLock::new();
    let clock = CLOCK.get_or_init(|| Regex::new(r"(\d{1,2})[:：](\d{2})$").unwrap());
    let shown = clean(shown);
    let parts = clock.captures(&shown).ok()??;
    let hour = parts[1].parse().ok()?;
    let minute = parts[2].parse().ok()?;
    let prefix = shown[..parts.get(0)?.start()].trim_matches(foundation_horizontal_whitespace);
    let today = now.date_naive();
    let day = match prefix {
        "" | "今天" | "Today" => today,
        "昨天" | "Yesterday" => today.checked_sub_days(Days::new(1))?,
        "前天" => today.checked_sub_days(Days::new(2))?,
        _ => match date(prefix, today.year()) {
            Some(day) => day,
            None => {
                // Find the most recent matching weekday, excluding today.
                let want = weekday(prefix)?.num_days_from_monday();
                let back = (today.weekday().num_days_from_monday() + 6 - want) % 7 + 1;
                today.checked_sub_days(Days::new(u64::from(back)))?
            }
        },
    };
    let local = day.and_hms_opt(hour, minute, 0)?;
    let zone = now.timezone();
    // Foundation chooses the first match in a repeated hour and the next valid time in a gap.
    let at = std::iter::successors(Some(local), |time| {
        time.checked_add_signed(TimeDelta::minutes(1))
    })
    .take_while(|time| time.date() == day)
    .find_map(|time| zone.from_local_datetime(&time).earliest())?;
    (at.naive_utc() - now.naive_utc() <= TimeDelta::seconds(60)).then_some(at)
}

fn date(prefix: &str, current_year: i32) -> Option<NaiveDate> {
    static DATE: OnceLock<Regex> = OnceLock::new();
    let date = DATE
        .get_or_init(|| Regex::new(r"^(\d{1,4})[/年-](\d{1,2})(?:[/月-](\d{1,2})日?)?$").unwrap());
    let parts = date.captures(prefix).ok()??;
    let first: i32 = parts[1].parse().ok()?;
    let second: i32 = parts[2].parse().ok()?;
    let (year, month, day) = if let Some(day) = parts.get(3) {
        (
            if first < 100 { first + 2000 } else { first },
            second,
            day.as_str().parse::<i32>().ok()?,
        )
    } else {
        (current_year, first, second)
    };
    // Calendar.date(from:) rolls over month and day overflow.
    let month_index = month - 1;
    NaiveDate::from_ymd_opt(
        year + month_index.div_euclid(12),
        month_index.rem_euclid(12) as u32 + 1,
        1,
    )?
    .checked_add_signed(TimeDelta::days(i64::from(day - 1)))
}

fn weekday(prefix: &str) -> Option<Weekday> {
    if prefix.starts_with("星期") || prefix.starts_with('周') {
        return match prefix.chars().next_back()? {
            '日' | '天' => Some(Weekday::Sun),
            '一' => Some(Weekday::Mon),
            '二' => Some(Weekday::Tue),
            '三' => Some(Weekday::Wed),
            '四' => Some(Weekday::Thu),
            '五' => Some(Weekday::Fri),
            '六' => Some(Weekday::Sat),
            _ => None,
        };
    }
    match prefix {
        "Sunday" => Some(Weekday::Sun),
        "Monday" => Some(Weekday::Mon),
        "Tuesday" => Some(Weekday::Tue),
        "Wednesday" => Some(Weekday::Wed),
        "Thursday" => Some(Weekday::Thu),
        "Friday" => Some(Weekday::Fri),
        "Saturday" => Some(Weekday::Sat),
        _ => None,
    }
}
