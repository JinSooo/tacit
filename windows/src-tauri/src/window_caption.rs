use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Dwm::DwmGetWindowAttribute;
use windows_sys::Win32::Graphics::Dwm::DWMWA_USE_IMMERSIVE_DARK_MODE;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW};
use windows_sys::Win32::UI::Controls::{
    BeginBufferedPaint, BufferedPaintInit, BufferedPaintSetAlpha, BufferedPaintUnInit,
    EndBufferedPaint, BPBF_TOPDOWNDIB,
};
use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetCapture, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TME_NONCLIENT,
    TRACKMOUSEEVENT,
};
use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const TOOLBAR_HEIGHT: i32 = 44;
const BUTTON_WIDTH: i32 = 46;
const BUTTONS: [u32; 3] = [HTMINBUTTON, HTMAXBUTTON, HTCLOSE];

pub(crate) fn extend(hwnd: HWND, surface: HWND) {
    unsafe {
        if IsChild(hwnd, surface) != 0
            && SetWindowSubclass(hwnd, Some(window_proc), 1, surface as usize) != 0
        {
            BufferedPaintInit();
            SetWindowPos(
                hwnd,
                null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
            reserve_caption_buttons(hwnd, surface);
        }
    }
}

unsafe fn scale(hwnd: HWND, dip: i32) -> i32 {
    (dip * (GetDpiForWindow(hwnd).max(96) as i32) + 48) / 96
}

unsafe fn caption_bounds(hwnd: HWND) -> RECT {
    let mut bounds: RECT = zeroed();
    GetClientRect(hwnd, &mut bounds);
    bounds.left = (bounds.right - scale(hwnd, BUTTON_WIDTH) * 3).max(0);
    bounds.bottom = scale(hwnd, TOOLBAR_HEIGHT);
    bounds
}

// The NSH surface is a child HWND. The caption buttons live in the top-level window so the
// top-level window receives their non-client mouse messages, including the maximize hover.
unsafe fn reserve_caption_buttons(hwnd: HWND, surface: HWND) {
    let mut bounds: RECT = zeroed();
    if IsChild(hwnd, surface) == 0
        || GetClientRect(hwnd, &mut bounds) == 0
        || bounds.right <= 0
        || bounds.bottom <= 0
    {
        return;
    }
    let region = CreateRectRgn(0, 0, bounds.right, bounds.bottom);
    let buttons = caption_bounds(hwnd);
    let caption = CreateRectRgn(buttons.left, 0, bounds.right, buttons.bottom);
    if region.is_null()
        || caption.is_null()
        || CombineRgn(region, region, caption, RGN_DIFF) == 0
        || SetWindowRgn(surface, region, 1) == 0
    {
        DeleteObject(region);
    }
    DeleteObject(caption);
}

unsafe fn caption_hit(hwnd: HWND, mut point: POINT) -> Option<u32> {
    if ScreenToClient(hwnd, &mut point) == 0 {
        return None;
    }
    let bounds = caption_bounds(hwnd);
    if PtInRect(&bounds, point) == 0 {
        return None;
    }
    BUTTONS
        .get(((point.x - bounds.left) / scale(hwnd, BUTTON_WIDTH)) as usize)
        .copied()
}

unsafe fn paint_caption(hwnd: HWND, dc: HDC) {
    if dc.is_null() {
        return;
    }
    let bounds = caption_bounds(hwnd);
    let mut surface = null_mut();
    let buffer = BeginBufferedPaint(dc, &bounds, BPBF_TOPDOWNDIB, null(), &mut surface);
    if buffer == 0 {
        draw_buttons(hwnd, dc, bounds);
        return;
    }
    draw_buttons(hwnd, surface, bounds);
    BufferedPaintSetAlpha(buffer, null(), 255);
    EndBufferedPaint(buffer, 1);
}

unsafe fn draw_buttons(hwnd: HWND, dc: HDC, bounds: RECT) {
    let mut cursor: POINT = zeroed();
    let hovered = if GetCursorPos(&mut cursor) != 0 && GetForegroundWindow() == hwnd {
        caption_hit(hwnd, cursor)
    } else {
        None
    };
    let mut dark = 0i32;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
        (&mut dark as *mut i32).cast(),
        size_of::<i32>() as u32,
    );
    let mut contrast: HIGHCONTRASTW = zeroed();
    contrast.cbSize = size_of::<HIGHCONTRASTW>() as u32;
    SystemParametersInfoW(
        SPI_GETHIGHCONTRAST,
        contrast.cbSize,
        (&mut contrast as *mut HIGHCONTRASTW).cast(),
        0,
    );
    let high_contrast = contrast.dwFlags & HCF_HIGHCONTRASTON != 0;
    let (background, hover, foreground) = if high_contrast {
        (
            GetSysColor(COLOR_WINDOW),
            GetSysColor(COLOR_HIGHLIGHT),
            GetSysColor(COLOR_WINDOWTEXT),
        )
    } else if dark != 0 {
        (0x141111, 0x32322e, 0xf6f5f5)
    } else {
        (0xfafafa, 0xe5e1e1, 0x151212)
    };
    let width = scale(hwnd, BUTTON_WIDTH);
    // DC_PEN is always one physical pixel, even when the rest of the
    // toolbar is drawn at 150% or 200%. Keep the glyph around 10 DIPs.
    let weight = scale(hwnd, 1);
    let half = (scale(hwnd, 10) - weight + 1) / 2;
    let center_y = bounds.bottom / 2;
    let brush = GetStockObject(DC_BRUSH);
    for (index, button) in BUTTONS.into_iter().enumerate() {
        let left = bounds.left + index as i32 * width;
        let rect = RECT {
            left,
            right: left + width,
            ..bounds
        };
        let (fill, line) = match (hovered == Some(button), high_contrast, button) {
            (true, true, _) => (hover, GetSysColor(COLOR_HIGHLIGHTTEXT)),
            (true, false, HTCLOSE) => (0x3123e8, 0xffffff),
            (true, false, _) => (hover, foreground),
            _ => (background, foreground),
        };
        SetDCBrushColor(dc, fill);
        FillRect(dc, &rect, brush);
        let pen = CreatePen(PS_SOLID, weight, line);
        let original_pen = if pen.is_null() {
            SetDCPenColor(dc, line);
            SelectObject(dc, GetStockObject(DC_PEN))
        } else {
            SelectObject(dc, pen)
        };
        let left = left + width / 2 - half;
        let right = left + 2 * half;
        let top = center_y - half;
        let bottom = center_y + half;
        let stroke = |from: (i32, i32), to: (i32, i32)| {
            MoveToEx(dc, from.0, from.1, null_mut());
            LineTo(dc, to.0, to.1);
        };
        match button {
            HTMINBUTTON => stroke((left, center_y), (right + 1, center_y)),
            HTCLOSE => {
                stroke((left, top), (right + 1, bottom + 1));
                stroke((right, top), (left - 1, bottom + 1));
            }
            _ => {
                let original_brush = SelectObject(dc, GetStockObject(NULL_BRUSH));
                if IsZoomed(hwnd) != 0 {
                    let offset = scale(hwnd, 2);
                    Rectangle(dc, left, top + offset, right + 1 - offset, bottom + 1);
                    stroke((left + offset, top + offset), (left + offset, top));
                    stroke((left + offset, top), (right, top));
                    stroke((right, top), (right, bottom + 1 - offset));
                    stroke((right, bottom - offset), (right - offset, bottom - offset));
                } else {
                    Rectangle(dc, left, top, right + 1, bottom + 1);
                }
                SelectObject(dc, original_brush);
            }
        }
        SelectObject(dc, original_pen);
        if !pen.is_null() {
            DeleteObject(pen);
        }
    }
}

