//! DNS-SD on the local network supplies addresses. The encrypted protocol verifies the peer.

#[cfg(any(windows, test))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct Advertisement {
    hub: String,
    port: u16,
}

#[cfg(any(windows, test))]
fn desired(settings: Option<&serde_json::Value>, suspended: bool) -> Option<Advertisement> {
    let settings = settings.filter(|_| !suspended)?;
    let lan = &settings["lan"];
    let port = u16::try_from(lan["port"].as_u64()?).ok()?;
    let hub = settings["hub_id"].as_str()?;
    (lan["open"].as_bool()? && port != 0 && !hub.is_empty()).then(|| Advertisement {
        hub: hub.into(),
        port,
    })
}

#[cfg(any(windows, test))]
fn transition(
    current: &Option<Advertisement>,
    next: Option<Advertisement>,
) -> Option<Option<Advertisement>> {
    (current != &next).then_some(next)
}

#[cfg(any(windows, test))]
fn accept_answer(origins: &mut Vec<String>, expected: &str, hub: &str, host: &str, port: u16) {
    if hub != expected || hub.is_empty() || port == 0 || host.is_empty() {
        return;
    }
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if !(host.ends_with(".local") || host.parse::<std::net::Ipv4Addr>().is_ok()) {
        return;
    }
    let Some(origin) = super::pairing::normalize_origin(&format!("http://{host}:{port}"), false)
    else {
        return;
    };
    if !origins.contains(&origin) {
        origins.push(origin);
    }
}

#[cfg(windows)]
pub(crate) use native::{advertise, browse, refresh};

