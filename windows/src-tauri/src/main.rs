#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod plugin_io;

fn main() {
    // Branch before even a test profile, worker lock, preferences or Tauri.
    #[cfg(windows)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(tacit_lib::media_import::SUBCOMMAND)) {
        std::process::exit(tacit_lib::media_import::run());
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(tacit_lib::transcribe::watch::SUBCOMMAND)) {
        std::process::exit(tacit_lib::transcribe::watch::run());
    }
    #[cfg(feature = "test-update-base")]
    tacit_lib::isolate_test_build();
    // The transcription process is this executable with a sub-command; it must not start the collector.
    let args: Vec<String> = std::env::args().collect();
    #[cfg(windows)]
    if args.get(1).map(String::as_str) == Some(plugin_io::SUBCOMMAND) {
        std::process::exit(plugin_io::main(&args[2..]));
    }
    if args.get(1).map(String::as_str) == Some(tacit_lib::transcribe::SUBCOMMAND) {
        let lock = if let Some(dir) = tacit_lib::transcribe::launcher::data_dir_from_worker_args(&args) {
            match tacit_lib::transcribe::launcher::WorkerLock::try_acquire(&dir) {
                Ok(Some(lock)) => Some(lock),
                Ok(None) => {
                    eprintln!("transcription worker already running");
                    std::process::exit(1);
                }
                Err(_) => {
                    eprintln!("transcription worker lock unavailable");
                    std::process::exit(1);
                }
            }
        } else {
            None
        };
        if let Some(code) = tacit_lib::transcribe::worker_main(&args) {
            drop(lock);
            std::process::exit(code);
        }
    }
    tacit_lib::run();
}
