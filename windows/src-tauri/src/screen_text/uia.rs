//! Reading the text of one window through UI Automation (UIA), the Windows counterpart of
//! `collector/Sources/Collector/AXReader.swift` and bound by the same limits: 3000 elements,
//! 60 levels, about 200 ms, only elements that overlap the visible window, password fields
//! skipped, an editable field cut at 5000 characters.
//!
//! The tree is walked one node at a time with a cache request: a single cross-process call
//! (`FindAllBuildCache`) returns all the children of a node together with non-sensitive metadata
//! (type, name, rectangle, visibility, password flag, focus). `ValuePattern` is deliberately NOT
//! prefetched in the cache request so the provider is never asked for a control's value before
//! `IsPassword` is confirmed false. Children are visited largest first so the main content uses
//! the budget before side bars and toolbars; the output is sorted back into document order.
//!
//! The reader owns COM objects and must stay on the thread that created it (initialised for the
//! multithreaded apartment by [`ComScope`]).

use super::logic::{
    capture_prefix, capture_suffix, format_dump, lines, rects_intersect, DumpLine, FieldPath,
    ScreenRect, WindowText, EDITABLE_LIMIT,
};
use crate::exclusions::PageFilter;
use crate::redaction::{mask_private_key_text, read_has_private_key};
use std::cmp::Reverse;
use std::time::{Duration, Instant};
use windows::core::{Interface, VARIANT};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomation6, IUIAutomationCacheRequest,
    IUIAutomationCondition, IUIAutomationElement, IUIAutomationScrollPattern,
    IUIAutomationTextPattern, IUIAutomationValuePattern, TreeScope_Children,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_HasKeyboardFocusPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_ScrollPatternId,
    UIA_TextPatternId, UIA_ValuePatternId,
};

// UIA_*ControlTypeId values.
mod kind {
    pub const BUTTON: i32 = 50000;
    pub const CHECK_BOX: i32 = 50002;
    pub const COMBO_BOX: i32 = 50003;
    pub const EDIT: i32 = 50004;
    pub const HYPERLINK: i32 = 50005;
    pub const IMAGE: i32 = 50006;
    pub const LIST_ITEM: i32 = 50007;
    pub const MENU: i32 = 50009;
    pub const MENU_BAR: i32 = 50010;
    pub const MENU_ITEM: i32 = 50011;
    pub const PROGRESS_BAR: i32 = 50012;
    pub const RADIO_BUTTON: i32 = 50013;
    pub const SCROLL_BAR: i32 = 50014;
    pub const SLIDER: i32 = 50015;
    pub const SPINNER: i32 = 50016;
    pub const TAB_ITEM: i32 = 50019;
    pub const TEXT: i32 = 50020;
    pub const TOOL_TIP: i32 = 50022;
    pub const TREE_ITEM: i32 = 50024;
    pub const THUMB: i32 = 50027;
    pub const DATA_ITEM: i32 = 50029;
    pub const DOCUMENT: i32 = 50030;
    pub const HEADER: i32 = 50034;
    pub const HEADER_ITEM: i32 = 50035;
    pub const TITLE_BAR: i32 = 50037;
    pub const SEPARATOR: i32 = 50038;
}

/// Elements whose name is text the user is looking at.
fn name_is_content(kind: i32) -> bool {
    matches!(
        kind,
        kind::TEXT
            | kind::HYPERLINK
            | kind::HEADER
            | kind::HEADER_ITEM
            | kind::LIST_ITEM
            | kind::DATA_ITEM
            | kind::TREE_ITEM
    )
}

/// Elements read through their value or text pattern.
fn is_field(kind: i32) -> bool {
    matches!(kind, kind::EDIT | kind::DOCUMENT | kind::COMBO_BOX)
}

/// Elements with nothing below them worth reading (their own name or value is all there is), or
/// chrome that is not the window's content (menus, title bar, tab strips: the titles of the other
/// tabs of a browser are not what is on the page).
fn is_leaf(kind: i32) -> bool {
    matches!(
        kind,
        kind::TEXT
            | kind::IMAGE
            | kind::BUTTON
            | kind::CHECK_BOX
            | kind::RADIO_BUTTON
            | kind::SLIDER
            | kind::SCROLL_BAR
            | kind::SEPARATOR
            | kind::PROGRESS_BAR
            | kind::SPINNER
            | kind::THUMB
            | kind::HYPERLINK
            | kind::EDIT
            | kind::COMBO_BOX
            | kind::MENU
            | kind::MENU_BAR
            | kind::MENU_ITEM
            | kind::TAB_ITEM
            | kind::TITLE_BAR
            | kind::TOOL_TIP
    )
}

/// A UI framework that has no better label for a list row gives it the name of its class.
fn is_type_name(name: &str) -> bool {
    ["Microsoft.", "System.", "Windows."]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        && !name.contains(char::is_whitespace)
}

/// Children of one node examined at most (the rest of a longer list is not looked at).
const MAX_CHILDREN_EXAMINED: i32 = 20_000;

/// Combine an element's tree path with an optional visible-range scroll offset, matching Mac
/// `AXReader.swift` (`position + [-1, offset]`) so edits in the same visible region overwrite each
/// other while scrolling to a different region keeps earlier text.
pub fn field_position(path: &FieldPath, offset: Option<i32>) -> FieldPath {
    let mut position = path.clone();
    if let Some(off) = offset {
        position.push(-1);
        position.push(off);
    }
    position
}

