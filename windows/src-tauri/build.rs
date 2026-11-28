use std::path::Path;

/// The sherpa-onnx DLLs are fetched by `windows/scripts/fetch-sherpa.ps1` (not stored in git) and listed in
/// `tauri.conf.json` as bundle resources, so Tauri insists they exist. Development builds (check, test, clippy,
/// debug) get empty placeholders — recording then reports "library missing" instead of the build failing —
/// while a release build must have the real files.
fn main() {
    ensure_sherpa_resources();
    tauri_build::build()
}

fn ensure_sherpa_resources() {
    let dir = Path::new("../vendor/sherpa-onnx");
    println!("cargo:rerun-if-changed=../vendor/sherpa-onnx");
    let files = ["sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll"];
    let missing: Vec<_> = files.iter().filter(|f| !dir.join(f).is_file()).collect();
    if missing.is_empty() {
        return;
    }
    let release = std::env::var("PROFILE").is_ok_and(|p| p == "release");
    if release && std::env::var_os("TACIT_ALLOW_MISSING_SHERPA").is_none() {
        panic!("sherpa-onnx DLLs are missing in windows/vendor/sherpa-onnx; run windows/scripts/fetch-sherpa.ps1 first");
    }
    std::fs::create_dir_all(dir).expect("create windows/vendor/sherpa-onnx");
    for file in missing {
        std::fs::write(dir.join(file), b"").expect("write placeholder");
    }
    println!("cargo:warning=sherpa-onnx DLLs missing: wrote empty placeholders (run windows/scripts/fetch-sherpa.ps1 for the real ones)");
}
