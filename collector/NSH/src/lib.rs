//! NSH's AppKit entry point is Rust. All app data, account bindings, and
//! AppKit ownership stay in Swift. Only the shipped bytecode is executable.
use nsh_engine::HostCall;
use nsh_platform_macos::{
    AppOptions, AppView, Appearance, Bundle, Limits, NativeComponent,
    objc2::{MainThreadMarker, rc::Retained},
    objc2_app_kit::NSView,
    set_ui_sets,
};
use serde_json::{Map, Value};
use std::{
    ffi::{CStr, c_char, c_void},
    ptr,
    rc::Rc,
    slice,
    sync::Once,
};

type Request = extern "C" fn(u64, *mut HostCall, *const u8, usize);
type Make = extern "C" fn(u64) -> *mut NSView;
type Update = extern "C" fn(*const NSView, *const u8, usize);

struct Control(Retained<NSView>, Update);
impl NativeComponent for Control {
    fn view(&self) -> Retained<NSView> {
        self.0.clone()
    }
    fn set_prop(&mut self, name: &str, value: Option<&Value>) {
        if name == "content" {
            let data = value.unwrap_or(&Value::Null).to_string();
            (self.1)(Retained::as_ptr(&self.0), data.as_ptr(), data.len());
        }
    }
}

const CODE: &[u8] = include_bytes!("../../.build/nsh/ui/bundle.nshc");
const ACCESS: &str = r#"{"host":["invoke"],"clipboard":true}"#;
static REGISTER: Once = Once::new();

// SAFETY: All entry points are called through CTacitNSH. Owner IDs are
// values, never pointers to Swift objects. Every buffer is borrowed only
// until return. Swift owns one strong AppView reference between open/close.
#[unsafe(no_mangle)]
unsafe extern "C" fn tacit_nsh_open(
    owner: u64,
    bytes: *const u8,
    length: usize,
    request: Request,
    make: Make,
    update: Update,
) -> *const AppView {
    let Some(mtm) = MainThreadMarker::new() else {
        return ptr::null();
    };
    let Ok(params) = serde_json::from_slice::<Map<String, Value>>(unsafe {
        slice::from_raw_parts(bytes, length)
    }) else {
        return ptr::null();
    };
    REGISTER.call_once(|| set_ui_sets(vec![nsh_base::registry()]));
    let panel = params
        .get("panel")
        .and_then(Value::as_bool)
        .unwrap_or_default();
    let appearance = match params.get("appearance").and_then(Value::as_str) {
        Some("light") => Appearance::Light,
        Some("dark") => Appearance::Dark,
        _ => Appearance::System,
    };
    let app = AppView::new(
        mtm,
        AppOptions {
            app_id: "top.jinso.tacit".into(),
            title: "Tacit".into(),
            size: if panel { (340, 400) } else { (1360, 880) },
            limits: Limits::standalone(),
            appearance,
            // The reader reveals AppKit's sidebar material and the panel
            // sits on NSGlassEffectView. Service forms own opaque sheets.
            transparent: !params.contains_key("form"),
            ..Default::default()
        },
    );
    app.set_theme_overrides(Some(r#"{"cssVars":{"theme":{"font-sans":"system-ui, PingFang SC, sans-serif","font-serif":"New York, Songti SC, Georgia, serif"}}}"#))
        .expect("Mac font tokens");
    let channel = app.host();
    channel.set_params(params);
    channel.handle("invoke", move |mut call| {
        let data = call.take_data().to_string();
        request(
            owner,
            Box::into_raw(Box::new(call)),
            data.as_ptr(),
            data.len(),
        );
    });
    app.register_component(
        "tacit.system",
        Rc::new(move |_| {
            // The factory runs on AppKit's main thread and transfers a +1 view.
            let view = unsafe { Retained::from_raw(make(owner)) }.expect("Swift returned a view");
            Box::new(Control(view, update))
        }),
    );
    // SAFETY: Compiled into this executable with the engine-matched SDK.
    let bundle = unsafe { Bundle::bytecode(CODE.to_vec()) }
        .with_capabilities_json(Some(ACCESS))
        .expect("static capability list");
    app.load(bundle.into());
    Rc::into_raw(app)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn tacit_nsh_view(surface: &AppView) -> *const c_void {
    Retained::as_ptr(&surface.view()).cast()
}

#[unsafe(no_mangle)]
unsafe extern "C" fn tacit_nsh_send(
    surface: &AppView,
    event: *const c_char,
    bytes: *const u8,
    length: usize,
) {
    let Ok(event) = unsafe { CStr::from_ptr(event) }.to_str() else {
        return;
    };
    if let Ok(data) = serde_json::from_slice(unsafe { slice::from_raw_parts(bytes, length) }) {
        let _ = surface.host().send(event, data);
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn tacit_nsh_reply(
    call: *mut HostCall,
    bytes: *const u8,
    length: usize,
    failure: *const c_char,
) {
    // A reply remains valid even after the AppView is closed. The channel
    // belongs to this particular engine; it cannot reply to a new window.
    let call = unsafe { Box::from_raw(call) };
    if !failure.is_null() {
        call.reject(unsafe { CStr::from_ptr(failure) }.to_string_lossy());
    } else if bytes.is_null() {
        call.resolve(Value::Null);
    } else {
        call.reply(
            serde_json::from_slice(unsafe { slice::from_raw_parts(bytes, length) })
                .map_err(|_| "invalid_response".to_owned()),
        );
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn tacit_nsh_close(surface: *const AppView) {
    // Consume the one reference handed to Swift in tacit_nsh_open.
    unsafe { Rc::from_raw(surface) }.stop();
}
