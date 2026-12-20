//! Windows Firewall and the port phones connect to. Its own prompt is never relied on: whoever dismisses it once leaves
//! a rule behind that blocks Tacit for good. Windows 11 also calls every new network public, home Wi-Fi included.

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FirewallStatus {
    #[cfg(any(windows, test))]
    Allowed,
    #[cfg(any(windows, test))]
    Blocked,
    /// Blocked on a network Windows calls public.
    #[cfg(any(windows, test))]
    Public,
    /// Cannot be read, for example because another security program replaced the firewall.
    Unknown,
}

#[cfg(any(windows, test))]
const ALLOW_ARGUMENT: &str = "--allow-device-port";

#[cfg(any(windows, test))]
fn helper_port(arguments: &[String]) -> Option<u16> {
    let [flag, port] = arguments else { return None };
    if flag != ALLOW_ARGUMENT || port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    port.parse::<u16>()
        .ok()
        .filter(|port| (1024..=65535).contains(port))
}

#[cfg(any(windows, test))]
#[derive(Clone)]
struct Rule {
    profiles: i32,
    ports: String,
    allow: bool,
}

#[cfg(any(windows, test))]
fn contains_port(ports: &str, port: u16) -> bool {
    ports.trim().is_empty()
        || ports.split(',').map(str::trim).any(|range| {
            if range == "*" {
                return true;
            }
            if let Some((first, last)) = range.split_once('-') {
                return first
                    .trim()
                    .parse::<u16>()
                    .ok()
                    .zip(last.trim().parse::<u16>().ok())
                    .is_some_and(|(first, last)| (first..=last).contains(&port));
            }
            range.parse::<u16>() == Ok(port)
        })
}

/// How the firewall treats one kind of network before any rule is looked at.
#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
struct Profile {
    kind: i32,
    enabled: bool,
    blocks_everything: bool,
    allows_by_default: bool,
}

#[cfg(any(windows, test))]
fn admits(profile: &Profile, port: u16, rules: &[Rule]) -> bool {
    if !profile.enabled {
        return true;
    }
    if profile.blocks_everything {
        return false;
    }
    let mut allowed = profile.allows_by_default;
    for rule in rules
        .iter()
        .filter(|rule| rule.profiles & profile.kind != 0 && contains_port(&rule.ports, port))
    {
        if !rule.allow {
            return false;
        }
        allowed = true;
    }
    allowed
}

/// A phone may come in through any network this PC is on, so every one of them has to admit it.
#[cfg(any(windows, test))]
fn decides(active: &[Profile], port: u16, rules: &[Rule]) -> FirewallStatus {
    const PUBLIC: i32 = 4; // NET_FW_PROFILE2_PUBLIC
    if active.is_empty() {
        FirewallStatus::Unknown
    } else if active.iter().all(|profile| admits(profile, port, rules)) {
        FirewallStatus::Allowed
    } else if active.iter().any(|profile| profile.kind == PUBLIC) {
        FirewallStatus::Public
    } else {
        FirewallStatus::Blocked
    }
}

#[cfg(windows)]
pub(crate) use native::{allow, check, run_helper_if_requested};

#[cfg(windows)]
mod native {
    use super::{decides, helper_port, FirewallStatus, Profile, Rule, ALLOW_ARGUMENT};
    use crate::AppState;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::time::Duration;
    use windows::core::{w, IUnknown, Interface, BSTR, PCWSTR, VARIANT};
    use windows::Win32::Foundation::{VARIANT_FALSE, VARIANT_TRUE};
    use windows::Win32::NetworkManagement::WindowsFirewall::*;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Ole::IEnumVARIANT;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    fn installed_runtime(executable: &Path) -> Option<PathBuf> {
        executable
            .parent()
            .map(|dir| dir.join("runtime").join("bun.exe"))
            .filter(|path| path.is_file())
    }