fn mouse_point(lparam: LPARAM) -> POINT {
    POINT {
        x: lparam as i16 as i32,
        y: (lparam >> 16) as i16 as i32,
    }
}

fn release_command(pressed: u32, released: Option<u32>, maximized: bool) -> Option<u32> {
    if released != Some(pressed) {
        return None;
    }
    match pressed {
        HTMINBUTTON => Some(SC_MINIMIZE),
        HTMAXBUTTON if maximized => Some(SC_RESTORE),
        HTMAXBUTTON => Some(SC_MAXIMIZE),
        HTCLOSE => Some(SC_CLOSE),
        _ => None,
    }
}

// The default caption handler checks Windows' own button rectangles. Track a press
// against the painted ones instead. This subclass only lives for one mouse gesture.
unsafe extern "system" fn pressed_button_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    pressed: usize,
) -> LRESULT {
    match message {
        WM_LBUTTONUP | WM_NCLBUTTONUP => {
            RemoveWindowSubclass(hwnd, Some(pressed_button_proc), id);
            if GetCapture() == hwnd {
                let mut point = mouse_point(lparam);
                // With capture the release normally arrives in client coordinates.
                let released = if message == WM_NCLBUTTONUP || ClientToScreen(hwnd, &mut point) != 0
                {
                    caption_hit(hwnd, point)
                } else {
                    None
                };
                let command = release_command(pressed as u32, released, IsZoomed(hwnd) != 0);
                ReleaseCapture();
                if let Some(command) = command {
                    // Follow the same close request and frame-saving path as Alt+F4.
                    PostMessageW(hwnd, WM_SYSCOMMAND, command as WPARAM, 0);
                }
            }
            return 0;
        }
        WM_CAPTURECHANGED | WM_CANCELMODE | WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(pressed_button_proc), id);
            if message != WM_CAPTURECHANGED && GetCapture() == hwnd {
                ReleaseCapture();
            }
        }
        WM_MOUSEMOVE => {
            InvalidateRect(hwnd, &caption_bounds(hwnd), 0);
            return 0;
        }
        _ => {}
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    surface: usize,
) -> LRESULT {
    match message {
        WM_NCCALCSIZE if wparam != 0 => {
            // Preserve the side and bottom resize borders and remove the standard title row.
            let params = lparam as *mut NCCALCSIZE_PARAMS;
            let top = (*params).rgrc[0].top;
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            let dpi = GetDpiForWindow(hwnd);
            (*params).rgrc[0].top = top
                + if IsZoomed(hwnd) == 0 {
                    1
                } else {
                    GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi)
                        + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi)
                };
            result
        }
        WM_NCHITTEST => {
            let normal = DefSubclassProc(hwnd, message, wparam, lparam);
            if normal != HTCLIENT as LRESULT {
                return normal;
            }
            let point = mouse_point(lparam);
            // Windows 11 uses HTMAXBUTTON to show Snap Layouts above the maximize control.
            caption_hit(hwnd, point).map_or(normal, |button| button as LRESULT)
        }
        WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK if BUTTONS.contains(&(wparam as u32)) => {
            if SetWindowSubclass(hwnd, Some(pressed_button_proc), 1, wparam) != 0 {
                SetCapture(hwnd);
                if GetCapture() == hwnd {
                    return 0;
                }
                RemoveWindowSubclass(hwnd, Some(pressed_button_proc), 1);
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        WM_NCMOUSEMOVE | WM_NCMOUSELEAVE | WM_THEMECHANGED | WM_SETTINGCHANGE
        | WM_SYSCOLORCHANGE | WM_ACTIVATE => {
            if message == WM_NCMOUSEMOVE && BUTTONS.contains(&(wparam as u32)) {
                TrackMouseEvent(&mut TRACKMOUSEEVENT {
                    cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE | TME_NONCLIENT,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                });
            }
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            InvalidateRect(hwnd, &caption_bounds(hwnd), 0);
            result
        }
        WM_PAINT => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            let dc = GetDC(hwnd);
            paint_caption(hwnd, dc);
            ReleaseDC(hwnd, dc);
            result
        }
        WM_PRINTCLIENT => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            paint_caption(hwnd, wparam as HDC);
            result
        }
        WM_SIZE | WM_DPICHANGED => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            reserve_caption_buttons(hwnd, surface as HWND);
            InvalidateRect(hwnd, &caption_bounds(hwnd), 0);
            result
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(window_proc), id);
            BufferedPaintUnInit();
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, message, wparam, lparam),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maximize_toggles_to_restore_only_on_a_matching_release() {
        assert_eq!(
            release_command(HTMAXBUTTON, Some(HTMAXBUTTON), true),
            Some(SC_RESTORE)
        );
        assert_eq!(release_command(HTMAXBUTTON, Some(HTCLOSE), true), None);
        assert_eq!(release_command(HTCLOSE, None, false), None);
    }

    #[test]
    fn painted_buttons_send_one_window_command_or_cancel_without_closing() {
        // Exercise the installed window procedure on a hidden fixture. Inspect the
        // queue without executing the system commands or touching a user's window.
        unsafe {
            let make = |parent: HWND, style| {
                let window = CreateWindowExW(
                    0,
                    windows_sys::core::w!("STATIC"),
                    null(),
                    style,
                    0,
                    0,
                    960,
                    540,
                    parent,
                    null_mut(),
                    null_mut(),
                    null(),
                );
                assert!(!window.is_null());
                window
            };
            let hwnd = make(null_mut(), WS_OVERLAPPEDWINDOW);
            let child = make(hwnd, WS_CHILD);
            extend(hwnd, child);
            let pack = |p: POINT| ((p.y << 16) | (p.x & 0xffff)) as LPARAM;
            let bounds = caption_bounds(hwnd);
            let point = |i| POINT {
                x: bounds.left + (2 * i + 1) * scale(hwnd, BUTTON_WIDTH) / 2,
                y: bounds.bottom / 2,
            };
            let press = |i| {
                let mut screen = point(i);
                assert_ne!(ClientToScreen(hwnd, &mut screen), 0);
                let hit = caption_hit(hwnd, screen).unwrap();
                SendMessageW(hwnd, WM_NCLBUTTONDOWN, hit as WPARAM, pack(screen));
            };
            let take_command = || {
                let mut msg: MSG = zeroed();
                (PeekMessageW(&mut msg, hwnd, WM_SYSCOMMAND, WM_SYSCOMMAND, PM_REMOVE) != 0)
                    .then_some(msg.wParam as u32)
            };

            for (i, command) in [(0, SC_MINIMIZE), (1, SC_MAXIMIZE), (2, SC_CLOSE)] {
                press(i);
                assert_eq!(take_command(), None);
                SendMessageW(hwnd, WM_LBUTTONUP, 0, pack(point(i)));
                assert_eq!(take_command(), Some(command));
                assert_eq!(take_command(), None);
                assert_ne!(GetCapture(), hwnd);
            }

            // Some native mouse paths keep the release in screen coordinates.
            let mut screen = point(1);
            assert_ne!(ClientToScreen(hwnd, &mut screen), 0);
            SendMessageW(
                hwnd,
                WM_NCLBUTTONDBLCLK,
                HTMAXBUTTON as WPARAM,
                pack(screen),
            );
            SendMessageW(hwnd, WM_NCLBUTTONUP, HTMAXBUTTON as WPARAM, pack(screen));
            assert_eq!(take_command(), Some(SC_MAXIMIZE));
            assert_eq!(take_command(), None);

            press(2);
            SendMessageW(hwnd, WM_LBUTTONUP, 0, pack(point(1)));
            assert_eq!(take_command(), None);
            press(2);
            SendMessageW(hwnd, WM_CANCELMODE, 0, 0);
            assert_ne!(GetCapture(), hwnd);
            SendMessageW(hwnd, WM_LBUTTONUP, 0, pack(point(2)));
            assert_eq!(take_command(), None);
            press(2);
            SetCapture(child);
            SendMessageW(hwnd, WM_LBUTTONUP, 0, pack(point(2)));
            assert_eq!(take_command(), None);
            assert_eq!(GetCapture(), child);
            ReleaseCapture();
            DestroyWindow(hwnd);
        }
    }
}
