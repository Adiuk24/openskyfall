//! The app the user was in just before OpenSky's box: the window a request is bound to.

/// Windows that are the desktop or taskbar, never "the app the user is in".
pub fn is_shell_class(class: &str) -> bool {
    matches!(
        class,
        "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Progman"
            | "WorkerW"
            | "NotifyIconOverflowWindow"
            | "TopLevelWindowForOverflowXamlIsland"
            | "XamlExplorerHostIslandWindow"
            | "Windows.UI.Core.CoreWindow"
    )
}

/// OpenSkyfall's own windows are never what a request binds to.
pub fn is_own_app(exe_file: &str) -> bool {
    let f = exe_file.rsplit(['\\', '/']).next().unwrap_or(exe_file).to_ascii_lowercase();
    f.starts_with("opensky")
}

/// Time after opening during which the box never hides itself (focus is still settling into the WebView).
pub const GRACE_MS: u128 = 300;

/// The box hides when the user moves to another program, not when focus moves inside OpenSky
/// (the WebView2 child takes focus from the top-level window, which reports Focused(false)).
pub fn should_hide(shown_for_ms: u128, foreground_pid: Option<u32>, own_pid: u32) -> bool {
    shown_for_ms > GRACE_MS && foreground_pid.is_some_and(|p| p != 0 && p != own_pid)
}

#[derive(Clone, Debug, PartialEq)]
pub struct AppWindow {
    pub hwnd: i64,
    pub title: String,
}

/// The foreground window if it is a real app window that is not ours.
#[cfg(windows)]
pub fn foreground() -> Option<AppWindow> {
    use windows::Win32::UI::WindowsAndMessaging::*;
    // SAFETY: plain queries on the foreground window handle, buffers sized below.
    unsafe {
        let h = GetForegroundWindow();
        if h.0.is_null() || !IsWindowVisible(h).as_bool() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        if pid == std::process::id() {
            return None;
        }
        let mut class = [0u16; 128];
        let n = GetClassNameW(h, &mut class) as usize;
        if is_shell_class(&String::from_utf16_lossy(&class[..n])) {
            return None;
        }
        if image_name(pid).is_some_and(|f| is_own_app(&f)) {
            return None;
        }
        let mut t = [0u16; 256];
        let n = GetWindowTextW(h, &mut t) as usize;
        let title = String::from_utf16_lossy(&t[..n]);
        Some(AppWindow { hwnd: h.0 as i64, title: if title.trim().is_empty() { "this window".into() } else { title } })
    }
}

/// Process id of the window that has the keyboard focus now.
#[cfg(windows)]
pub fn foreground_pid() -> Option<u32> {
    use windows::Win32::UI::WindowsAndMessaging::*;
    // SAFETY: plain queries.
    unsafe {
        let h = GetForegroundWindow();
        let mut pid = 0u32;
        (!h.0.is_null()).then(|| GetWindowThreadProcessId(h, Some(&mut pid))).map(|_| pid)
    }
}
#[cfg(not(windows))]
pub fn foreground_pid() -> Option<u32> {
    None
}

/// The executable file name of a process.
#[cfg(windows)]
fn image_name(pid: u32) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::*;
    // SAFETY: a limited-rights handle opened and closed here; the buffer is sized and its length returned by the call.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 520];
        let mut n = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut n).is_ok();
        let _ = CloseHandle(h);
        ok.then(|| String::from_utf16_lossy(&buf[..n as usize]))
    }
}

/// Still on screen? (The user may have closed it since.)
#[cfg(windows)]
pub fn still_there(hwnd: i64) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::*;
    // SAFETY: plain queries.
    unsafe {
        let h = windows::Win32::Foundation::HWND(hwnd as *mut _);
        IsWindow(Some(h)).as_bool() && IsWindowVisible(h).as_bool() && !IsIconic(h).as_bool()
    }
}

#[cfg(not(windows))]
pub fn foreground() -> Option<AppWindow> {
    None // ponytail: the app is Windows-only; the Mac build is for development
}
#[cfg(not(windows))]
pub fn still_there(_: i64) -> bool {
    false
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_box_survives_its_own_focus_changes_and_the_grace_period() {
        let me = 100;
        assert!(!super::should_hide(10, Some(200), me), "inside the grace period");
        assert!(!super::should_hide(5000, Some(me), me), "focus moved to our own WebView");
        assert!(!super::should_hide(5000, None, me));
        assert!(!super::should_hide(5000, Some(0), me));
        assert!(super::should_hide(5000, Some(200), me), "the user went to another program");
    }

    #[test]
    fn openskyfall_windows_are_never_bound() {
        assert!(super::is_own_app("opensky.exe"));
        assert!(super::is_own_app("D:\\x\\OpenSky-windows.exe"));
        assert!(!super::is_own_app("notepad.exe"));
        assert!(!super::is_own_app("msedge.exe"));
    }

    #[test]
    fn the_taskbar_and_desktop_are_not_apps() {
        assert!(super::is_shell_class("Shell_TrayWnd"));
        assert!(super::is_shell_class("Progman"));
        assert!(!super::is_shell_class("Notepad"));
        assert!(!super::is_shell_class("ApplicationFrameWindow"));
    }
}