/// Quantize a UIA vertical scroll percentage into a stable integer bucket (`None` when not
/// scrolled or not scrollable, so top-of-field always shares the base `path`).
pub fn scroll_offset_bucket(percent: f64) -> Option<i32> {
    if !percent.is_finite() || percent <= 0.0 {
        return None;
    }
    Some((percent.min(100.0) * 10.0).round() as i32)
}

/// Truncate an edit box's `Value` to its trailing `EDITABLE_LIMIT` characters (matching Mac
/// `captureSuffix`), avoiding half-credentials and open private keys.
pub(crate) fn value_field_text(text: &str) -> String {
    capture_suffix(text, EDITABLE_LIMIT)
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_elements: usize,
    pub budget: Duration,
    pub max_depth: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_elements: 3000,
            budget: Duration::from_millis(200),
            max_depth: 60,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub text: WindowText,
    /// Screen rectangles of the editable fields read, so a screenshot does not read them again.
    pub editable_rects: Vec<ScreenRect>,
    pub window_rect: Option<ScreenRect>,
    /// A password field is visible in the window: nothing is photographed.
    pub has_password: bool,
    /// The window's own UIA title matched the blocked/private policy, or it shows a web page that
    /// may not be read: stop this round completely.
    pub blocked: bool,
    /// The window shows a web page whose address was checked.
    pub web_page: bool,
    /// A UIA root/child/property call failed, so the tree could not be verified completely.
    pub failed: bool,
    /// Whether a `DOCUMENT` subtree with visible content (children or text) was walked. For web
    /// browsers (which build renderer UIA trees lazily on demand), OCR is withheld until this is
    /// true so an unloaded page containing a password box is never screenshotted.
    pub web_tree_loaded: bool,
    pub chars: usize,
    pub elements: usize,
    pub truncated: bool,
    pub ms: u64,
}

impl Snapshot {
    /// Whether UIA walked the entire window cleanly (no failure, no timeout/truncation, not
    /// blocked). Screenshot OCR is only permitted when this is true and `!has_password`.
    pub fn is_complete(&self) -> bool {
        !self.failed && !self.truncated && !self.blocked
    }
}

/// Initialises COM for the multithreaded apartment on the current thread and releases it on drop.
pub struct ComScope(bool);

impl ComScope {
    pub fn multithreaded() -> Self {
        // S_FALSE (already initialised) also needs the matching CoUninitialize; failure does not.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        Self(hr.is_ok())
    }
}

impl Drop for ComScope {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

struct Node {
    el: IUIAutomationElement,
    kind: Option<i32>,
    rect: RECT,
    offscreen: Option<bool>,
    password: Option<bool>,
    focused: bool,
}

impl Node {
    fn new(el: IUIAutomationElement) -> Self {
        unsafe {
            Self {
                kind: el.CachedControlType().ok().map(|t| t.0),
                rect: el.CachedBoundingRectangle().unwrap_or_default(),
                offscreen: el.CachedIsOffscreen().ok().map(|b| b.as_bool()),
                password: el.CachedIsPassword().ok().map(|b| b.as_bool()),
                focused: el
                    .CachedHasKeyboardFocus()
                    .map(|b| b.as_bool())
                    .unwrap_or(false),
                el,
            }
        }
    }

    fn is_password(&self) -> bool {
        self.password == Some(true)
    }

    fn metadata_failed(&self) -> bool {
        self.kind.is_none() || self.offscreen.is_none() || self.password.is_none()
    }

    fn name_checked(&self) -> Option<String> {
        unsafe { self.el.CachedName() }
            .ok()
            .map(|name| name.to_string())
    }

    fn name(&self) -> String {
        self.name_checked().unwrap_or_default()
    }

    fn area(&self) -> i64 {
        (self.rect.right - self.rect.left).max(0) as i64
            * (self.rect.bottom - self.rect.top).max(0) as i64
    }

    fn screen_rect(&self) -> ScreenRect {
        (
            self.rect.left,
            self.rect.top,
            self.rect.right,
            self.rect.bottom,
        )
    }

    fn has_area(&self) -> bool {
        self.rect.right > self.rect.left && self.rect.bottom > self.rect.top
    }
}

struct FieldText {
    raw: String,
    clip: fn(&str) -> String,
}

impl FieldText {
    fn capture_lines(self, mask: bool) -> Vec<String> {
        let text = if mask {
            mask_private_key_text(&self.raw)
        } else {
            self.raw
        };
        let mut captured = lines(&(self.clip)(&text));
        if mask {
            // Normalization can expose a base64 line that contained zero-width characters.
            for line in &mut captured {
                *line = mask_private_key_text(line);
            }
        }
        captured
    }
}

/// The address of the page a document shows. What is being typed into the address bar says
/// nothing about that page.
fn page_address(el: &IUIAutomationElement) -> Option<String> {
    let address = unsafe {
        if el.CurrentIsPassword().ok()?.as_bool() {
            return None;
        }
        let pattern = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).ok()?;
        if !pattern.CurrentIsReadOnly().ok()?.as_bool() {
            return None;
        }
        pattern.CurrentValue().ok()?.to_string()
    };
    let scheme = reqwest::Url::parse(&address).ok()?.scheme().to_owned();
    matches!(scheme.as_str(), "http" | "https").then_some(address)
}

