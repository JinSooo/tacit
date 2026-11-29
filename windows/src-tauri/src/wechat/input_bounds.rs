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

    /// Return the upper edge of the wide input field in the lower-right conversation pane.
    /// If the provider does not expose that field, the screenshot cannot safely go to OCR.
    pub(super) fn composer_top(&self, hwnd: HWND, window: ScreenRect) -> Option<i32> {
        let (left, top, right, bottom) = window;
        let center_x = left + (right - left) / 2;
        let center_y = top + (bottom - top) / 2;
        let mut composer = None;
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
                if rect.left >= left
                    && rect.left < center_x
                    && rect.right > center_x
                    && rect.right <= right
                    && rect.top >= center_y
                    && rect.bottom > rect.top
                    && rect.bottom <= bottom
                {
                    composer = Some(composer.map_or(rect.top, |y: i32| y.min(rect.top)));
                }
            }
        }
        composer
    }
}