    fn with_policy<T>(
        work: impl FnOnce(INetFwPolicy2) -> windows::core::Result<T>,
    ) -> windows::core::Result<T> {
        struct Com;
        impl Drop for Com {
            fn drop(&mut self) {
                unsafe {
                    CoUninitialize();
                }
            }
        }
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let _com = Com;
            let policy = CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER)?;
            work(policy)
        }
    }

    fn for_each_rule(
        policy: &INetFwPolicy2,
        mut visit: impl FnMut(&INetFwRule) -> windows::core::Result<()>,
    ) -> windows::core::Result<()> {
        unsafe {
            let rules: IEnumVARIANT = policy.Rules()?._NewEnum()?.cast()?;
            loop {
                let mut value = [VARIANT::default()];
                let mut fetched = 0;
                rules.Next(&mut value, &mut fetched).ok()?;
                if fetched == 0 {
                    return Ok(());
                }
                visit(&IUnknown::try_from(&value[0])?.cast()?)?;
            }
        }
    }

    fn read_status(path: &Path, port: u16) -> FirewallStatus {
        let path = path.to_string_lossy();
        with_policy(|policy| unsafe {
            let current = policy.CurrentProfileTypes()?;
            let mut active = Vec::new();
            for kind in [NET_FW_PROFILE2_DOMAIN, NET_FW_PROFILE2_PRIVATE, NET_FW_PROFILE2_PUBLIC] {
                if current & kind.0 != 0 {
                    active.push(Profile {
                        kind: kind.0,
                        enabled: policy.get_FirewallEnabled(kind)? != VARIANT_FALSE,
                        blocks_everything: policy.get_BlockAllInboundTraffic(kind)? != VARIANT_FALSE,
                        allows_by_default: policy.get_DefaultInboundAction(kind)? == NET_FW_ACTION_ALLOW,
                    });
                }
            }
            let mut matching = Vec::new();
            for_each_rule(&policy, |rule| {
                if rule.Enabled()? != VARIANT_TRUE
                    || rule.Direction()? != NET_FW_RULE_DIR_IN
                    || rule.Profiles()? & current == 0
                {
                    return Ok(());
                }
                let protocol = rule.Protocol()?;
                if protocol != NET_FW_IP_PROTOCOL_TCP.0 && protocol != NET_FW_IP_PROTOCOL_ANY.0 {
                    return Ok(());
                }
                let program = rule.ApplicationName()?.to_string();
                if (!program.is_empty() && !program.eq_ignore_ascii_case(&path))
                    || !rule.ServiceName()?.is_empty()
                {
                    return Ok(());
                }
                let allow = rule.Action()? == NET_FW_ACTION_ALLOW;
                if allow {
                    // A scoped allow rule must cover a phone anywhere on the local subnet.
                    let remote = rule.RemoteAddresses()?.to_string();
                    let local = rule.LocalAddresses()?.to_string();
                    let remote_ports = if protocol == NET_FW_IP_PROTOCOL_TCP.0 {
                        rule.RemotePorts()?.to_string()
                    } else {
                        "*".into()
                    };
                    let interfaces = rule.InterfaceTypes()?.to_string();
                    if !["", "*", "localsubnet"]
                        .iter()
                        .any(|scope| remote.eq_ignore_ascii_case(scope))
                        || !["", "*"].contains(&local.as_str())
                        || !["", "*"].contains(&remote_ports.as_str())
                        || !rule.Interfaces()?.is_empty()
                        || !["", "All"].contains(&interfaces.as_str())
                    {
                        return Ok(());
                    }
                }
                matching.push(Rule {
                    profiles: rule.Profiles()?,
                    ports: rule.LocalPorts()?.to_string(),
                    allow,
                });
                Ok(())
            })?;
            Ok(decides(&active, port, &matching))
        })
        .unwrap_or(FirewallStatus::Unknown)
    }

    async fn target(state: &AppState) -> Result<(PathBuf, PathBuf, u16), String> {
        if state.remote.is_remote().await {
            return Err("firewall_unavailable".into());
        }
        let exe = std::env::current_exe().map_err(|_| "firewall_unavailable")?;
        let program = installed_runtime(&exe)
            .filter(|path| *path == state.paths.bun_exe)
            .ok_or("firewall_unavailable")?;
        let reply = crate::hub_api::request(
            state,
            reqwest::Method::GET,
            "/v1/settings/devices",
            None,
            None,
        )
        .await?;
        let port = reply.body["lan"]["port"]
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port >= 1024)
            .ok_or("firewall_unavailable")?;
        Ok((exe, program, port))
    }

    pub(crate) async fn check(state: &AppState) -> Result<FirewallStatus, String> {
        let Ok((_, program, port)) = target(state).await else {
            return Ok(FirewallStatus::Unknown);
        };
        tokio::task::spawn_blocking(move || read_status(&program, port))
            .await
            .map_err(|_| "firewall_unavailable".into())
    }

    pub(crate) async fn allow(state: &AppState) -> Result<FirewallStatus, String> {
        let (exe, program, port) = target(state).await?;
        tokio::task::spawn_blocking(move || {
            let blocked = |status| matches!(status, FirewallStatus::Blocked | FirewallStatus::Public);
            let current = read_status(&program, port);
            if !blocked(current) {
                return Ok(current);
            }
            let exe: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
            let args: Vec<u16> = format!("{ALLOW_ARGUMENT} {port}")
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let result = unsafe {
                ShellExecuteW(
                    None,
                    w!("runas"),
                    PCWSTR(exe.as_ptr()),
                    PCWSTR(args.as_ptr()),
                    None,
                    SW_HIDE,
                )
            };
            if result.0 as isize <= 32 {
                return Err("firewall_allow_failed".into());
            }
            for _ in 0..20 {
                std::thread::sleep(Duration::from_millis(200));
                let status = read_status(&program, port);
                if !blocked(status) {
                    return Ok(status);
                }
            }
            Err("firewall_allow_failed".into())
        })
        .await
        .map_err(|_| "firewall_unavailable")?
    }

    pub(crate) fn run_helper_if_requested() {
        let args: Vec<_> = std::env::args().skip(1).collect();
        if !args.iter().any(|arg| arg == ALLOW_ARGUMENT) {
            return;
        }
        let successful = helper_port(&args).is_some_and(|port| {
            let Some(program) = std::env::current_exe()
                .ok()
                .and_then(|exe| installed_runtime(&exe))
            else {
                return false;
            };
            replace_rule(&program, port).is_ok()
        });
        std::process::exit(if successful { 0 } else { 1 });
    }

    /// Lets devices on the local subnet reach the port, on private networks and on the kind this PC is on right now.
    fn replace_rule(path: &Path, port: u16) -> windows::core::Result<()> {
        with_policy(|policy| unsafe {
            let refused = || windows::core::Error::from_hresult(windows::Win32::Foundation::E_ACCESSDENIED);
            let rules = policy.Rules()?;
            let name = BSTR::from("Tacit");
            let path = BSTR::from(path.to_string_lossy().as_ref());
            let ours = |rule: &INetFwRule| -> windows::core::Result<bool> {
                Ok(rule.ApplicationName()?.to_string().eq_ignore_ascii_case(&path.to_string()))
            };
            let previous = rules.Item(&name).ok();
            let mut profiles = NET_FW_PROFILE2_PRIVATE.0 | policy.CurrentProfileTypes()?;
            if let Some(previous) = previous.as_ref() {
                if !ours(previous)? {
                    return Err(refused());
                }
                profiles |= previous.Profiles()?;
            }
            let rule: INetFwRule = CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER)?;
            rule.SetName(&name)?;
            rule.SetApplicationName(&path)?;
            rule.SetDirection(NET_FW_RULE_DIR_IN)?;
            rule.SetAction(NET_FW_ACTION_ALLOW)?;
            rule.SetProfiles(profiles)?;
            rule.SetProtocol(NET_FW_IP_PROTOCOL_TCP.0)?;
            rule.SetLocalPorts(&BSTR::from(port.to_string()))?;
            rule.SetRemoteAddresses(&BSTR::from("LocalSubnet"))?;
            rule.SetEnabled(VARIANT_TRUE)?;
            if previous.is_some() {
                rules.Remove(&name)?;
            }
            if let Err(error) = rules.Add(&rule) {
                if let Some(previous) = previous {
                    let _ = rules.Add(&previous);
                }
                return Err(error);
            }
            // What Windows wrote down when its own prompt was dismissed would win over the new rule.
            for_each_rule(&policy, |rule| {
                if rule.Direction()? == NET_FW_RULE_DIR_IN && rule.Action()? == NET_FW_ACTION_BLOCK && ours(rule)? {
                    rule.SetEnabled(VARIANT_FALSE)?;
                }
                Ok(())
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_network_the_pc_is_on_has_to_admit_the_phone() {
        const PRIVATE: i32 = 2;
        const PUBLIC: i32 = 4;
        let network = |kind| Profile { kind, enabled: true, blocks_everything: false, allows_by_default: false };
        let allow = |profiles| Rule { profiles, ports: "47824".into(), allow: true };
        let block = |profiles| Rule { profiles, ports: "80, 47823-47825".into(), allow: false };
        let (home, cafe) = (network(PRIVATE), network(PUBLIC));

        assert_eq!(decides(&[home], 47824, &[]), FirewallStatus::Blocked);
        assert_eq!(decides(&[home], 47824, &[allow(PRIVATE)]), FirewallStatus::Allowed);
        assert_eq!(decides(&[home], 48824, &[allow(PRIVATE)]), FirewallStatus::Blocked);
        // A rule Windows wrote when its own prompt was dismissed wins over ours, on the networks it names.
        assert_eq!(decides(&[home], 47824, &[allow(PRIVATE), block(PRIVATE)]), FirewallStatus::Blocked);
        assert_eq!(decides(&[home], 47824, &[allow(PRIVATE), block(PUBLIC)]), FirewallStatus::Allowed);

        // Home Wi-Fi that Windows calls public, then the same together with a private network.
        assert_eq!(decides(&[cafe], 47824, &[allow(PRIVATE)]), FirewallStatus::Public);
        assert_eq!(decides(&[home, cafe], 47824, &[allow(PRIVATE)]), FirewallStatus::Public);
        assert_eq!(decides(&[home, cafe], 47824, &[allow(PRIVATE | PUBLIC)]), FirewallStatus::Allowed);

        assert_eq!(decides(&[Profile { enabled: false, ..home }], 47824, &[]), FirewallStatus::Allowed);
        assert_eq!(decides(&[Profile { allows_by_default: true, ..home }], 47824, &[]), FirewallStatus::Allowed);
        assert_eq!(decides(&[Profile { blocks_everything: true, ..home }], 47824, &[allow(PRIVATE)]), FirewallStatus::Blocked);
        assert_eq!(decides(&[], 47824, &[allow(PRIVATE)]), FirewallStatus::Unknown);
    }

    #[test]
    fn firewall_helper_only_accepts_one_valid_port() {
        let parse = |args: &[&str]| {
            helper_port(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(parse(&[ALLOW_ARGUMENT, "1024"]), Some(1024));
        assert_eq!(parse(&[ALLOW_ARGUMENT, "65535"]), Some(65535));
        for bad in [
            "",
            "1023",
            "65536",
            "http://example.test",
            "+1024",
            " 47824",
            "-47824",
        ] {
            assert_eq!(parse(&[ALLOW_ARGUMENT, bad]), None);
        }
        assert_eq!(parse(&[ALLOW_ARGUMENT, "47824", "extra"]), None);
        assert_eq!(parse(&["--other", "47824"]), None);
    }
}
