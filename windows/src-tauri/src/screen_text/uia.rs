//! Reading the text of one window through UI Automation (UIA), the Windows counterpart of
//! `collector/Sources/Collector/AXReader.swift` and bound by the same limits: 3000 elements,
//! 60 levels, about 200 ms, only elements that overlap the visible window, password fields
//! skipped, an editable field cut at 5000 characters.
//!
//! The tree is walked one node at a time with a cache request: a single cross-process call
//! (`FindAllBuildCache`) returns all the children of a node together with the properties read
//! here (type, name, rectangle, visibility, password, focus, value), so reading them afterwards
//! costs no further cross-process calls. Children are visited largest first so the main content
//! uses the budget before side bars and toolbars; the output is sorted back into document order.
//!
//! The reader owns COM objects and must stay on the thread that created it (initialised for the
//! multithreaded apartment by [`ComScope`]).

use super::logic::{
    capture_prefix, lines, rects_intersect, FieldPath, ScreenRect, WindowText, EDITABLE_LIMIT,
};
use std::time::{Duration, Instant};
use windows::core::{Interface, VARIANT};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomation6, IUIAutomationCacheRequest,
    IUIAutomationCondition, IUIAutomationElement, IUIAutomationTextPattern,
    IUIAutomationValuePattern, TreeScope_Children, UIA_BoundingRectanglePropertyId,
    UIA_ControlTypePropertyId, UIA_HasKeyboardFocusPropertyId, UIA_IsOffscreenPropertyId,
    UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_TextPatternId, UIA_ValueIsReadOnlyPropertyId,
    UIA_ValuePatternId, UIA_ValueValuePropertyId,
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
    pub chars: usize,
    pub elements: usize,
    pub truncated: bool,
    pub ms: u64,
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
    kind: i32,
    rect: RECT,
    offscreen: bool,
    password: bool,
    focused: bool,
}