struct Walk<'a> {
    filter: Option<&'a PageFilter>,
    pages: Vec<(IUIAutomationElement, String)>,
    excluded: bool,
    deadline: Instant,
    max_elements: usize,
    max_depth: usize,
    window: Option<ScreenRect>,
    elements: usize,
    truncated: bool,
    failed: bool,
    has_password: bool,
    web_tree_loaded: bool,
    pieces: Vec<(FieldPath, FieldText)>,
    editable: std::collections::BTreeMap<FieldPath, FieldText>,
    editable_rects: Vec<ScreenRect>,
}

impl Walk<'_> {
    fn may_read_page(&mut self, node: &Node) -> bool {
        let Some(filter) = self.filter else { return true };
        let address = page_address(&node.el);
        self.excluded = !filter.allows(address.as_deref());
        if let Some(address) = address {
            self.pages.push((node.el.clone(), address));
        }
        !self.excluded
    }

    /// The window opened another page while it was read, so the text may belong to either.
    fn page_changed(&self) -> bool {
        self.pages.iter().any(|(el, address)| page_address(el).as_ref() != Some(address))
    }

    fn over_budget(&mut self) -> bool {
        if self.excluded {
            return true;
        }
        if self.elements >= self.max_elements || Instant::now() > self.deadline {
            self.truncated = true;
            return true;
        }
        false
    }
}

enum VisibleRead {
    /// The control does not expose `IUIAutomationTextPattern`.
    Unsupported,
    /// `TextPattern` is exposed, but `GetVisibleRanges` failed. Do not fall back to whole document.
    Failed,
    /// `TextPattern` is exposed and `GetVisibleRanges` succeeded with 0 visible ranges.
    Empty { editable: bool },
    /// `TextPattern` returned visible ranges (which may themselves be empty text when cleared).
    Got {
        text: String,
        offset: Option<i32>,
        editable: bool,
    },
}

pub struct UiaReader {
    automation: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    all: IUIAutomationCondition,
    limits: Limits,
}

