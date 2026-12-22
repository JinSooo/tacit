use super::*;
use sha2::{Digest, Sha256};

#[derive(Serialize, PartialEq, Eq)]
pub(super) struct Model {
    pub id: String,
    pub model: String,
    pub base: String,
    pub provider: String,
    #[serde(skip)]
    pub slot: Option<String>,
    #[serde(skip)]
    pub digest: [u8; 32],
}
impl Model {
    pub fn legacy(&self) -> bool {
        self.provider == "openai-compatible"
            && self.base == "https://api.minimax.cn/v1"
            && self.model == "MiniMax-M3.1-Flash"
    }
    pub fn selected(&self, o: Options) -> bool {
        match o.selection {
            Some(hash) => hash == self.digest,
            None => o.cloud && self.legacy(),
        }
    }
}

fn candidate(settings: &Value, tier: &Value) -> Option<Model> {
    let provider = tier["provider"].as_str()?;
    let model = tier["model"].as_str()?;
    if model.is_empty() || model.contains(['\n', '\r']) {
        return None;
    }
    let default = match provider {
        "anthropic" => "https://api.anthropic.com/v1",
        "openai-compatible" => "https://api.openai.com/v1",
        _ => return None,
    };
    let raw = match tier.get("base_url") {
        Some(v) => v.as_str()?,
        None => default,
    };
    if raw.contains(['\\', '{', '}']) || raw.chars().any(char::is_whitespace) {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let local = host == "localhost"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|a| a.is_loopback())
        || host == "[::1]";
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let base = url.as_str().trim_end_matches('/');
    let suffix = if provider == "anthropic" {
        "/messages"
    } else {
        "/chat/completions"
    };
    let base = base.strip_suffix(suffix).unwrap_or(base);
    let slot = if local {
        None
    } else if let Some(bindings) = settings.get("bindings").filter(|v| !v.is_null()) {
        let bindings = bindings.as_array()?;
        let mut hits = bindings
            .iter()
            .filter(|v| v["provider"] == provider && v["base_url"] == base);
        let slot = hits.next()?["slot"].as_str()?;
        if hits.next().is_some() || bindings.iter().filter(|b| b["slot"] == slot).count() != 1 {
            return None;
        }
        if slot != provider
            && !slot.strip_prefix("model-").is_some_and(|s| {
                s.len() == 32
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        {
            return None;
        }
        Some(slot)
    } else if settings["tiers"]
        .as_object()?
        .values()
        .all(|v| v["provider"] != provider || v["base_url"] == tier["base_url"])
    {
        Some(provider)
    } else {
        return None;
    };
    let digest: [u8; 32] =
        Sha256::digest([provider, base, model, slot.unwrap_or("")].join("\n")).into();
    Some(Model {
        id: digest.iter().map(|v| format!("{v:02x}")).collect(),
        digest,
        model: model.into(),
        base: base.into(),
        provider: provider.into(),
        slot: slot.map(String::from),
    })
}
pub(super) fn models(dir: &Path) -> Vec<Model> {
    let Some(settings) = fs::read(dir.join("models.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return vec![];
    };
    let mut items = vec![];
    for name in ["minute", "hour", "day"] {
        if let Some(m) = candidate(&settings, &settings["tiers"][name]) {
            if !items.contains(&m) {
                items.push(m)
            }
        }
    }
    items
}