#[cfg(not(windows))]
pub(crate) async fn browse(_hub: &str) -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
mod native {
    use super::{accept_answer, desired, transition, Advertisement};
    use crate::AppState;
    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, LazyLock, Mutex};
    use std::time::Duration;
    use tokio::sync::{mpsc, Notify};
    use windows::core::{w, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{DNS_REQUEST_PENDING, HANDLE};
    use windows::Win32::NetworkManagement::Dns::*;
    use windows::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND,
    };

    const SERVICE: PCWSTR = w!("_tacit._tcp.local");
    static REFRESH: Notify = Notify::const_new();
    static SUSPENDED: AtomicBool = AtomicBool::new(false);
    static PUBLISHED: Mutex<Option<(Advertisement, Registration)>> = Mutex::new(None);

    fn update_advertisement(next: Option<Advertisement>) {
        let mut current = PUBLISHED.lock().unwrap_or_else(|err| err.into_inner());
        let next = next.filter(|_| !SUSPENDED.load(Ordering::Acquire));
        let previous = current
            .as_ref()
            .filter(|(_, running)| !running.failed())
            .map(|(ad, _)| ad.clone());
        if let Some(next) = transition(&previous, next) {
            *current = None;
            if let Some(ad) = next {
                *current = Registration::start(&ad).map(|registration| (ad, registration));
            }
        } else if previous.is_none() {
            *current = None;
        }
    }

    struct WithdrawOnDrop;

    impl Drop for WithdrawOnDrop {
        fn drop(&mut self) {
            update_advertisement(None);
        }
    }

    pub(crate) fn refresh() {
        REFRESH.notify_one();
    }

    pub(crate) async fn advertise(state: Arc<AppState>) {
        let _power = PowerNotifications::register();
        let mut port = state.hub.ready_port_rx();
        let mut shutdown = state.shutdown_tx.subscribe();
        let _withdraw = WithdrawOnDrop;
        loop {
            if *shutdown.borrow() {
                break;
            }
            let previous_port = *port.borrow_and_update();
            let reply = if previous_port.is_some()
                && !SUSPENDED.load(Ordering::Acquire)
                && !state.remote.is_remote().await
            {
                tokio::select! {
                    reply = crate::hub_api::request(&state, reqwest::Method::GET, "/v1/settings/devices", None, None) =>
                        reply.ok().filter(|reply| reply.status == 200).map(|reply| reply.body),
                    _ = shutdown.changed() => break,
                    _ = port.changed() => { update_advertisement(None); continue; },
                    _ = REFRESH.notified() => { continue; },
                }
            } else {
                None
            };
            update_advertisement(desired(reply.as_ref(), SUSPENDED.load(Ordering::Acquire)));

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                _ = REFRESH.notified() => {}
                _ = port.changed() => update_advertisement(None),
                _ = shutdown.changed() => break,
            }
        }
    }

    struct PowerNotifications(usize);

    impl PowerNotifications {
        fn register() -> Self {
            let parameters = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
                Callback: Some(power_changed),
                Context: std::ptr::null_mut(),
            };
            let mut registration = std::ptr::null_mut();
            unsafe {
                let _ = PowerRegisterSuspendResumeNotification(
                    DEVICE_NOTIFY_CALLBACK,
                    HANDLE(
                        (&parameters as *const DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS)
                            .cast_mut()
                            .cast(),
                    ),
                    &mut registration,
                );
            }
            Self(registration as usize)
        }
    }

    impl Drop for PowerNotifications {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    let _ = PowerUnregisterSuspendResumeNotification(HPOWERNOTIFY(self.0 as isize));
                }
            }
        }
    }

    unsafe extern "system" fn power_changed(_: *const c_void, event: u32, _: *const c_void) -> u32 {
        match event {
            PBT_APMSUSPEND => {
                SUSPENDED.store(true, Ordering::Release);
                update_advertisement(None);
            }
            PBT_APMRESUMEAUTOMATIC => SUSPENDED.store(false, Ordering::Release),
            _ => return 0,
        }
        refresh();
        0
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }

    struct Registration(Arc<Mutex<RegistrationState>>);

    struct RegistrationState {
        instance: usize,
        registered: Option<bool>,
        withdrawn: bool,
    }

    impl Registration {
        fn start(ad: &Advertisement) -> Option<Self> {
            let name = wide(&format!("{}._tacit._tcp.local", ad.hub));
            let computer = std::env::var("COMPUTERNAME").ok()?;
            let host = wide(&format!("{computer}.local"));
            let hub = wide(&ad.hub);
            let instance = unsafe {
                DnsServiceConstructInstance(
                    PCWSTR(name.as_ptr()),
                    PCWSTR(host.as_ptr()),
                    None,
                    None,
                    ad.port,
                    0,
                    0,
                    1,
                    [w!("hub")].as_ptr(),
                    [PCWSTR(hub.as_ptr())].as_ptr(),
                )
            };
            if instance.is_null() {
                return None;
            }
            let state = Arc::new(Mutex::new(RegistrationState {
                instance: instance as usize,
                registered: None,
                withdrawn: false,
            }));
            let context = Arc::into_raw(Arc::clone(&state));
            let request = DNS_SERVICE_REGISTER_REQUEST {
                Version: 1,
                pServiceInstance: instance,
                pRegisterCompletionCallback: Some(registered),
                pQueryContext: context.cast_mut().cast(),
                ..Default::default()
            };
            if unsafe { DnsServiceRegister(&request, None) } != DNS_REQUEST_PENDING as u32 {
                unsafe {
                    drop(Arc::from_raw(context));
                    DnsServiceFreeInstance(instance);
                }
                return None;
            }
            Some(Self(state))
        }

        fn failed(&self) -> bool {
            self.0
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .registered
                == Some(false)
        }
    }

    impl Drop for Registration {
        fn drop(&mut self) {
            let mut state = self.0.lock().unwrap_or_else(|err| err.into_inner());
            state.withdrawn = true;
            if state.registered.is_some() {
                state.finish();
            }
        }
    }

    impl RegistrationState {
        fn finish(&mut self) {
            let instance = std::mem::take(&mut self.instance) as *mut DNS_SERVICE_INSTANCE;
            if instance.is_null() {
                return;
            }
            unsafe {
                if self.registered == Some(true) {
                    let request = DNS_SERVICE_REGISTER_REQUEST {
                        Version: 1,
                        pServiceInstance: instance,
                        pRegisterCompletionCallback: Some(unregistered),
                        pQueryContext: instance.cast(),
                        ..Default::default()
                    };
                    if DnsServiceDeRegister(&request, None) == DNS_REQUEST_PENDING as u32 {
                        return;
                    }
                }
                DnsServiceFreeInstance(instance);
            }
        }
    }

    unsafe extern "system" fn registered(
        status: u32,
        context: *const c_void,
        instance: *const DNS_SERVICE_INSTANCE,
    ) {
        let state = Arc::from_raw(context.cast::<Mutex<RegistrationState>>());
        let mut state = state.lock().unwrap_or_else(|err| err.into_inner());
        if !instance.is_null() && instance as usize != state.instance {
            DnsServiceFreeInstance(instance);
        }
        state.registered = Some(status == 0);
        if state.withdrawn {
            state.finish();
        }
    }

    unsafe extern "system" fn unregistered(
        _: u32,
        context: *const c_void,
        instance: *const DNS_SERVICE_INSTANCE,
    ) {
        if !instance.is_null() && instance.cast::<c_void>() != context {
            DnsServiceFreeInstance(instance);
        }
        DnsServiceFreeInstance(context.cast());
    }

    enum Answer {
        Name(String),
        Resolved {
            hub: String,
            host: String,
            port: u16,
        },
    }

    // Context IDs let cancellation discard pending answers without a callback accessing freed memory.
    static NEXT_ID: AtomicUsize = AtomicUsize::new(1);
    static QUERIES: LazyLock<Mutex<HashMap<usize, mpsc::Sender<Answer>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn deliver(context: *const c_void, answer: Answer) {
        if let Ok(queries) = QUERIES.lock() {
            if let Some(sender) = queries.get(&(context as usize)) {
                let _ = sender.try_send(answer);
            }
        }
    }

    unsafe extern "system" fn found(
        status: u32,
        context: *const c_void,
        records: *const DNS_RECORDW,
    ) {
        if records.is_null() {
            return;
        }
        if status == 0 {
            let mut next = records;
            while let Some(record) = next.as_ref() {
                if record.wType == DNS_TYPE_PTR.0 && record.dwTtl > 0 {
                    let name = record.Data.PTR.pNameHost;
                    if !name.is_null() {
                        if let Ok(name) = name.to_string() {
                            deliver(context, Answer::Name(name));
                        }
                    }
                }
                next = record.pNext;
            }
        }
        DnsFree(Some(records.cast()), DnsFreeRecordList);
    }

    unsafe extern "system" fn resolved(
        status: u32,
        context: *const c_void,
        instance: *const DNS_SERVICE_INSTANCE,
    ) {
        let Some(answer) = instance.as_ref() else {
            return;
        };
        if status == 0 && !answer.keys.is_null() && !answer.values.is_null() {
            for i in 0..answer.dwPropertyCount.min(128) as usize {
                let key = *answer.keys.add(i);
                let value = *answer.values.add(i);
                if !key.is_null()
                    && key
                        .to_string()
                        .is_ok_and(|key| key.eq_ignore_ascii_case("hub"))
                {
                    if let Some(hub) = (!value.is_null()).then(|| value.to_string().ok()).flatten()
                    {
                        let host = answer
                            .ip4Address
                            .as_ref()
                            .map(|ip| std::net::Ipv4Addr::from(ip.to_ne_bytes()).to_string())
                            .or_else(|| {
                                (!answer.pszHostName.is_null())
                                    .then(|| answer.pszHostName.to_string().ok())
                                    .flatten()
                            });
                        if let Some(host) = host {
                            deliver(
                                context,
                                Answer::Resolved {
                                    hub,
                                    host,
                                    port: answer.wPort,
                                },
                            );
                        }
                    }
                    break;
                }
            }
        }
        DnsServiceFreeInstance(instance);
    }

    struct Query {
        id: usize,
        cancel: Box<DNS_SERVICE_CANCEL>,
        pending: bool,
        browse: bool,
    }

    // The handle has one owner. Its allocation stays put across awaits and Rust never
    // dereferences the opaque pointer Windows stores in it.
    unsafe impl Send for Query {}

    impl Query {
        fn new(sender: mpsc::Sender<Answer>, name: Option<&str>) -> Option<Self> {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            QUERIES.lock().ok()?.insert(id, sender);
            let context = id as *mut c_void;
            let mut cancel = Box::<DNS_SERVICE_CANCEL>::default();
            let status = unsafe {
                if let Some(name) = name {
                    let mut name = wide(name);
                    DnsServiceResolve(
                        &DNS_SERVICE_RESOLVE_REQUEST {
                            Version: 1,
                            QueryName: PWSTR(name.as_mut_ptr()),
                            pResolveCompletionCallback: Some(resolved),
                            pQueryContext: context,
                            ..Default::default()
                        },
                        cancel.as_mut(),
                    )
                } else {
                    DnsServiceBrowse(
                        &DNS_SERVICE_BROWSE_REQUEST {
                            Version: 1,
                            QueryName: SERVICE,
                            Anonymous: DNS_SERVICE_BROWSE_REQUEST_0 {
                                pBrowseCallback: Some(found),
                            },
                            pQueryContext: context,
                            ..Default::default()
                        },
                        cancel.as_mut(),
                    )
                }
            };
            let pending = status == DNS_REQUEST_PENDING;
            let query = Self {
                id,
                cancel,
                pending,
                browse: name.is_none(),
            };
            pending.then_some(query)
        }
    }

    impl Drop for Query {
        fn drop(&mut self) {
            if let Ok(mut queries) = QUERIES.lock() {
                queries.remove(&self.id);
            }
            if !self.pending {
                return;
            }
            unsafe {
                if self.browse {
                    DnsServiceBrowseCancel(self.cancel.as_ref());
                } else {
                    DnsServiceResolveCancel(self.cancel.as_ref());
                }
            }
        }
    }

    pub(crate) async fn browse(hub: &str) -> Vec<String> {
        let mut origins = Vec::new();
        let (send, mut receive) = mpsc::channel(64);
        let Some(_browse) = Query::new(send.clone(), None) else {
            return origins;
        };
        let mut queries = Vec::new();
        let mut names = HashSet::new();
        let timeout = tokio::time::sleep(Duration::from_secs(2));
        tokio::pin!(timeout);
        loop {
            tokio::select! {
                biased;
                _ = &mut timeout => break,
                answer = receive.recv() => match answer {
                    Some(Answer::Name(name)) if names.len() < 64 && names.insert(name.to_ascii_lowercase()) => {
                        if let Some(query) = Query::new(send.clone(), Some(&name)) { queries.push(query); }
                    }
                    Some(Answer::Resolved { hub: found, host, port }) => accept_answer(&mut origins, hub, &found, &host, port),
                    None => break,
                    _ => {}
                }
            }
        }
        origins
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn device_discovery_publishes_replaces_and_withdraws_with_the_listener() {
        let listening = |port| json!({"hub_id":"hub-example","lan":{"open":true,"port":port}});
        let first = desired(Some(&listening(47824)), false);
        assert_eq!(transition(&None, first.clone()), Some(first.clone()));
        assert_eq!(
            transition(&first, desired(Some(&listening(47824)), false)),
            None
        );
        assert_eq!(
            transition(&first, desired(Some(&listening(48824)), false))
                .unwrap()
                .unwrap()
                .port,
            48824
        );
        assert_eq!(
            transition(&first, desired(Some(&listening(47824)), true)),
            Some(None)
        );
        assert_eq!(
            transition(
                &first,
                desired(
                    Some(&json!({"hub_id":"hub-example","lan":{"open":false,"port":47824}})),
                    false
                )
            ),
            Some(None)
        );
        assert_eq!(transition(&first, desired(None, false)), Some(None));
    }

    #[test]
    fn device_discovery_discards_wrong_hubs_ports_and_duplicates() {
        let mut origins = Vec::new();
        accept_answer(&mut origins, "hub-one", "hub-two", "computer.local", 47824);
        accept_answer(&mut origins, "hub-one", "hub-one", "computer.local", 0);
        accept_answer(&mut origins, "hub-one", "hub-one", "Computer.local.", 48824);
        accept_answer(&mut origins, "hub-one", "hub-one", "computer.local", 48824);
        assert_eq!(origins, ["http://computer.local:48824"]);
    }
}
