//! Whether the window shows anything, and how to make it paint again.
//!
//! After the graphics driver resets, the window can stay black while the page
//! behind it is healthy: it answers, it believes its frames are on screen, and
//! it has nothing new to draw. The next click repaints it, and also lands on
//! whatever the user could not see. Only the pixels tell this apart from a
//! window that works, so that is what is read here.

use tauri::WebviewWindow;

/// Height of the strip read first. It covers the title bar, which the page
/// draws itself, and costs a fraction of reading a whole maximized window.
#[cfg_attr(not(windows), allow(dead_code))]
const STRIP: i32 = 48;
/// A window with nothing on it has its background and at most a border. Any
/// text brings dozens of shades with it.
#[cfg_attr(not(windows), allow(dead_code))]
const BLANK_COLORS: usize = 4;

/// Whether these pixels are nothing but a background.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_empty_picture(pixels: impl Iterator<Item = u32>) -> bool {
    let mut colors = Vec::with_capacity(BLANK_COLORS);
    for pixel in pixels {
        let color = pixel & 0x00FF_FFFF;
        if colors.contains(&color) {
            continue;
        }
        if colors.len() == BLANK_COLORS {
            return false;
        }
        colors.push(color);
    }
    true
}

/// Whether the window is blank on screen, or nothing when it is not on screen
/// or cannot be read. Asks the UI thread for the window handle, so it must not
/// run on a thread that has to outlive a stall.
#[cfg(windows)]
pub fn is_blank(window: &WebviewWindow) -> Option<bool> {
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic, IsWindowVisible};

    let handle = window.hwnd().ok()?;
    let hwnd = handle.0;
    unsafe {
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return None;
        }
        // On another virtual desktop.
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(handle, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4).is_ok() && cloaked != 0 {
            return None;
        }
        // Behind the lock screen.
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return None;
        }
        CloseDesktop(desktop);

        let mut rect: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
        let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
        if width <= 0 || height <= 0 {
            return None;
        }
        // Fullscreen views may leave the top empty, so a blank strip alone
        // proves nothing.
        Some(picture_is_empty(hwnd, width, height.min(STRIP))? && picture_is_empty(hwnd, width, height)?)
    }
}

/// Read the top `height` rows of the window as the desktop composes it, even
/// where other windows cover it.
#[cfg(windows)]
unsafe fn picture_is_empty(hwnd: windows_sys::Win32::Foundation::HWND, width: i32, height: i32) -> Option<bool> {
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    /// Includes what the GPU draws. Missing from the bindings.
    const PW_RENDERFULLCONTENT: u32 = 2;

    let context = CreateCompatibleDC(std::ptr::null_mut());
    if context.is_null() {
        return None;
    }
    let mut info: BITMAPINFO = std::mem::zeroed();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        ..std::mem::zeroed()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = CreateDIBSection(context, &info, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
    let mut empty = None;
    if !bitmap.is_null() {
        let previous = SelectObject(context, bitmap);
        if PrintWindow(hwnd, context, PW_RENDERFULLCONTENT) != 0 {
            GdiFlush();
            let pixels = std::slice::from_raw_parts(bits.cast::<u32>(), (width * height) as usize);
            // Coprime with common widths, so the samples do not line up.
            empty = Some(is_empty_picture(pixels.iter().step_by(7).copied()));
        }
        SelectObject(context, previous);
        DeleteObject(bitmap);
    }
    DeleteDC(context);
    empty
}

#[cfg(not(windows))]
pub fn is_blank(_window: &WebviewWindow) -> Option<bool> {
    None
}

/// Changes every pixel of the page by an amount nobody can see, for a moment.
/// This is the part of a click that brings the picture back.
const TOUCH: &str = "(function(){try{var d=document.createElement('div');d.style.cssText='position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:rgba(127,127,127,.01)';document.documentElement.appendChild(d);setTimeout(function(){d.remove()},120)}catch(e){}})()";

/// Make the browser present the whole page again, without input and without
/// touching what the page is doing.
pub fn redraw(window: &WebviewWindow) {
    #[cfg(windows)]
    let _ = window.with_webview(|webview| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GA_ROOT};

        // Hiding drops the surface the page was drawn on and showing asks for
        // a new one. Both run in the same task, so it never stays hidden.
        let controller = webview.controller();
        let _ = controller.SetIsVisible(false);
        let _ = controller.SetIsVisible(true);
        let _ = controller.NotifyParentWindowPositionChanged();
        // Hiding may take the keyboard away from someone who is typing.
        let mut parent = Default::default();
        if controller.ParentWindow(&mut parent).is_ok()
            && GetAncestor(parent.0, GA_ROOT) == GetForegroundWindow()
        {
            let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }
    });
    let _ = window.eval(TOUCH);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_background_with_a_border_is_empty_and_text_is_not() {
        let background = std::iter::repeat_n(0xFF0F_120Fu32, 5_000);
        assert!(is_empty_picture(background.clone()));
        // The same color with another alpha is still the same color.
        assert!(is_empty_picture(background.clone().chain([0x000F_120F, 0xFF33_3333])));
        assert!(!is_empty_picture(background.chain((0..20).map(|shade| 0xFF00_0000 + shade * 0x0A_0A0A))));
    }
}
