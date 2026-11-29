#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The transcription process is this executable with a sub-command; it must not start the collector.
    let args: Vec<String> = std::env::args().collect();
    if let Some(code) = tacit_lib::transcribe::worker_main(&args) {
        std::process::exit(code);
    }
    tacit_lib::run();
}
