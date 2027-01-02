// The phone reader imports only the primitive views from "nsh". It needs
// neither the optional widgets in "nsh/base" nor a development host.
#[cfg(target_os = "android")]
android::ui_sets!(Vec::new());
#[cfg(target_os = "ios")]
ios::ui_sets!(Vec::new());
