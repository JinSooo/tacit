use super::{
    clean_uncommitted_stages, commit, import_device, is_hub_id, load_memory, publish_staged, Batch,
    Form, Memory, OutboxRoute, OUTBOX, RECENT,
};
use crate::{
    device::switch::RemoteCoordinator,
    locale::Lang,
    outbox::{DiskOutbox, PlatformCipher},
    uploader::Uploader,
    AppState,
};
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, Window};

const EVENT: &str = "wechat-import-ready";

#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub(crate) enum View {
    NotChat,
    OnlyMedia,
    Form {
        count: usize,
        first: i64,
        last: i64,
        speakers: Option<Vec<String>>,
        choice: Option<usize>,
        suggested: Option<String>,
        #[serde(rename = "canSave")]
        can_save: bool,
    },
    Saved {
        saved: usize,
        skipped: usize,
        previous: usize,
    },
    Retry {
        remaining: usize,
    },
}

#[derive(Serialize)]
pub(crate) struct Display {
    ticket: u64,
    #[serde(flatten)]
    view: View,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Action {
    Choose { choice: usize },
    Save { name: Option<String> },
    Retry,
    Close,
}

enum Current {
    Display(View),
    Form(Form),
    Retry {
        form: Form,
        name: Option<String>,
        remaining: usize,
    },
    Publish {
        receipt: View,
    },
}

impl Current {
    fn view(&self, memory: &Memory, lang: Lang) -> View {
        match self {
            Self::Display(view) => view.clone(),
            Self::Form(form) => {
                let resolved = form.resolve(memory, lang);
                View::Form {
                    count: form.batch.messages.len(),
                    first: form
                        .batch
                        .messages
                        .iter()
                        .map(|message| message.time)
                        .min()
                        .unwrap(),
                    last: form
                        .batch
                        .messages
                        .iter()
                        .map(|message| message.time)
                        .max()
                        .unwrap(),
                    speakers: form.asks_who.then(|| form.batch.speakers.clone()),
                    choice: form.choice,
                    suggested: resolved
                        .as_ref()
                        .filter(|value| value.matched.is_none())
                        .map(|value| value.suggested.clone()),
                    can_save: resolved.is_some(),
                }
            }
            Self::Retry { remaining, .. } => View::Retry {
                remaining: *remaining,
            },
            Self::Publish {
                receipt: View::Saved { saved, .. },
            } => View::Retry { remaining: *saved },
            Self::Publish { receipt } => receipt.clone(),
        }
    }
}

struct Queue {
    pending: VecDeque<Option<Batch>>,
    active: Option<Current>,
    ticket: u64,
    memory: Memory,
    dir: PathBuf,
    remote: Arc<RemoteCoordinator>,
    uploader: Arc<Uploader>,
    published: bool,
}

impl Queue {
    fn new(dir: &Path, remote: Arc<RemoteCoordinator>, uploader: Arc<Uploader>) -> Self {
        Self {
            pending: VecDeque::new(),
            active: None,
            ticket: 0,
            memory: load_memory(dir),
            dir: dir.to_owned(),
            remote,
            uploader,
            published: false,
        }
    }

    fn next(&mut self, lang: Lang) -> Option<Display> {
        if self.active.is_none() {
            let batch = self.pending.pop_front()?;
            self.ticket += 1;
            self.active = Some(match batch {
                None => Current::Display(View::NotChat),
                Some(batch) if batch.text.is_empty() => Current::Display(View::OnlyMedia),
                Some(batch) if self.memory.batches.contains(&batch.identity) => {
                    Current::Display(View::Saved {
                        saved: 0,
                        skipped: batch.skipped(),
                        previous: batch.text.len(),
                    })
                }
                Some(batch) => {
                    let form = Form::new(batch, &self.memory, &RECENT.lock().unwrap());
                    if !form.asks_who
                        && form
                            .resolve(&self.memory, lang)
                            .is_some_and(|resolved| resolved.matched.is_some())
                    {
                        self.save(lang, form, None)
                    } else {
                        Current::Form(form)
                    }
                }
            });
        }
        self.active.as_ref().map(|active| Display {
            ticket: self.ticket,
            view: active.view(&self.memory, lang),
        })
    }

