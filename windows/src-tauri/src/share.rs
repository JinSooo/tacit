const MAX_TEXT_BYTES: usize = 1024 * 1024;

fn share_allowed(title: &str, text: &str) -> bool {
    !title.trim().is_empty() && !text.is_empty() && text.len() <= MAX_TEXT_BYTES
}

#[tauri::command]
pub(crate) async fn share_text(
    window: tauri::WebviewWindow,
    title: String,
    text: String,
) -> Result<(), String> {
    if window.label() != crate::window::WINDOW_LABEL || !share_allowed(&title, &text) {
        return Err("cannot_share_text".into());
    }
    #[cfg(windows)]
    return windows_share::show(window, title, text)
        .await
        .map_err(|_| "cannot_share_text".into());
    #[cfg(not(windows))]
    Err("cannot_share_text".into())
}

#[cfg(windows)]
mod windows_share {
    use std::{cell::RefCell, time::Duration};
    use tokio::sync::{oneshot, Mutex};
    use windows::{
        core::{factory, HSTRING},
        ApplicationModel::DataTransfer::{DataRequestedEventArgs, DataTransferManager},
        Foundation::{EventRegistrationToken, TypedEventHandler},
        Win32::{
            Foundation::{E_POINTER, HWND},
            UI::Shell::IDataTransferManagerInterop,
        },
    };

    static SHARING: Mutex<()> = Mutex::const_new(());
    thread_local! {
        static REQUEST: RefCell<Option<Registration>> = const { RefCell::new(None) };
    }

    struct Registration(DataTransferManager, EventRegistrationToken);

    impl Drop for Registration {
        fn drop(&mut self) {
            let _ = self.0.RemoveDataRequested(self.1);
        }
    }

    pub(super) async fn show(
        window: tauri::WebviewWindow,
        title: String,
        text: String,
    ) -> Result<(), ()> {
        let _sharing = SHARING.try_lock().map_err(|_| ())?;
        let (sent, received) = oneshot::channel();
        let owner = window.clone();
        window
            .run_on_main_thread(move || {
                let Ok(hwnd) = owner.hwnd() else { return };
                let _ = register(HWND(hwnd.0), title, text, sent);
            })
            .map_err(|_| ())?;

        // Release the listener even if Windows never asks for the package.
        let delivered = tokio::time::timeout(Duration::from_secs(10), received).await;
        let (removed, removal) = oneshot::channel();
        window
            .run_on_main_thread(move || {
                REQUEST.with(|slot| drop(slot.take()));
                let _ = removed.send(());
            })
            .map_err(|_| ())?;
        removal.await.map_err(|_| ())?;
        delivered.map_err(|_| ())?.map_err(|_| ())?.map_err(|_| ())
    }

    fn register(
        hwnd: HWND,
        title: String,
        text: String,
        sent: oneshot::Sender<windows::core::Result<()>>,
    ) -> windows::core::Result<()> {
        let interop = factory::<DataTransferManager, IDataTransferManagerInterop>()?;
        let manager: DataTransferManager = unsafe { interop.GetForWindow(hwnd)? };
        let mut request = Some((title, text, sent));
        let handler = TypedEventHandler::<DataTransferManager, DataRequestedEventArgs>::new(
            move |_, args| {
                if let Some((title, text, sent)) = request.take() {
                    let result = (|| {
                        let package = args
                            .as_ref()
                            .ok_or_else(|| windows::core::Error::from_hresult(E_POINTER))?
                            .Request()?
                            .Data()?;
                        package.Properties()?.SetTitle(&HSTRING::from(title))?;
                        package.SetText(&HSTRING::from(text))
                    })();
                    let answer = result.clone();
                    let _ = sent.send(result);
                    return answer;
                }
                Ok(())
            },
        );
        let registration = Registration(manager.clone(), manager.DataRequested(&handler)?);
        unsafe { interop.ShowShareUIForWindow(hwnd)? };
        REQUEST.with(|slot| slot.replace(Some(registration)));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn share_is_bounded_in_bytes() {
        assert!(super::share_allowed(
            "Conversation",
            &"é".repeat(super::MAX_TEXT_BYTES / 2)
        ));
        assert!(!super::share_allowed(
            "Conversation",
            &"é".repeat(super::MAX_TEXT_BYTES / 2 + 1)
        ));
        assert!(!super::share_allowed("Conversation", ""));
    }
}
