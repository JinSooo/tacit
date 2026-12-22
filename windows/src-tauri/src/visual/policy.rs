use regex::Regex;
use std::sync::LazyLock;

pub(super) fn safe(text: &str) -> bool {
    static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)已脱敏|PRIVATE KEY|密码|密钥|验证码|助记词|银行卡|支付|登录|无痕|隐私浏览|password|passcode|sign in|incognito|private browsing|api[_ -]?key|bearer\s|recovery phrase|token\s*[:=]").unwrap()
    });
    !SENSITIVE.is_match(text) && crate::redaction::redact_string(text).1 == 0
}
pub(super) fn caption(text: &str) -> Option<String> {
    let text = text.trim();
    if !(4..=140).contains(&text.chars().count()) || text.contains(['\r', '\n']) || !safe(text) {
        return None;
    }
    let matches = |p: &str| Regex::new(p).unwrap().is_match(text);
    if matches(
        r"(?i)^(SKIP|NONE)|略过|无法判断|看不清|无变化|用户正在|已删除|已提交|没有明显|无图表|https?://",
    ) {
        return None;
    }
    if matches(
        r"(?i)[二两三四234]栏|侧边栏|会话列表|输入框|sidebar|conversation list|input (field|box)|(?:two|three|four)[- ]column",
    ) && matches(
        r"(?i)左侧|右侧|底部|顶部|中间|布局|分栏|界面|\b(left|right|bottom|top|middle|layout|interface)\b",
    ) && !matches(
        r"(?i)图表|趋势|对比|比较|选中|勾选|错误|失败|警告|禁用|峰值|\d+[.%％]|\b(chart|trend|comparison|selected|checked|error|failed|warning|disabled|peak)\b",
    ) {
        return None;
    }
    Some(text.to_owned())
}

pub(super) fn probe_matches(response: &str, expected: &[&str]) -> bool {
    response
        .to_ascii_lowercase()
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|s| !s.is_empty())
        .eq(expected.iter().copied())
}
