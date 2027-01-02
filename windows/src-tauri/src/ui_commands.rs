//! The complete command surface of the two bundled NSH views. Window identity
//! and managed services always come from the embedding window.
use base64::Engine;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tauri::{Emitter, Manager, Window};

fn arg<T: DeserializeOwned>(args: &mut Value, key: &str) -> Result<T, String> {
    let value = args.get_mut(key).map(Value::take).unwrap_or(Value::Null);
    serde_json::from_value(value).map_err(|_| format!("invalid_argument:{key}"))
}

fn reply(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|_| "invalid_reply".to_owned())
}

pub(crate) async fn dispatch(
    window: Window,
    name: &str,
    mut args: Value,
    playback: Option<crate::native_ui::output::Session>,
) -> Result<Value, String> {
    let app = window.app_handle().clone();
    match name {
        "withdrawn" => {
            let ticket: String = arg(&mut args, "ticket")?;
            app.emit("segment-cut-withdrawn", ticket)
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "open_link" => {
            let url: String = arg(&mut args, "url")?;
            let url = tauri::Url::parse(&url).map_err(|_| "invalid_url")?;
            reply(crate::shell::open_web_link(&url))
        }
        "set_theme" => {
            let theme: Option<String> = arg(&mut args, "theme")?;
            let (_, theme) = crate::native_ui::themes(theme.as_deref());
            window.set_theme(theme).map_err(|error| error.to_string())?;
            Ok(Value::Null)
        }
        "drag_reader" if window.label() == crate::window::WINDOW_LABEL => {
            window.start_dragging().map_err(|error| error.to_string())?;
            Ok(Value::Null)
        }
        "maximize_reader" if window.label() == crate::window::WINDOW_LABEL => {
            let result = if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            };
            result.map_err(|error| error.to_string())?;
            Ok(Value::Null)
        }
        "visual_settings" => reply(crate::visual::visual_settings(app.state())?),
        "visual_update" => reply(
            crate::visual::visual_update(
                app.state(),
                arg(&mut args, "revision")?,
                arg(&mut args, "change")?,
            )
            .await?,
        ),
        "visual_preview" => {
            reply(crate::visual::visual_preview(app.state(), arg(&mut args, "id")?).await?)
        }
        "wechat_import_drop" if window.label() == crate::window::WINDOW_LABEL => {
            let uris: Vec<String> = arg(&mut args, "uris")?;
            crate::wechat_import::offer(&app, crate::wechat_import::dropped_archives(uris));
            Ok(Value::Null)
        }
        "wechat_import_next" => reply(crate::wechat_import::wechat_import_next(window).await?),
        "wechat_import_action" => reply(
            crate::wechat_import::wechat_import_action(
                window,
                arg(&mut args, "ticket")?,
                arg(&mut args, "action")?,
            )
            .await?,
        ),
        "app_icon" => reply(crate::app_icons::app_icon(arg(&mut args, "exe")?).await),
        "autostart_is_enabled" => reply(crate::autostart::autostart_is_enabled()?),
        "autostart_set" => reply(crate::autostart::autostart_set(arg(&mut args, "enabled")?)?),
        "hub_request" => reply(
            crate::hub_api::hub_request(
                app.state(),
                window,
                arg(&mut args, "method")?,
                arg(&mut args, "path")?,
                arg(&mut args, "query")?,
                arg(&mut args, "body")?,
                arg(&mut args, "cancelChannel")?,
            )
            .await?,
        ),
        "reads_shown" => reply(crate::panel::reads_shown(
            window,
            arg(&mut args, "day")?,
            arg(&mut args, "scope")?,
            arg(&mut args, "count")?,
        )),
        "panel_fit" => reply(crate::panel::panel_fit(window, arg(&mut args, "height")?)?),
        "panel_cached_reads" => reply(
            crate::panel::panel_cached_reads(window, app.state(), arg(&mut args, "route")?).await?,
        ),
        "panel_store_reads" => reply(crate::panel::panel_store_reads(
            window,
            app.state(),
            arg(&mut args, "route")?,
            arg(&mut args, "epoch")?,
            arg(&mut args, "data")?,
        )),
        "panel_invalidate_reads" => {
            reply(crate::panel::panel_invalidate_reads(app.clone(), window))
        }
        "panel_dismiss" => reply(crate::panel::panel_dismiss(window)),
        "panel_open_target" => reply(crate::panel::panel_open_target(
            app.clone(),
            window,
            arg(&mut args, "target")?,
        )),
        "take_window_target" => reply(crate::window::take_window_target(window)),
        "set_reader_title" => reply(crate::window::set_reader_title(
            window,
            arg(&mut args, "title")?,
        )?),
        "close_reader_window" => reply(crate::window::close_reader_window(window)?),
        "take_agent_link" => reply(crate::agent_command::take_agent_link(window)),
        "hub_cancel_ask" => reply(crate::hub_api::hub_cancel_ask(arg(&mut args, "id")?)),
        "catch_up_today" => reply(
            crate::hub_api::catch_up_today(app.state(), arg(&mut args, "canonicalDay")?).await?,
        ),
        "open_logs_folder" => reply(crate::hub_api::open_logs_folder(app.state())?),
        "open_data_folder" => reply(crate::hub_api::open_data_folder(app.state())?),
        "remote_state" => reply(crate::hub_api::remote_state(app.state()).await?),
        "remote_parse_invite" => reply(crate::hub_api::remote_parse_invite(
            app.state(),
            arg(&mut args, "uri")?,
        )?),
        "remote_check_connection" => reply(
            crate::hub_api::remote_check_connection(
                app.state(),
                arg(&mut args, "uri")?,
                arg(&mut args, "manualAddr")?,
                arg(&mut args, "repairing")?,
            )
            .await?,
        ),
        "remote_cancel_pending" => reply(crate::hub_api::remote_cancel_pending(app.state()).await?),
        "remote_switch_preview" => reply(crate::hub_api::remote_switch_preview(app.state()).await?),
        "remote_commit_switch" => reply(crate::hub_api::remote_commit_switch(app.state()).await?),
        "remote_reconnect_retained" => reply(
            crate::hub_api::remote_reconnect_retained(
                app.state(),
                arg(&mut args, "hubId")?,
                arg(&mut args, "manualAddr")?,
            )
            .await?,
        ),
        "remote_dismiss_unfinished_pairing" => {
            reply(crate::hub_api::remote_dismiss_unfinished_pairing(app.state()).await?)
        }
        "remote_reauthenticate" => reply(
            crate::hub_api::remote_reauthenticate(app.state(), arg(&mut args, "manualAddr")?)
                .await?,
        ),
        "remote_pause_import" => reply(crate::hub_api::remote_pause_import(app.state()).await?),
        "remote_resume_import" => reply(crate::hub_api::remote_resume_import(app.state()).await?),
        "remote_recover_switch" => reply(crate::hub_api::remote_recover_switch(app.state()).await?),
        "remote_cancel_return" => reply(crate::hub_api::remote_cancel_return(app.state()).await?),
        "remote_return_preview" => reply(crate::hub_api::remote_return_preview(app.state()).await?),
        "remote_import_issue" => reply(
            crate::hub_api::remote_import_issue(
                app.state(),
                arg(&mut args, "id")?,
                arg(&mut args, "retry")?,
            )
            .await?,
        ),
        "remote_switch_back" => reply(
            crate::hub_api::remote_switch_back(app.state(), arg(&mut args, "allowEmpty")?).await?,
        ),
        "remote_delete_backup" => reply(crate::hub_api::remote_delete_backup(app.state()).await?),
        "refresh_device_discovery" => reply(crate::device::refresh_device_discovery()),
        "device_firewall" => reply(crate::device::device_firewall(app.state()).await?),
        "allow_device_port" => reply(crate::device::allow_device_port(app.state()).await?),
        "offline_hub_port" => reply(crate::device::offline_hub_port(app.state())),
        "set_offline_hub_port" => {
            reply(crate::device::set_offline_hub_port(app.state(), arg(&mut args, "port")?).await?)
        }
        "waiting_records" => reply(crate::device::waiting_records(app.state()).await?),
        "get_status" => reply(crate::get_status(app.state()).await?),
        "set_source_enabled" => reply(
            crate::set_source_enabled(
                app.clone(),
                app.state(),
                arg(&mut args, "source")?,
                arg(&mut args, "enabled")?,
            )
            .await?,
        ),
        "set_recording_pause" => reply(
            crate::set_recording_pause(app.clone(), arg(&mut args, "action")?, app.state()).await?,
        ),
        "screen_exclusions" => reply(crate::settings_cmds::screen_exclusions(app.state())),
        "set_screen_exclusion" => reply(
            crate::settings_cmds::set_screen_exclusion(
                app.state(),
                arg(&mut args, "kind")?,
                arg(&mut args, "value")?,
                arg(&mut args, "excluded")?,
            )
            .await?,
        ),
        "pick_exclusion_app" => reply(crate::settings_cmds::pick_exclusion_app(window).await?),
        "session_tools" => reply(crate::session_tools::session_tools(app.state()).await?),
        "set_session_tool_enabled" => reply(
            crate::session_tools::set_session_tool_enabled(
                app.clone(),
                app.state(),
                arg(&mut args, "source")?,
                arg(&mut args, "enabled")?,
            )
            .await?,
        ),
        "import_recent_session" => reply(
            crate::session_tools::import_recent_session(
                app.clone(),
                app.state(),
                arg(&mut args, "source")?,
            )
            .await?,
        ),
        "sync_plugins_now" => reply(crate::sync_plugins_now(app.clone()).await?),
        "prepare_backend_again" => {
            reply(crate::settings_cmds::prepare_backend_again(app.state()).await?)
        }
        "settings_local" => reply(crate::settings_cmds::settings_local(
            app.clone(),
            app.state(),
        )),
        "settings_language" => reply(crate::settings_cmds::settings_language(
            app.clone(),
            app.state(),
            arg(&mut args, "language")?,
        )?),
        "settings_run_source" => reply(
            crate::settings_cmds::settings_run_source(
                app.clone(),
                app.state(),
                arg(&mut args, "source")?,
            )
            .await?,
        ),
        "settings_sync_all" => {
            reply(crate::settings_cmds::settings_sync_all(app.clone(), app.state()).await?)
        }
        "settings_import_history" => reply(
            crate::settings_cmds::settings_import_history(
                app.clone(),
                app.state(),
                arg(&mut args, "range")?,
            )
            .await?,
        ),
        "settings_diagnostic" => {
            reply(crate::settings_cmds::settings_diagnostic(app.state(), app.state()).await?)
        }
        "diagnostic_button" => reply(crate::settings_cmds::diagnostic_button(
            app.state(),
            arg(&mut args, "button")?,
        )),
        "note_page_reload" => reply(crate::page_reloads::note_page_reload(
            window,
            app.state(),
            arg(&mut args, "reason")?,
        )),
        "diagnostic_report_context" => reply(crate::settings_cmds::diagnostic_report_context(
            app.state(),
            arg(&mut args, "fromMs")?,
            arg(&mut args, "toMs")?,
        )),
        "diagnostic_open_issue" => reply(crate::settings_cmds::diagnostic_open_issue(arg(
            &mut args, "url",
        )?)?),
        "agent_open_installer" => reply(crate::shell::agent_open_installer(
            app.state(),
            arg(&mut args, "installer")?,
        )?),
        "reveal_task_path" => reply(crate::shell::reveal_task_path(arg(&mut args, "path")?).await),
        "calendar_week_start" => reply(crate::shell::calendar_week_start()),
        "share_text" => reply(
            crate::share::share_text(window, arg(&mut args, "title")?, arg(&mut args, "text")?)
                .await?,
        ),
        "settings_local_usage" => reply(crate::local_storage::local_usage(app.state()).await?),
        "settings_idle_models" => reply(crate::audio::model_cleanup::preview(app.state()).await?),
        "settings_remove_idle_model" => {
            let state = app.state::<std::sync::Arc<crate::AppState>>();
            let result =
                crate::audio::model_cleanup::remove(state.clone(), arg(&mut args, "selection")?)
                    .await;
            // An error can follow a partial removal. Invalidate before replying in either case.
            crate::local_storage::usage_changed(&state.paths.data_dir);
            reply(result?)
        }
        "settings_local_space" => {
            let state = app.state::<std::sync::Arc<crate::AppState>>();
            let reclaim = arg(&mut args, "reclaim")?;
            let result = crate::settings_cmds::settings_local_space(
                state.clone(),
                arg(&mut args, "kind")?,
                reclaim,
                arg(&mut args, "selection")?,
            )
            .await;
            if reclaim {
                crate::local_storage::usage_changed(&state.paths.data_dir);
            }
            reply(result?)
        }
        "settings_export_keys" => {
            reply(crate::settings_cmds::settings_export_keys(app.state()).await?)
        }
        "copy_secret" => reply(crate::clipboard::copy_secret(
            window,
            arg(&mut args, "text")?,
        )?),
        "settings_pick_folder" => {
            reply(crate::user_export::settings_pick_folder(window, arg(&mut args, "text")?).await?)
        }
        "settings_export_records" => reply(
            crate::user_export::settings_export_records(
                app.state(),
                arg(&mut args, "folder")?,
                arg(&mut args, "includePrivate")?,
            )
            .await?,
        ),
        "settings_import_records" => reply(
            crate::user_export::settings_import_records(app.state(), arg(&mut args, "folder")?)
                .await?,
        ),
        "settings_pick_history_backup" => {
            reply(crate::history_verification::settings_pick_history_backup(window).await?)
        }
        "settings_pick_backup_destination" => {
            reply(crate::history_verification::settings_pick_backup_destination(window).await?)
        }
        "settings_pick_backup_file" => {
            reply(crate::history_verification::settings_pick_backup_file(window).await?)
        }
        "settings_pack_backup" => reply(
            crate::history_verification::settings_pack_backup(
                app.state(),
                arg(&mut args, "parent")?,
            )
            .await?,
        ),
        "settings_create_backup" => reply(
            crate::history_verification::settings_create_backup(
                app.state(),
                arg(&mut args, "parent")?,
            )
            .await?,
        ),
        "settings_finish_initial_history_choice" => reply(
            crate::history_verification::settings_finish_initial_history_choice(
                app.clone(),
                app.state(),
            )
            .await?,
        ),
        "settings_incremental_backup_status" => reply(
            crate::history_verification::settings_incremental_backup_status(app.state()).await?,
        ),
        "settings_archive_status" | "settings_archive_enable" | "settings_archive_disable"
        | "settings_archive_check" if window.label() == crate::window::WINDOW_LABEL => reply(
            crate::history_verification::settings_archive(
                app.state(),
                name,
                arg(&mut args, "generation")?,
                arg(&mut args, "plan")?,
            )
            .await?,
        ),
        "settings_linked_recordings" if window.label() == crate::window::WINDOW_LABEL => {
            let state = app.state::<std::sync::Arc<crate::AppState>>();
            state
                .remote
                .settings_linked_recordings(args, |key| crate::clipboard::copy_secret(window, key))
                .await
                .map_err(String::from)
        }
        "settings_estimate_backup" => {
            reply(crate::history_verification::settings_estimate_backup(app.state()).await?)
        }
        "settings_backup_space" => reply(
            crate::history_verification::settings_backup_space(
                app.state(),
                arg(&mut args, "keep")?,
            )
            .await?,
        ),
        "settings_prune_backup" => reply(
            crate::history_verification::settings_prune_backup(
                app.state(),
                arg(&mut args, "keep")?,
                arg(&mut args, "plan")?,
            )
            .await?,
        ),
        "settings_save_incremental_backup" => reply(
            crate::history_verification::settings_save_incremental_backup(
                app.state(),
                arg(&mut args, "parent")?,
                arg(&mut args, "cloud")?,
                arg(&mut args, "expand")?,
                arg::<Option<bool>>(&mut args, "drive")?.unwrap_or(false),
            )
            .await?,
        ),
        "settings_disconnect_cloud_backup" => {
            reply(crate::history_verification::settings_disconnect_cloud_backup(app.state()).await?)
        }
        "settings_disconnect_drive_backup" => {
            reply(crate::history_verification::settings_disconnect_drive_backup(app.state()).await?)
        }
        "settings_list_backup_points" => reply(
            crate::history_verification::settings_list_backup_points(
                app.state(),
                arg(&mut args, "folder")?,
                arg(&mut args, "cloud")?,
            )
            .await?,
        ),
        "settings_list_backup_recordings" => reply(
            crate::history_verification::settings_list_backup_recordings(
                app.state(),
                arg(&mut args, "request")?,
            )
            .await?,
        ),
        "settings_verify_backup_recovery" => reply(
            crate::history_verification::settings_verify_backup_recovery(
                app.state(),
                arg(&mut args, "request")?,
            )
            .await?,
        ),
        "settings_restore_local_backup" => reply(
            crate::history_verification::settings_restore_local_backup(
                app.state(),
                arg(&mut args, "request")?,
            )
            .await?,
        ),
        "extension_pick_path" => reply(
            crate::extension_sources::extension_pick_path(
                app.state(),
                window,
                arg(&mut args, "directory")?,
            )
            .await?,
        ),
        "extension_manage" => reply(
            crate::extension_sources::extension_manage(
                app.clone(),
                app.state(),
                arg(&mut args, "request")?,
            )
            .await?,
        ),
        "extension_run" => reply(
            crate::extension_sources::extension_run(
                app.clone(),
                app.state(),
                arg(&mut args, "id")?,
            )
            .await?,
        ),
        "settings_verify_history_backup" => reply(
            crate::history_verification::settings_verify_history_backup(
                app.state(),
                arg(&mut args, "request")?,
            )
            .await?,
        ),
        "settings_open_status" => reply(crate::settings_cmds::settings_open_status(
            app.state(),
            arg(&mut args, "section")?,
        )?),
        "screen_text_open_language_settings" => {
            reply(crate::screen_text::screen_text_open_language_settings()?)
        }
        "settings_test_model" => reply(
            crate::settings_cmds::settings_test_model(
                app.state(),
                arg(&mut args, "body")?,
                arg(&mut args, "language")?,
            )
            .await?,
        ),
        "authorize_openrouter" => reply(
            crate::openrouter::authorize_openrouter(
                app.state(),
                arg(&mut args, "draft")?,
                arg(&mut args, "language")?,
            )
            .await?,
        ),
        "cancel_openrouter" => {
            reply(crate::openrouter::cancel_openrouter(arg(&mut args, "draft")?).await)
        }
        "test_openrouter" => reply(
            crate::openrouter::test_openrouter(
                app.state(),
                arg(&mut args, "draft")?,
                arg(&mut args, "body")?,
                arg(&mut args, "language")?,
            )
            .await?,
        ),
        "save_openrouter" => reply(
            crate::openrouter::save_openrouter(
                app.state(),
                arg(&mut args, "draft")?,
                arg(&mut args, "tier")?,
                arg(&mut args, "body")?,
                arg(&mut args, "language")?,
            )
            .await?,
        ),
        "update_notice" => reply(
            crate::updater::update_notice(app.state(), arg(&mut args, "includeSkipped")?).await?,
        ),
        "skip_update" => reply(crate::updater::skip_update(app.state()).await?),
        "check_update" => reply(crate::updater::check_update(app.clone(), app.state()).await?),
        "install_update" => reply(crate::updater::install_update(app.clone(), app.state()).await?),
        "audio_recovery_day" => reply(
            crate::audio::recovery::audio_recovery_day(
                app.state(),
                arg(&mut args, "from")?,
                arg(&mut args, "to")?,
            )
            .await?,
        ),
        "recording_retention" | "set_recording_retention" if window.label() == crate::window::WINDOW_LABEL => {
            let change = if name == "set_recording_retention" {
                Some(crate::audio::retention::Change {
                    version: arg(&mut args, "version")?,
                    keep: arg(&mut args, "keep")?,
                })
            } else { None };
            reply(crate::audio::playback::recording_retention(
                app.state(), arg(&mut args, "id")?, arg(&mut args, "revision")?, change,
                || !crate::capture::is_session_locked() && window.is_visible().unwrap_or(false)
                    && !window.is_minimized().unwrap_or(true),
            ).await?)
        }
        "voice_review" | "voice_remember" | "voice_forget" | "voice_rename" | "remembered_voices"
            if window.label() == crate::window::WINDOW_LABEL => {
            use crate::audio::playback::voices::{run, Response};
            match run(app.state(), name, args, || !crate::capture::is_session_locked()
                && window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)).await? {
                Response::Json(value) => Ok(value),
                Response::Audio(_) => Err("invalid_voice".into()),
            }
        }
        "archive_audio_available" | "archive_audio_play" if window.label() == crate::window::WINDOW_LABEL => {
            use crate::audio::playback::archive;
            let state = app.state::<std::sync::Arc<crate::AppState>>();
            let generation = arg(&mut args, "generation")?;
            let visible = || !crate::capture::is_session_locked() && window.is_visible().unwrap_or(false)
                && !window.is_minimized().unwrap_or(true);
            if !visible() { return Err("playback_unavailable".into()); }
            if name == "archive_audio_available" {
                let grants = archive::available(&state, generation, arg(&mut args, "records")?).await?;
                if !visible() { return Err("playback_unavailable".into()); }
                return reply(grants);
            }
            let session = playback.ok_or("playback_unavailable")?;
            let load = archive::load(&state, generation, arg(&mut args, "selection")?);
            tokio::pin!(load);
            let bytes = loop {
                if !session.current() || !visible() { return reply(false); }
                tokio::select! {
                    result = &mut load => break result?,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(75)) => {}
                }
            };
            if state.remote.live_read_binding().await != Some((generation, false)) || !visible() || !session.current() {
                return reply(false);
            }
            let id = session.id;
            reply(session.play(bytes, "audio/wav".into(), move |ms, duration| {
                let _ = window.emit("playback-progress", serde_json::json!({"playback":id,"ms":ms,"duration":duration}));
            }).await?)
        }
        "conversation_audio_available" => reply(
            crate::audio::playback::conversation_audio_available(
                app.state(),
                arg(&mut args, "id")?,
                arg(&mut args, "revision")?,
                arg(&mut args, "ranges")?,
            )
            .await?,
        ),
        "passage_audio_available" => reply(
            crate::audio::playback::passage_audio(
                app.state(), arg(&mut args, "id")?, arg(&mut args, "generation")?, false,
            ).await?.is_some(),
        ),
        "conversation_audio_range" | "passage_audio_play" | "audio_recovery_play" | "voice_sample_play" | "voice_example_play" => {
            let session = playback.ok_or("playback_unavailable")?;
            let (bytes, mime) = if name == "voice_example_play" {
                use crate::audio::playback::voices::{run, Response};
                let Response::Audio(wav) = run(app.state(), name, args, || window.label() == crate::window::WINDOW_LABEL
                    && !crate::capture::is_session_locked() && window.is_visible().unwrap_or(false)
                    && !window.is_minimized().unwrap_or(true)).await? else { return Err("invalid_voice".into()) };
                (wav, "audio/wav".to_string())
            } else if name == "passage_audio_play" {
                let wav = crate::audio::playback::passage_audio(
                    app.state(), arg(&mut args, "id")?, arg(&mut args, "generation")?, true,
                ).await?.ok_or("playback_unavailable")?;
                (wav, "audio/wav".to_string())
            } else if name == "conversation_audio_range" {
                let wav = crate::audio::playback::conversation_audio_range(
                    app.state(),
                    arg(&mut args, "id")?,
                    arg(&mut args, "revision")?,
                    arg(&mut args, "range")?,
                )
                .await?;
                (wav, "audio/wav".to_string())
            } else if name == "audio_recovery_play" {
                let wav = crate::audio::recovery::audio_recovery_play(
                    app.state(),
                    arg(&mut args, "scope")?,
                    arg(&mut args, "selection")?,
                )
                .await?;
                (wav, "audio/wav".to_string())
            } else {
                let sample =
                    crate::transcribe::audio_voice_sample(app.state(), arg(&mut args, "id")?)
                        .await?;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(sample.data)
                    .map_err(|_| "playback_unavailable")?;
                (bytes, sample.mime)
            };
            let id = session.id;
            reply(
                session
                    .play(bytes, mime, move |ms, duration| {
                        let _ = window.emit(
                            "playback-progress",
                            serde_json::json!({"playback":id,"ms":ms,"duration":duration}),
                        );
                    })
                    .await?,
            )
        }
        "audio_recovery_retry" => reply(
            crate::audio::recovery::audio_recovery_retry(
                app.state(),
                arg(&mut args, "scope")?,
                arg(&mut args, "selection")?,
            )
            .await?,
        ),
        "audio_refinement_options" => reply(
            crate::audio::refinement::audio_refinement_options(
                app.state(),
                arg(&mut args, "roots")?,
            )
            .await?,
        ),
        "audio_refinement_start" => reply(
            crate::audio::refinement::audio_refinement_start(
                app.state(),
                arg(&mut args, "scope")?,
                arg(&mut args, "roots")?,
                arg(&mut args, "quality")?,
                arg(&mut args, "allowDownload")?,
            )
            .await?,
        ),
        "audio_refinement_state" => reply(crate::audio::refinement::audio_refinement_state(
            app.state(),
            arg(&mut args, "operationId")?,
        )),
        "audio_transcription_status" => {
            reply(crate::audio::transcription::audio_transcription_status(app.state()).await?)
        }
        "audio_transcription_save" => reply(
            crate::audio::transcription::audio_transcription_save(
                app.state(),
                arg(&mut args, "update")?,
            )
            .await?,
        ),
        "audio_transcription_key" => reply(
            crate::audio::transcription::audio_transcription_key(
                app.state(),
                arg(&mut args, "preset")?,
                arg(&mut args, "key")?,
            )
            .await?,
        ),
        "audio_transcription_test" => {
            reply(crate::audio::transcription::audio_transcription_test(app.state()).await?)
        }
        "audio_transcription_quality" => reply(
            crate::audio::transcription::audio_transcription_quality(
                app.state(),
                arg(&mut args, "quality")?,
                arg(&mut args, "allowDownload")?,
            )
            .await?,
        ),
        "audio_transcription_cancel" => {
            reply(crate::audio::transcription::audio_transcription_cancel())
        }
        "audio_microphones" => reply(crate::audio::audio_microphones(app.state()).await?),
        "panel_audio_level" => reply(crate::panel::panel_audio_level(window, app.state())),
        "audio_set_microphone" => reply(crate::audio::audio_set_microphone(
            app.state(),
            arg(&mut args, "setting")?,
        )?),
        "audio_open_microphone_settings" => reply(crate::audio::audio_open_microphone_settings()?),
        "audio_voice_sample" => {
            reply(crate::transcribe::audio_voice_sample(app.state(), arg(&mut args, "id")?).await?)
        }
        "audio_voice_resolved" => reply(crate::transcribe::audio_voice_resolved(app.state())),
        _ => Err("unknown_command".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_option_is_absent_and_bad_arguments_do_not_echo_their_value() {
        let mut args = serde_json::json!({"key":"not-a-number","manualAddr":"local"});
        assert_eq!(arg::<Option<String>>(&mut args, "other").unwrap(), None);
        assert_eq!(arg::<String>(&mut args, "manualAddr").unwrap(), "local");
        assert_eq!(
            arg::<u64>(&mut args, "key").unwrap_err(),
            "invalid_argument:key"
        );
        assert!(args["key"].is_null());
    }
}