impl Node {
    fn new(el: IUIAutomationElement) -> Self {
        unsafe {
            Self {
                kind: el.CachedControlType().map(|t| t.0).unwrap_or(0),
                rect: el.CachedBoundingRectangle().unwrap_or_default(),
                offscreen: el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false),
                password: el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false),
                focused: el
                    .CachedHasKeyboardFocus()
                    .map(|b| b.as_bool())
                    .unwrap_or(false),
                el,
            }
        }
    }

    fn name(&self) -> String {
        unsafe { self.el.CachedName() }
            .map(|name| name.to_string())
            .unwrap_or_default()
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

struct Walk {
    deadline: Instant,
    max_elements: usize,
    max_depth: usize,
    window: Option<ScreenRect>,
    elements: usize,
    truncated: bool,
    has_password: bool,
    pieces: Vec<(FieldPath, String)>,
    editable: std::collections::BTreeMap<FieldPath, Vec<String>>,
    editable_rects: Vec<ScreenRect>,
}

impl Walk {
    fn over_budget(&mut self) -> bool {
        if self.elements >= self.max_elements || Instant::now() > self.deadline {
            self.truncated = true;
            return true;
        }
        false
    }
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
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            // A window that stops answering must not hold the reader for the default 20 s.
            if let Ok(newer) = automation.cast::<IUIAutomation6>() {
                let _ = newer.SetConnectionTimeout(1000);
                let _ = newer.SetTransactionTimeout(1000);
            }
            let cache = automation.CreateCacheRequest().ok()?;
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
            // A pattern's own values are cached only when named as properties too.
            cache.AddProperty(UIA_ValueValuePropertyId).ok()?;
            cache.AddProperty(UIA_ValueIsReadOnlyPropertyId).ok()?;
            cache.AddPattern(UIA_ValuePatternId).ok()?;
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
    /// cannot be read yields an empty snapshot.
    pub fn read(&self, hwnd: isize, blocked_title: &dyn Fn(&str) -> bool) -> Snapshot {
        let started = Instant::now();
        let mut snapshot = Snapshot::default();
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(hwnd as *mut _), &self.cache)
        };
        let Ok(root) = root else {
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        };
        let root = Node::new(root);
        // The window's own title may have changed to something blocked since the caller looked.
        if blocked_title(&root.name()) {
            snapshot.ms = started.elapsed().as_millis() as u64;
            return snapshot;
        }
        let window = root.has_area().then(|| root.screen_rect());
        let mut walk = Walk {
            deadline: started + self.limits.budget,
            max_elements: self.limits.max_elements,
            max_depth: self.limits.max_depth,
            window,
            elements: 1,
            truncated: false,
            has_password: false,
            pieces: Vec::new(),
            editable: Default::default(),
            editable_rects: Vec::new(),
        };
        self.visit(&root, 0, &mut Vec::new(), &mut walk);

        // Document order, no repeated line.
        walk.pieces.sort_by(|a, b| a.0.cmp(&b.0));
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        let mut chars = 0usize;
        for (_, text) in &walk.pieces {
            for line in lines(text) {
                if seen.insert(line.clone()) {
                    chars += line.chars().count();
                    out.push(line);
                }
            }
        }
        for field in walk.editable.values() {
            for line in field {
                if seen.insert(line.clone()) {
                    chars += line.chars().count();
                }
            }
        }
        snapshot.text = WindowText {
            lines: out,
            editable: walk.editable,
        };
        snapshot.editable_rects = walk.editable_rects;
        snapshot.window_rect = window;
        snapshot.has_password = walk.has_password;
        snapshot.chars = chars;
        snapshot.elements = walk.elements;
        snapshot.truncated = walk.truncated;
        snapshot.ms = started.elapsed().as_millis() as u64;
        snapshot
    }

    fn visit(&self, node: &Node, depth: usize, path: &mut FieldPath, walk: &mut Walk) {
        if node.password {
            walk.has_password = true;
            return;
        }
        // A document is read last, and only when nothing is below it: a web page's document has
        // the address as its value and its text below it, a plain text editor's has the text itself.
        if node.kind != kind::DOCUMENT
            && is_field(node.kind)
            && self.collect_field(node, path, walk)
        {
            return;
        }
        if name_is_content(node.kind) {
            let name = node.name();
            if !name.trim().is_empty() && !is_type_name(name.trim()) {
                walk.pieces.push((path.clone(), name));
            }
        }
        if is_leaf(node.kind) {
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
            return;
        };
        // Only elements that are looked at count against the limit: a list of thousands of rows
        // arrives in one call and is skipped cheaply except for the rows on screen.
        let count = unsafe { children.Length() }
            .unwrap_or(0)
            .min(MAX_CHILDREN_EXAMINED);
        let mut visible: Vec<(i32, Node)> = Vec::new();
        for index in 0..count {
            if walk.elements >= walk.max_elements {
                walk.truncated = true;
                break;
            }
            let Ok(el) = (unsafe { children.GetElement(index) }) else {
                continue;
            };
            let child = Node::new(el);
            if child.offscreen {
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
            self.visit(&child, depth + 1, path, walk);
            path.pop();
        }
        if node.kind == kind::DOCUMENT && looked_at == 0 {
            self.collect_field(node, path, walk);
        }
    }

    /// The tree below a window as indented lines (type, name, rectangle, flags), for diagnosing a
    /// window that does not read as expected. Not used by the collector.
    pub fn dump(&self, hwnd: isize, max_lines: usize) -> Vec<String> {
        let mut out = Vec::new();
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(hwnd as *mut _), &self.cache)
        };
        if let Ok(root) = root {
            self.dump_node(&Node::new(root), 0, &mut out, max_lines);
        }
        out
    }

    fn dump_node(&self, node: &Node, depth: usize, out: &mut Vec<String>, max_lines: usize) {
        if out.len() >= max_lines || depth > 12 {
            return;
        }
        let value = unsafe {
            node.el
                .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CachedValue().ok())
                .map(|v| v.to_string())
        };
        let live_value = unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|p| p.CurrentValue().ok())
                .map(|v| v.to_string())
        };
        let text = unsafe {
            node.el
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .ok()
                .map(|_| true)
        };
        out.push(format!(
            "{}type={} name={:?} rect={:?} off={} pw={} focus={} cached_value={:?} live_value={:?} text_pattern={:?}",
            "  ".repeat(depth),
            node.kind,
            node.name().chars().take(40).collect::<String>(),
            node.screen_rect(),
            node.offscreen,
            node.password,
            node.focused,
            value.map(|v| v.chars().take(30).collect::<String>()),
            live_value.map(|v| v.chars().take(30).collect::<String>()),
            text
        ));
        let Ok(children) = (unsafe {
            node.el
                .FindAllBuildCache(TreeScope_Children, &self.all, &self.cache)
        }) else {
            return;
        };
        for i in 0..unsafe { children.Length() }.unwrap_or(0) {
            if let Ok(el) = unsafe { children.GetElement(i) } {
                self.dump_node(&Node::new(el), depth + 1, out, max_lines);
            }
        }
    }

    /// Read an edit box, document or combo box through its value or text. Returns whether the
    /// element's content was taken from the field itself (its children are then not read again).
    fn collect_field(&self, node: &Node, path: &FieldPath, walk: &mut Walk) -> bool {
        let value: Option<(String, bool)> = unsafe {
            node.el
                .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                .ok()
                .and_then(|pattern| {
                    let text = pattern.CachedValue().ok()?.to_string();
                    let read_only = pattern
                        .CachedIsReadOnly()
                        .map(|b| b.as_bool())
                        .unwrap_or(true);
                    Some((text, !read_only))
                })
        };
        let (text, editable) = match value {
            // A read-only document value is the page address, not its text.
            Some((text, editable))
                if !text.trim().is_empty() && (editable || node.kind != kind::DOCUMENT) =>
            {
                (text, editable)
            }
            // The text pattern is a call into the other process: not once the time is up.
            _ if Instant::now() > walk.deadline => return false,
            _ => match self.text_pattern(node) {
                // A document with the keyboard focus is what is being typed in.
                Some(text) => (text, node.focused && node.kind != kind::COMBO_BOX),
                None => return false,
            },
        };
        if text.trim().is_empty() {
            return false;
        }
        walk.elements += 1;
        if editable {
            if node.has_area() {
                walk.editable_rects.push(node.screen_rect());
            }
            walk.editable
                .insert(path.clone(), lines(&capture_prefix(&text, EDITABLE_LIMIT)));
        } else {
            walk.pieces
                .push((path.clone(), capture_prefix(&text, EDITABLE_LIMIT)));
        }
        true
    }

    /// The visible text of a document or edit box that exposes the text pattern.
    fn text_pattern(&self, node: &Node) -> Option<String> {
        unsafe {
            let pattern = node
                .el
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .ok()?;
            let limit = (EDITABLE_LIMIT + 1) as i32;
            let mut text = String::new();
            if let Ok(ranges) = pattern.GetVisibleRanges() {
                for i in 0..ranges.Length().unwrap_or(0) {
                    if let Ok(range) = ranges.GetElement(i) {
                        if let Ok(part) = range.GetText(limit) {
                            text.push_str(&part.to_string());
                            text.push('\n');
                        }
                    }
                }
            }
            if text.trim().is_empty() {
                text = pattern
                    .DocumentRange()
                    .ok()?
                    .GetText(limit)
                    .ok()?
                    .to_string();
            }
            Some(text)
        }
    }
}
