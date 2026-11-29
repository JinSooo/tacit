//! Locate the composer without fetching any UI Automation text or edit values.

use crate::screen_text::logic::ScreenRect;
use windows::core::{Interface, VARIANT};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomation6, IUIAutomationCacheRequest,
    IUIAutomationCondition, TreeScope_Descendants, UIA_BoundingRectanglePropertyId,
    UIA_ControlTypePropertyId, UIA_EditControlTypeId, UIA_IsOffscreenPropertyId,
    UIA_IsPasswordPropertyId,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ComposerBounds {
    pub(super) left: i32,
    pub(super) top: i32,
}

/// Check whether an Edit element rectangle corresponds to the conversation composer in the lower
/// conversation pane. Checking `bottom > center_y` (with `top` below the top quarter) keeps the
/// match reliable even when the user drags the composer taller past the window's vertical midpoint.
pub(super) fn is_composer_rect(rect: ScreenRect, window: ScreenRect) -> bool {
    let (left, top, right, bottom) = window;
    let center_x = left + (right - left) / 2;
    let center_y = top + (bottom - top) / 2;
    let min_top = top + (bottom - top) / 4;
    let (r_left, r_top, r_right, r_bottom) = rect;
    r_left >= left
        && r_left < center_x
        && r_right > center_x
        && r_right <= right
        && r_top >= min_top
        && r_bottom > center_y
        && r_bottom > r_top
        && r_bottom <= bottom
}

pub(super) struct InputBounds {
    automation: IUIAutomation,
    fields: IUIAutomationCondition,
    cache: IUIAutomationCacheRequest,
}

impl InputBounds {
    pub(super) fn new() -> Option<Self> {
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            if let Ok(newer) = automation.cast::<IUIAutomation6>() {
                let _ = newer.SetConnectionTimeout(500);
                let _ = newer.SetTransactionTimeout(500);
            }
            let edits = automation
                .CreatePropertyCondition(
                    UIA_ControlTypePropertyId,
                    &VARIANT::from(UIA_EditControlTypeId.0),
                )
                .ok()?;
            let passwords = automation
                .CreatePropertyCondition(UIA_IsPasswordPropertyId, &VARIANT::from(true))
                .ok()?;
            let fields = automation.CreateOrCondition(&edits, &passwords).ok()?;
            let cache = automation.CreateCacheRequest().ok()?;
            for property in [
                UIA_BoundingRectanglePropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsPasswordPropertyId,
            ] {
                cache.AddProperty(property).ok()?;
            }
            Some(Self {
                automation,
                fields,
                cache,
            })
        }
    }

    /// Return the upper-left corner of the wide input field in the lower conversation pane.
    /// If the provider does not expose that field, the screenshot cannot safely go to OCR.
    pub(super) fn composer_bounds(&self, hwnd: HWND, window: ScreenRect) -> Option<ComposerBounds> {
        let mut composer: Option<ComposerBounds> = None;
        unsafe {
            let root = self.automation.ElementFromHandle(hwnd).ok()?;
            let elements = root
                .FindAllBuildCache(TreeScope_Descendants, &self.fields, &self.cache)
                .ok()?;
            for index in 0..elements.Length().ok()? {
                let element = elements.GetElement(index).ok()?;
                if element.CachedIsOffscreen().ok()?.as_bool() {
                    continue;
                }
                if element.CachedIsPassword().ok()?.as_bool() {
                    return None;
                }
                let rect = element.CachedBoundingRectangle().ok()?;
                let bounds = (rect.left, rect.top, rect.right, rect.bottom);
                if is_composer_rect(bounds, window) {
                    composer = Some(match composer {
                        Some(current) if current.top <= rect.top => current,
                        _ => ComposerBounds {
                            left: rect.left,
                            top: rect.top,
                        },
                    });
                }
            }
        }
        composer
    }
}

#[cfg(test)]
mod tests {
    use super::is_composer_rect;

    #[test]
    fn composer_rect_matches_default_and_tall_dragged_input_but_rejects_search_box() {
        // Real Windows WeChat 4.1.15 window at 144 DPI: 1551x1160.
        let window = (1078, 554, 2629, 1714);
        // Default mmui::ChatInputField height (118 px).
        assert!(is_composer_rect((1569, 1500, 2587, 1618), window));
        // Input box dragged taller past the window's vertical midpoint (center_y = 1134).
        assert!(is_composer_rect((1569, 1020, 2587, 1618), window));
        // Sidebar search box mmui::XValidatorTextEdit must not match.
        assert!(!is_composer_rect((1236, 622, 1458, 652), window));
    }
}