    fn action(&mut self, lang: Lang, ticket: u64, action: Action) -> Option<Display> {
        if self.ticket == ticket {
            self.active = match (self.active.take(), action) {
                (_, Action::Close) => None,
                (Some(Current::Form(mut form)), Action::Choose { choice })
                    if form.asks_who && choice <= form.batch.speakers.len() =>
                {
                    form.choice = Some(choice);
                    Some(Current::Form(form))
                }
                (Some(Current::Form(form)), Action::Save { name }) => {
                    Some(self.save(lang, form, name))
                }
                (Some(Current::Retry { form, name, .. }), Action::Retry) => {
                    Some(self.save(lang, form, name))
                }
                (Some(Current::Publish { receipt }), Action::Retry) => {
                    let remote = Arc::clone(&self.remote);
                    let write = remote.try_plugin_job();
                    Some(if write.is_some() {
                        self.publish(receipt)
                    } else {
                        Current::Publish { receipt }
                    })
                }
                (active, _) => active,
            };
        }
        self.next(lang)
    }

    fn pending_queue(&self) -> std::io::Result<Option<Arc<DiskOutbox<PlatformCipher>>>> {
        if self.memory.pending_outbox.is_none() {
            return Ok(None);
        }
        let route = match &self.memory.pending_route {
            Some(route) => route.clone(),
            None => OutboxRoute::from_hub(self.uploader.legacy_outbox_hub()?),
        };
        Ok(Some(self.uploader.outbox_for(route.hub()?)))
    }

    fn publish_pending(&mut self) -> std::io::Result<()> {
        if let Some(queue) = self.pending_queue()? {
            self.published |= publish_staged(&queue, &self.memory)?;
        }
        Ok(())
    }

    fn recover(&mut self) -> std::io::Result<()> {
        let remote = Arc::clone(&self.remote);
        let _write = remote.wait_for_plugin_job();
        self.publish_pending()?;
        let pending = self.pending_queue()?;
        let clean = |path: &Path| {
            let committed = pending.as_ref()
                .filter(|queue| queue.dir() == path)
                .and(self.memory.pending_outbox.as_deref());
            clean_uncommitted_stages(path, committed);
        };
        clean(self.uploader.outbox_for(None).dir());
        for entry in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|ty| ty.is_dir())
                && entry.file_name().to_str().and_then(|name| name.strip_prefix("remote-")).is_some_and(is_hub_id)
            {
                clean(&entry.path().join(OUTBOX));
            }
        }
        Ok(())
    }

    fn publish(&mut self, receipt: View) -> Current {
        if self.publish_pending().is_ok() {
            Current::Display(receipt)
        } else {
            Current::Publish { receipt }
        }
    }

    fn save(&mut self, lang: Lang, form: Form, name: Option<String>) -> Current {
        let Some(mut resolution) = form.resolve(&self.memory, lang) else {
            return Current::Form(form);
        };
        let entered = name
            .as_deref()
            .unwrap_or_default()
            .trim_matches(super::format::kotlin_space);
        let chat = match resolution.matched {
            Some(index) => resolution.memory.chats[index].name.clone(),
            None if entered.is_empty() => resolution.suggested,
            None => entered.to_owned(),
        };
        let mut records = form.batch.records(
            &chat,
            &resolution.memory.owners,
            resolution.other_keys.len() > 1,
            &import_device(&self.dir),
        );
        let total = records.len();
        let mut seen: std::collections::HashSet<_> =
            self.memory.source_refs.iter().cloned().collect();
        records.retain(|record| seen.insert(record.source_ref.clone().unwrap_or_default()));
        let receipt = View::Saved {
            saved: records.len(),
            skipped: form.batch.skipped(),
            previous: total - records.len(),
        };
        resolution.memory.remember(
            resolution.matched,
            resolution.other_keys,
            &chat,
            &records,
            &form.batch.identity,
        );
        let remote = Arc::clone(&self.remote);
        let Some(_write) = remote.try_plugin_job() else {
            return Current::Retry { form, name, remaining: records.len() };
        };
        let saved = (|| -> Result<(), Box<dyn std::error::Error>> {
            self.publish_pending()?;
            let route = OutboxRoute::from_hub(self.uploader.active_outbox_hub()?);
            let queue = self.uploader.outbox_for(route.hub()?);
            commit(&self.dir, &queue, route, &mut resolution.memory, &records)
        })();
        if saved.is_err() {
            return Current::Retry {
                form,
                name,
                remaining: records.len(),
            };
        }
        self.memory = resolution.memory;
        self.publish(receipt)
    }
}