impl UiaReader {
    /// `None` when UI Automation is unavailable. Call on the thread that will use the reader.
    pub fn new(limits: Limits) -> Option<Self> {
        // Readers started on two threads at the same moment fail on one of them (seen on Windows 11).
        static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = STARTING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            // A window that stops answering must not hold the reader for the default 20 s.
            if let Ok(newer) = automation.cast::<IUIAutomation6>() {
                let _ = newer.SetConnectionTimeout(500);
                let _ = newer.SetTransactionTimeout(500);
            }
            let cache = automation.CreateCacheRequest().ok()?;
            // Deliberately do NOT prefetch UIA_ValueValuePropertyId or UIA_ValuePatternId:
            // we must confirm IsPassword == false before ever asking the provider for a value.
            for property in [
                UIA_ControlTypePropertyId,
                UIA_NamePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsPasswordPropertyId,
                UIA_HasKeyboardFocusPropertyId,
            ] {
                cache.AddProperty(property).ok()?;
            }
            // Only elements that are on screen: the other side filters, so a list of thousands of
            // rows sends back the few on screen instead of all of them.
            let all = match automation
                .CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))
            {
                Ok(on_screen) => on_screen,
                Err(_) => automation.CreateTrueCondition().ok()?,
            };
            Some(Self {
                automation,
                cache,
                all,
                limits,
            })
        }
    }

    /// Read the text of one top-level window. Safe to call for any window handle; a window that
    /// cannot be read yields a snapshot marked `failed = true, truncated = true` so callers know
    /// the tree was not completely checked.
    pub fn read(&self, hwnd: isize, blocked_title: &dyn Fn(&str) -> bool) -> Snapshot {
        self.read_pages(hwnd, blocked_title, None)
    }

    /// The same, but nothing of a window that shows a page `filter` refuses.
    pub(crate) fn read_pages(
        &self,
        hwnd: isize,
        blocked_title: &dyn Fn(&str) -> bool,
        filter: Option<&PageFilter>,
    ) -> Snapshot {
        let started = Instant::now();
        let mut snapshot = Snapshot::default();
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(hwnd as *mut _), &self.cache)
        };
        let Ok(root) = root else {
            snapshot.failed = true;
            snapshot.truncated = true;
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        };
        let root = Node::new(root);
        let Some(root_name) = root.name_checked() else {
            snapshot.failed = true;
            snapshot.truncated = true;
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        };
        // The window's own title may carry a private/incognito marker not seen earlier.
        if blocked_title(&root_name) {
            snapshot.blocked = true;
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        }
        let window = root.has_area().then(|| root.screen_rect());
        let mut walk = Walk {
            filter,
            pages: Vec::new(),
            excluded: false,
            deadline: started + self.limits.budget,
            max_elements: self.limits.max_elements,
            max_depth: self.limits.max_depth,
            window,
            elements: 1,
            truncated: false,
            failed: false,
            has_password: false,
            web_tree_loaded: false,
            pieces: Vec::new(),
            editable: Default::default(),
            editable_rects: Vec::new(),
        };
        self.visit(&root, 0, &mut Vec::new(), false, &mut walk);
        snapshot.web_page = !walk.pages.is_empty();
        if walk.excluded || walk.page_changed() || filter.is_some_and(|filter| filter.browser && !snapshot.web_page) {
            snapshot.blocked = true;
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        }

        // Detect a delimiter across the entire read before capping individual fields.
        let mask = read_has_private_key(
            walk.pieces
                .iter()
                .map(|(_, field)| field)
                .chain(walk.editable.values())
                .map(|field| field.raw.as_str()),
        );
        walk.pieces.sort_by(|a, b| a.0.cmp(&b.0));
        let out: Vec<_> = walk
            .pieces
            .into_iter()
            .flat_map(|(_, field)| field.capture_lines(mask))
            .collect();
        let editable: std::collections::BTreeMap<_, _> = walk
            .editable
            .into_iter()
            .map(|(path, field)| (path, field.capture_lines(mask)))
            .collect();
        let chars = out
            .iter()
            .chain(editable.values().flatten())
            .collect::<std::collections::HashSet<_>>()
            .into_iter()
            .map(|line| line.chars().count())
            .sum();
        snapshot.text = WindowText {
            lines: out,
            editable,
        };
        snapshot.editable_rects = walk.editable_rects;
        snapshot.window_rect = window;
        snapshot.has_password = walk.has_password;
        snapshot.failed = walk.failed;
        snapshot.web_tree_loaded = walk.web_tree_loaded;
        snapshot.chars = chars;
        snapshot.elements = walk.elements;
        snapshot.truncated = walk.truncated;
        snapshot.ms = started.elapsed().as_millis() as u64;
        snapshot
    }

    fn visit(&self, node: &Node, depth: usize, path: &mut FieldPath, in_page: bool, walk: &mut Walk) {
        if node.is_password() {
            walk.has_password = true;
            return;
        }
        if node.metadata_failed() {
            walk.failed = true;
            walk.truncated = true;
            return;
        }
        let node_kind = node.kind.unwrap_or(0);
        let in_page = in_page || node_kind == kind::DOCUMENT;
        if node_kind == kind::DOCUMENT && !walk.may_read_page(node) {
            return;
        }
        let readable = in_page || !walk.filter.is_some_and(|filter| filter.browser);
        // A document is read last, and only when nothing is below it: a web page's document has
        // the address as its value and its text below it, a plain text editor's has the text itself.
        if readable
            && node_kind != kind::DOCUMENT
            && is_field(node_kind)
            && self.collect_field(node, path, walk)
        {
            return;
        }
        if readable && name_is_content(node_kind) {
            let name = node.name();
            if !name.trim().is_empty() && !is_type_name(name.trim()) {
                walk.pieces.push((path.clone(), FieldText {
                    raw: name,
                    clip: str::to_owned,
                }));
            }
        }
        if is_leaf(node_kind) {
            return;
        }
        if depth >= walk.max_depth {
            walk.truncated = true;
            return;
        }
        if walk.over_budget() {
            return;
        }
        let Ok(children) = (unsafe {
            node.el
                .FindAllBuildCache(TreeScope_Children, &self.all, &self.cache)
        }) else {
            walk.failed = true;
            walk.truncated = true;
            return;
        };
        // Only elements that are looked at count against the limit: a list of thousands of rows
        // arrives in one call and is skipped cheaply except for the rows on screen.
        let Ok(raw_count) = (unsafe { children.Length() }) else {
            walk.failed = true;
            walk.truncated = true;
            return;
        };
        if raw_count > MAX_CHILDREN_EXAMINED {
            walk.truncated = true;
        }
        let count = raw_count.min(MAX_CHILDREN_EXAMINED);
        let mut visible: Vec<(i32, Node)> = Vec::new();
        for index in 0..count {
            if walk.over_budget() {
                break;
            }
            let Ok(el) = (unsafe { children.GetElement(index) }) else {
                walk.failed = true;
                walk.truncated = true;
                continue;
            };
            let child = Node::new(el);
            if child.offscreen == Some(true) {
                continue;
            }
            if child.metadata_failed() {
                walk.failed = true;
                walk.truncated = true;
                continue;
            }
            if child.is_password() {
                walk.has_password = true;
                continue;
            }
            if let Some(window) = walk.window {
                if child.has_area() && !rects_intersect(child.screen_rect(), window) {
                    continue;
                }
            }
            walk.elements += 1;
            visible.push((index, child));
        }
        let looked_at = visible.len();
        // The main content before side bars, so a cut-off keeps what matters.
        visible.sort_by(|a, b| b.1.area().cmp(&a.1.area()).then(a.0.cmp(&b.0)));
        // Every element on screen is still read once the time or element limit is reached (its name is
        // already in hand); only going further down, which costs a call each, stops.
        for (index, child) in visible {
            path.push(index);
            self.visit(&child, depth + 1, path, in_page, walk);
            path.pop();
        }
        if node_kind == kind::DOCUMENT && (looked_at > 0 || self.collect_field(node, path, walk)) {
            walk.web_tree_loaded = true;
        }
    }

    /// The addresses of the pages a browser window shows, the largest page first. There is more than one
    /// when they are side by side or one is in a side bar. `None` when one of them is unknown. Nothing below a page is looked
    /// at: the text of a long page would hold up the browser.
    pub(crate) fn page_addresses(&self, hwnd: isize) -> Option<Vec<String>> {
        let deadline = Instant::now() + self.limits.budget;
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(hwnd as *mut _), &self.cache)
        };
        let mut waiting = vec![root.ok()?];
        let mut pages = Vec::new();
        while let Some(parent) = waiting.pop() {
            if Instant::now() > deadline {
                return None;
            }
            let children = unsafe { parent.FindAllBuildCache(TreeScope_Children, &self.all, &self.cache) }.ok()?;
            for index in 0..unsafe { children.Length() }.ok()? {
                let child = Node::new(unsafe { children.GetElement(index) }.ok()?);
                match child.kind? {
                    _ if child.offscreen == Some(true) => {}
                    kind::DOCUMENT => {
                        let (left, top, right, bottom) = child.screen_rect();
                        let area = i64::from(right - left) * i64::from(bottom - top);
                        pages.push((Reverse(area), page_address(&child.el)?));
                    }
                    other if is_leaf(other) => {}
                    _ => waiting.push(child.el),
                }
            }
        }
        pages.sort();
        (!pages.is_empty()).then(|| pages.into_iter().map(|(_, address)| address).collect())
    }

    /// The tree below a window as indented lines (type, name, rectangle, flags), for diagnosing a
    /// window that does not read as expected. Skips password controls without reading their values
    /// and redacts any secrets before returning. Not used by the collector.
    pub fn dump(&self, hwnd: isize, max_lines: usize) -> Vec<String> {
        let mut out = Vec::new();
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(hwnd as *mut _), &self.cache)
        };
        if let Ok(root) = root {
            self.dump_node(&Node::new(root), 0, &mut out, max_lines);
        }
        format_dump(&out)
    }

    fn dump_node(&self, node: &Node, depth: usize, out: &mut Vec<DumpLine>, max_lines: usize) {
        if out.len() >= max_lines || depth > 12 {
            return;
        }
        let mut line = DumpLine {
            depth,
            kind: node.kind,
            rect: node.screen_rect(),
            offscreen: node.offscreen,
            password: node.password,
            focused: node.focused,
            ..DumpLine::default()
        };
        if node.password != Some(false) {
            out.push(line);
            return;
        }
        line.live_value = unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CurrentValue().ok())
                .map(|v| v.to_string())
        };
        line.text_pattern = unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .ok()
                .map(|_| true)
        };
        line.name = node.name();
        out.push(line);
        let Ok(children) = (unsafe {
            node.el
                .FindAllBuildCache(TreeScope_Children, &self.all, &self.cache)
        }) else {
            return;
        };
        for i in 0..unsafe { children.Length() }.unwrap_or(0) {
            if out.len() >= max_lines {
                break;
            }
            if let Ok(el) = unsafe { children.GetElement(i) } {
                self.dump_node(&Node::new(el), depth + 1, out, max_lines);
            }
        }
    }

    /// Read an edit box, document or combo box through its visible text or value. Returns whether
    /// the element's content was taken from the field itself (its children are then not read again).
    ///
    /// Order of reads:
    /// 1. Never read password controls or controls whose `IsPassword` could not be confirmed.
    /// 2. For `DOCUMENT` and `EDIT`, prefer `TextPattern::GetVisibleRanges` so terminals and long
    ///    documents only expose visible text. If `GetVisibleRanges` is empty or fails, NEVER fall
    ///    back to `DocumentRange` or full `Value`.
    /// 3. For `COMBO_BOX` or fields without `TextPattern`, read `ValuePattern::CurrentValue` on
    ///    demand and keep the tail at most `EDITABLE_LIMIT` (5000) chars (matching Mac).
    /// 4. Editable fields always emit an entry in `walk.editable` — even when empty — so clearing
    ///    an edit box removes its earlier draft in `Segmenter`.
    fn collect_field(&self, node: &Node, path: &FieldPath, walk: &mut Walk) -> bool {
        if node.password != Some(false) {
            if node.is_password() {
                walk.has_password = true;
            }
            return false;
        }
        if walk.over_budget() {
            return false;
        }
        let node_kind = node.kind.unwrap_or(0);

        if node_kind != kind::COMBO_BOX {
            match self.visible_text(node, node_kind, walk) {
                VisibleRead::Got {
                    text,
                    offset,
                    editable,
                } => {
                    let position = field_position(path, offset);
                    walk.elements += 1;
                    let field = FieldText {
                        raw: text,
                        clip: |text| capture_prefix(text, EDITABLE_LIMIT),
                    };
                    if editable {
                        if node.has_area() {
                            walk.editable_rects.push(node.screen_rect());
                        }
                        walk.editable.insert(position, field);
                        return true;
                    }
                    if !field.raw.trim().is_empty() {
                        walk.pieces.push((position, field));
                        return true;
                    }
                    return false;
                }
                VisibleRead::Empty { editable } => {
                    // Visible ranges succeeded with 0 ranges: never fall back to DocumentRange or
                    // full Value. If an editable edit box was cleared, still notify Segmenter to
                    // drop its previous draft.
                    if editable && node_kind == kind::EDIT {
                        let position = field_position(path, self.scroll_offset(node));
                        if node.has_area() {
                            walk.editable_rects.push(node.screen_rect());
                        }
                        walk.editable.insert(position, FieldText {
                            raw: String::new(),
                            clip: str::to_owned,
                        });
                        return true;
                    }
                    return false;
                }
                VisibleRead::Failed => {
                    // Do not fall back to DocumentRange or full Value on TextPattern controls.
                    return false;
                }
                VisibleRead::Unsupported => {}
            }
        }

        if walk.over_budget() {
            return false;
        }
        let value: Option<(String, bool)> = unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|pattern| {
                    let read_only = pattern
                        .CurrentIsReadOnly()
                        .map(|b| b.as_bool())
                        .unwrap_or(true);
                    // A read-only document value is the page address, not its text.
                    if node_kind == kind::DOCUMENT && read_only {
                        return None;
                    }
                    let text = pattern.CurrentValue().ok()?.to_string();
                    Some((text, !read_only))
                })
        };
        let Some((text, editable)) = value else {
            return false;
        };
        let field = FieldText {
            raw: text,
            clip: value_field_text,
        };
        walk.elements += 1;
        if editable {
            if node.has_area() {
                walk.editable_rects.push(node.screen_rect());
            }
            walk.editable.insert(path.clone(), field);
            return true;
        }
        if field.raw.trim().is_empty() {
            return false;
        }
        walk.pieces.push((path.clone(), field));
        true
    }

    fn is_read_only_value_pattern(&self, node: &Node) -> Option<bool> {
        unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CurrentIsReadOnly().ok())
                .map(|b| b.as_bool())
        }
    }

    fn scroll_offset(&self, node: &Node) -> Option<i32> {
        unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                .ok()
                .and_then(|p| p.CurrentVerticalScrollPercent().ok())
                .and_then(scroll_offset_bucket)
        }
    }

    /// Read ONLY the visible text of a document or edit box that exposes `IUIAutomationTextPattern`.
    /// Never falls back to `DocumentRange` when `GetVisibleRanges` is empty or fails.
    fn visible_text(&self, node: &Node, node_kind: i32, walk: &mut Walk) -> VisibleRead {
        unsafe {
            let Ok(pattern) = node
                .el
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            else {
                return VisibleRead::Unsupported;
            };
            let Ok(ranges) = pattern.GetVisibleRanges() else {
                return VisibleRead::Failed;
            };
            let Ok(len) = ranges.Length() else {
                return VisibleRead::Failed;
            };
            let editable = match self.is_read_only_value_pattern(node) {
                Some(read_only) => !read_only,
                None => node.focused && node_kind != kind::COMBO_BOX,
            };
            if len <= 0 {
                return VisibleRead::Empty { editable };
            }
            let limit = (EDITABLE_LIMIT + 1) as i32;
            let mut text = String::new();
            let mut chars = 0usize;
            for i in 0..len {
                if walk.over_budget() || chars > EDITABLE_LIMIT {
                    break;
                }
                if let Ok(range) = ranges.GetElement(i) {
                    if let Ok(part) = range.GetText(limit) {
                        let s = part.to_string();
                        chars += s.chars().count();
                        text.push_str(&s);
                        text.push('\n');
                    }
                }
            }
            let offset = self.scroll_offset(node);
            VisibleRead::Got {
                text,
                offset,
                editable,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy;
    use crate::segmenter::{Observation, Segmenter, SegmenterConfig, METHOD_UIA};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::mpsc;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        PostMessageW, PostQuitMessage, RegisterClassExW, SetWindowTextW, ShowWindow,
        TranslateMessage, UnregisterClassW, MSG, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WINDOW_STYLE,
        WM_CLOSE, WM_DESTROY, WNDCLASSEXW, WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    const ES_MULTILINE: u32 = 0x0004;
    const ES_PASSWORD: u32 = 0x0020;
    const ES_AUTOVSCROLL: u32 = 0x0040;

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain([0]).collect()
    }

    unsafe extern "system" fn test_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CLOSE => {
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    struct TestWin {
        hwnd: isize,
        edit_hwnd: isize,
        join: Option<std::thread::JoinHandle<()>>,
    }

    impl TestWin {
        fn spawn(
            class_suffix: &str,
            title: &str,
            edit_text: &str,
            with_password: Option<&str>,
        ) -> Self {
            let class_name = format!("TacitUiaTest_{class_suffix}_{}", std::process::id());
            let title = title.to_string();
            let edit_text = edit_text.to_string();
            let password_text = with_password.map(|s| s.to_string());
            let (tx, rx) = mpsc::channel::<(isize, isize)>();

            let join = std::thread::spawn(move || unsafe {
                let hinst = GetModuleHandleW(None).unwrap();
                let cls_w = wide(&class_name);
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    lpfnWndProc: Some(test_wnd_proc),
                    hInstance: hinst.into(),
                    lpszClassName: PCWSTR(cls_w.as_ptr()),
                    ..Default::default()
                };
                let _ = RegisterClassExW(&wc);
                let title_w = wide(&title);
                let hwnd = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(cls_w.as_ptr()),
                    PCWSTR(title_w.as_ptr()),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    40,
                    40,
                    500,
                    300,
                    None,
                    None,
                    hinst,
                    None,
                )
                .unwrap();

                let edit_cls = wide("EDIT");
                let edit_w = wide(&edit_text);
                let edit = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(edit_cls.as_ptr()),
                    PCWSTR(edit_w.as_ptr()),
                    WS_CHILD | WS_VISIBLE | WINDOW_STYLE(ES_MULTILINE | ES_AUTOVSCROLL),
                    10,
                    10,
                    460,
                    100,
                    hwnd,
                    None,
                    hinst,
                    None,
                )
                .unwrap();

                if let Some(pw) = password_text {
                    let pw_w = wide(&pw);
                    let _ = CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        PCWSTR(edit_cls.as_ptr()),
                        PCWSTR(pw_w.as_ptr()),
                        WS_CHILD | WS_VISIBLE | WINDOW_STYLE(ES_PASSWORD),
                        10,
                        120,
                        460,
                        30,
                        hwnd,
                        None,
                        hinst,
                        None,
                    );
                }

                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = tx.send((hwnd.0 as isize, edit.0 as isize));

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnregisterClassW(PCWSTR(cls_w.as_ptr()), hinst);
            });

            let (hwnd, edit_hwnd) = rx.recv().unwrap();
            std::thread::sleep(Duration::from_millis(80));
            Self {
                hwnd,
                edit_hwnd,
                join: Some(join),
            }
        }

        fn set_edit_text(&self, text: &str) {
            let w = wide(text);
            unsafe {
                let _ = SetWindowTextW(HWND(self.edit_hwnd as *mut _), PCWSTR(w.as_ptr()));
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }

    impl Drop for TestWin {
        fn drop(&mut self) {
            unsafe {
                let _ = PostMessageW(HWND(self.hwnd as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
            if let Some(j) = self.join.take() {
                let _ = j.join();
            }
        }
    }

    #[test]
    fn field_position_appends_scroll_offset_only_when_scrolled() {
        let base = vec![1, 2, 3];
        assert_eq!(field_position(&base, None), vec![1, 2, 3]);
        assert_eq!(field_position(&base, Some(425)), vec![1, 2, 3, -1, 425]);
        assert_eq!(scroll_offset_bucket(-1.0), None);
        assert_eq!(scroll_offset_bucket(0.0), None);
        assert_eq!(scroll_offset_bucket(f64::NAN), None);
        assert_eq!(scroll_offset_bucket(42.5), Some(425));
        assert_eq!(scroll_offset_bucket(120.0), Some(1000));
    }

    #[test]
    fn snapshot_is_complete_only_without_failure_truncation_or_block() {
        let clean = Snapshot::default();
        assert!(clean.is_complete());
        assert!(!Snapshot {
            failed: true,
            ..Snapshot::default()
        }
        .is_complete());
        assert!(!Snapshot {
            truncated: true,
            ..Snapshot::default()
        }
        .is_complete());
        assert!(!Snapshot {
            blocked: true,
            ..Snapshot::default()
        }
        .is_complete());
    }

    #[test]
    fn value_field_keeps_tail_at_most_5000_chars_and_dump_skips_passwords_and_redacts() {
        let long_text = format!("HEAD_MARKER {} TAIL_MARKER", "word ".repeat(1100));
        let kept = value_field_text(&long_text);
        assert!(kept.contains("TAIL_MARKER"));
        assert!(!kept.contains("HEAD_MARKER"));
        assert!(kept.chars().count() <= EDITABLE_LIMIT);

        for password in [Some(true), None] {
            let rendered = format_dump(&[DumpLine {
                password,
                live_value: Some("ShouldNeverAppear".into()),
                ..DumpLine::default()
            }]);
            assert!(rendered[0].contains("[skipped password]"));
            assert!(!rendered[0].contains("ShouldNeverAppear"));
        }

        let secret = format_dump(&[DumpLine {
            password: Some(false),
            name: "Token".into(),
            live_value: Some("sk-ant-api03-1234567890abcdef1234567890".into()),
            ..DumpLine::default()
        }]);
        assert!(!secret[0].contains("sk-ant-api03-1234567890abcdef1234567890"));
        assert!(secret[0].contains("[已脱敏:Anthropic]"));
    }

    #[test]
    fn win32_uia_invalid_handle_fails_and_marks_incomplete() {
        // Run on a dedicated MTA thread so COM state is isolated from other parallel tests.
        let snap = std::thread::spawn(|| {
            let _com = ComScope::multithreaded();
            let reader = UiaReader::new(Limits::default()).expect("UIA reader on MTA thread");
            reader.read(0, &|_| false)
        })
        .join()
        .unwrap();
        assert!(snap.failed);
        assert!(snap.truncated);
        assert!(!snap.is_complete());
    }

    #[test]
    #[ignore = "needs interactive desktop session (Session 1)"]
    fn win32_uia_skips_password_field_and_dump_redacts_secrets() {
        let win = TestWin::spawn(
            "pw",
            "Tacit Password Fixture",
            "普通文字 sk-ant-api03-1234567890abcdef1234567890 结束",
            Some("FictionPass_998877!"),
        );
        let hwnd = win.hwnd;
        let (snap, dump) = std::thread::spawn(move || {
            let _com = ComScope::multithreaded();
            let reader = UiaReader::new(Limits::default()).expect("UIA reader");
            let snap = reader.read(hwnd, &|_| false);
            let dump = reader.dump(hwnd, 200).join("\n");
            (snap, dump)
        })
        .join()
        .unwrap();

        assert!(snap.has_password, "password field must be detected");
        let all_text = format!(
            "{} {:?}",
            snap.text.lines.join("\n"),
            snap.text.editable.values().collect::<Vec<_>>()
        );
        assert!(
            !all_text.contains("FictionPass_998877!"),
            "password value must never be read: {all_text}"
        );

        assert!(
            !dump.contains("FictionPass_998877!"),
            "dump must never leak password value"
        );
        assert!(
            dump.contains("[skipped password]"),
            "dump should mark skipped password control: {dump}"
        );
        assert!(
            !dump.contains("sk-ant-api03-1234567890abcdef1234567890"),
            "dump must redact secrets before printing: {dump}"
        );
        assert!(
            dump.contains("[已脱敏:Anthropic]"),
            "dump should show redaction placeholder: {dump}"
        );
    }

    #[test]
    #[ignore = "needs interactive desktop session (Session 1)"]
    fn win32_uia_marks_private_title_blocked_and_truncation_incomplete() {
        let win = TestWin::spawn(
            "priv",
            "Synthetic Tab - [InPrivate] - Microsoft\u{200B} Edge",
            "私密窗口虚构正文",
            None,
        );
        let hwnd = win.hwnd;
        let (blocked_snap, invalid, trunc) = std::thread::spawn(move || {
            let _com = ComScope::multithreaded();
            let reader = UiaReader::new(Limits::default()).expect("UIA reader");
            let blocked_snap = reader.read(hwnd, &|t| policy::should_skip("msedge.exe", t, &[]));
            let invalid = reader.read(0, &|_| false);
            let tiny = UiaReader::new(Limits {
                max_elements: 1,
                budget: Duration::from_secs(1),
                max_depth: 60,
            })
            .expect("tiny UIA reader");
            let trunc = tiny.read(hwnd, &|_| false);
            (blocked_snap, invalid, trunc)
        })
        .join()
        .unwrap();

        assert!(blocked_snap.blocked);
        assert!(!blocked_snap.is_complete());
        assert_eq!(blocked_snap.chars, 0);

        assert!(invalid.failed);
        assert!(invalid.truncated);
        assert!(!invalid.is_complete());

        assert!(trunc.truncated);
        assert!(!trunc.is_complete());
    }

    #[test]
    #[ignore = "needs interactive desktop session (Session 1)"]
    fn win32_uia_readers_started_together_all_work() {
        let start = std::sync::Arc::new(std::sync::Barrier::new(8));
        let started: Vec<_> = (0..8).map(|_| {
            let start = std::sync::Arc::clone(&start);
            std::thread::spawn(move || {
                let _com = ComScope::multithreaded();
                start.wait();
                // Bound to a name, so the reader is released before COM is shut down on this thread.
                let reader = UiaReader::new(Limits::default());
                reader.is_some()
            })
        }).collect();
        assert!(started.into_iter().all(|thread| thread.join().unwrap()));
    }

    #[test]
    #[ignore = "needs interactive desktop session (Session 1)"]
    fn win32_uia_emits_empty_entry_when_edit_cleared_and_reads_visible_only() {
        let win = TestWin::spawn("edit", "Tacit Edit Fixture", "旧草稿内容", None);
        let hwnd = win.hwnd;
        let read_once = |h: isize| {
            std::thread::spawn(move || {
                let _com = ComScope::multithreaded();
                let reader = UiaReader::new(Limits::default()).expect("UIA reader");
                reader.read(h, &|_| false)
            })
            .join()
            .unwrap()
        };

        let snap1 = read_once(hwnd);
        assert!(snap1.is_complete());
        assert!(
            snap1
                .text
                .editable
                .values()
                .any(|lines| lines.iter().any(|l| l.contains("旧草稿内容"))),
            "expected initial editable draft, got {:?}",
            snap1.text
        );

        let mut seg = Segmenter::new("win-edit0001", SegmenterConfig::default());
        let t0 = 1_794_000_000_000i64;
        seg.observe(
            Observation::new(
                t0,
                "fixture.exe".into(),
                "Fixture".into(),
                "Tacit Edit Fixture".into(),
            )
            .with_hwnd(hwnd),
        );
        let key = seg.current_key().unwrap().to_string();
        let gen = seg.current_generation().unwrap();
        seg.apply_text(
            &key,
            hwnd,
            gen,
            &snap1.text.lines,
            snap1.text.editable,
            METHOD_UIA,
            t0 + 1_000,
        );

        // Clear the edit box: UIA must emit an empty Vec for the same field path so Segmenter drops the draft.
        win.set_edit_text("");
        let snap2 = read_once(hwnd);
        assert!(
            snap2.text.editable.values().any(Vec::is_empty),
            "cleared edit box must emit an empty editable entry, got {:?}",
            snap2.text.editable
        );
        seg.apply_text(
            &key,
            hwnd,
            gen,
            &snap2.text.lines,
            snap2.text.editable,
            METHOD_UIA,
            t0 + 5_000,
        );
        seg.observe(
            Observation::new(
                t0 + 20_000,
                "fixture.exe".into(),
                "Fixture".into(),
                "Tacit Edit Fixture".into(),
            )
            .with_hwnd(hwnd),
        );
        let records = seg.flush();
        assert_eq!(records.len(), 1);
        assert!(
            !records[0].body.contains("旧草稿内容"),
            "erased draft leaked into record body: {:?}",
            records[0].body
        );

        // Re-populating the edit box updates the segment cleanly (note: Win32's built-in EDIT UIA
        // proxy caps ValuePattern at 4096 chars; >5000 tail truncation is verified in
        // `value_field_keeps_tail_at_most_5000_chars_and_dump_skips_passwords_and_redacts`).
        let updated_text = format!("UPDATED_HEAD {} UPDATED_TAIL", "word ".repeat(400));
        win.set_edit_text(&updated_text);
        let snap3 = read_once(hwnd);
        let joined: String = snap3
            .text
            .editable
            .values()
            .flatten()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        assert!(joined.contains("UPDATED_HEAD"));
        assert!(joined.contains("UPDATED_TAIL"));
        assert!(joined.chars().count() <= EDITABLE_LIMIT);
    }
}