pub(crate) struct Service {
    sender: mpsc::Sender<Vec<PathBuf>>,
    queue: Mutex<Queue>,
}

impl Service {
    pub(crate) fn start(app: &AppHandle, dir: &Path, initial: Vec<PathBuf>) {
        let (sender, receiver) = mpsc::channel();
        let state = Arc::clone(&app.state::<Arc<AppState>>());
        let service = Arc::new(Self {
            sender,
            queue: Mutex::new(Queue::new(dir, Arc::clone(&state.remote), Arc::clone(&state.uploader))),
        });
        let _ = service.sender.send(initial);
        app.manage(Arc::clone(&service));
        let app = app.clone();
        std::thread::spawn(move || {
            {
                let mut queue = service.queue.lock().unwrap();
                let _ = queue.recover();
                if std::mem::take(&mut queue.published) {
                    nudge_uploader(state);
                }
            }
            while let Ok(paths) = receiver.recv() {
                for path in paths {
                    let parsed = super::super::forward_archive::read(&path, &Local).map(Batch::new);
                    service.queue.lock().unwrap().pending.push_back(parsed);
                    crate::window::open_or_focus_window(&app);
                    let _ = app.emit_to(crate::window::WINDOW_LABEL, EVENT, ());
                }
            }
        });
    }
}

fn is_zip(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
}

pub(crate) fn paths(args: impl IntoIterator<Item = OsString>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .filter(|arg| !arg.to_string_lossy().starts_with("--"))
        .map(PathBuf::from)
        .filter(|path| is_zip(path))
        .map(|path| cwd.join(path))
        .collect()
}

/// NSH reports desktop file drops as file URLs. Only accept local archives.
/// Explorer launches and file associations still use raw command-line paths.
pub(crate) fn dropped_archives(uris: Vec<String>) -> Vec<PathBuf> {
    uris.into_iter()
        .filter_map(|value| tauri::Url::parse(&value).ok())
        .filter(|uri| uri.scheme() == "file" && !uri.has_host())
        .filter_map(|uri| uri.to_file_path().ok())
        .filter(|path| path.is_absolute() && is_zip(path))
        .collect()
}

pub(crate) fn offer(app: &AppHandle, paths: Vec<PathBuf>) {
    if !paths.is_empty() {
        if let Some(service) = app.try_state::<Arc<Service>>() {
            let _ = service.sender.send(paths);
        }
    }
}

pub(crate) async fn wechat_import_next(window: Window) -> Result<Option<Display>, String> {
    update(window, None).await
}

pub(crate) async fn wechat_import_action(
    window: Window,
    ticket: u64,
    action: Action,
) -> Result<Option<Display>, String> {
    update(window, Some((ticket, action))).await
}

async fn update(
    window: Window,
    action: Option<(u64, Action)>,
) -> Result<Option<Display>, String> {
    if window.label() != crate::window::WINDOW_LABEL {
        return Ok(None);
    }
    let app = window.app_handle();
    let service = Arc::clone(&app.state::<Arc<Service>>());
    let state = Arc::clone(&app.state::<Arc<AppState>>());
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut queue = service.queue.lock().unwrap();
        let lang = state.current_lang();
        let display = if let Some((ticket, action)) = action {
            queue.action(lang, ticket, action)
        } else {
            queue.next(lang)
        };
        if std::mem::take(&mut queue.published) {
            nudge_uploader(state);
        }
        display
    })
    .await
    .map_err(|_| "WeChat import failed".to_owned())?;
    Ok(result)
}

fn nudge_uploader(state: Arc<AppState>) {
    tauri::async_runtime::spawn(async move {
        let _ = state.uploader.flush_receipt(&state.capture_shared.on_records, Duration::from_secs(15)).await;
    });
}

#[cfg(test)]
#[path = "forward_tests.rs"]
mod tests;
