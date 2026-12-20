//! Settings kept in `%APPDATA%\OpenSky\settings.json`, and the hotkey rules.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    /// Brain provider spec, e.g. `free:auto` or `openai:gpt-6-luna`.
    pub provider: String,
    pub mode: String,
    pub hotkey: String,
    pub onboarded: bool,
    pub port: u16,
    /// Test only: a scripted plan (the brain's `fake:scripted` model reads it). Also set by env OPENSKY_FAKE_SCRIPT_FILE.
    pub fake_script: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { provider: "free:auto".into(), mode: "background".into(), hotkey: "Ctrl+Alt+Space".into(), onboarded: false, port: 8775, fake_script: None }
    }
}

impl Settings {
    pub fn vendor(&self) -> &str {
        self.provider.split(':').next().unwrap_or("free")
    }
    /// The scripted-plan file when a test asked for one (env wins over settings.json).
    pub fn script(&self) -> Option<String> {
        std::env::var("OPENSKY_FAKE_SCRIPT_FILE").ok().filter(|s| !s.is_empty()).or_else(|| self.fake_script.clone())
    }
    /// What the brain is told to use: the scripted model whenever a script is set.
    pub fn effective_provider(&self) -> String {
        if self.script().is_some() || self.vendor() == "fake" { "fake:scripted".into() } else { self.provider.clone() }
    }
    /// A missing or broken file gives the defaults: the app must still start.
    pub fn load(path: &Path) -> Settings {
        read_json(path).unwrap_or_default()
    }
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(path, serde_json::to_string_pretty(self).unwrap())
    }
}

/// A JSON file as Windows tools leave it: a leading byte-order mark (PowerShell's UTF8 output) is ignored.
pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let s = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(s.trim_start_matches('\u{feff}')).ok()
}

/// Finished tasks, newest first. A missing or broken file is an empty list, a broken entry is skipped.
pub fn load_history(path: &Path) -> Vec<serde_json::Value> {
    let all: Vec<serde_json::Value> = read_json(path).unwrap_or_default();
    all.into_iter().filter(|h| h["title"].is_string()).take(20).collect()
}

pub fn data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_default();
    base.join("OpenSky")
}

/// The default model for a vendor, same picks as the brain's `defaultSpec`.
pub fn default_model(vendor: &str) -> &'static str {
    match vendor {
        "openai" => "gpt-6-luna",
        "anthropic" => "claude-haiku-5-5",
        "gemini" => "gemini-3.1-flash-lite",
        "openrouter" => "google/gemini-3.1-flash-lite",
        "deepseek" => "deepseek-flash",
        "ollama" => "llama3.2",
        _ => "auto",
    }
}

/// Hotkeys to try, in order, when the chosen one is taken by another app.
/// (Alt+Space is the window menu, so it is never offered.)
pub const FALLBACKS: [&str; 3] = ["Ctrl+Alt+Space", "Ctrl+Shift+Space", "Ctrl+Alt+O"];

/// Register `preferred`, else the first free fallback. `try_register` says whether a hotkey got registered.
/// Returns the active hotkey and, when it is not the preferred one, the sentence the box shows.
pub fn pick_hotkey(preferred: &str, mut try_register: impl FnMut(&str) -> bool) -> (Option<String>, Option<String>) {
    if try_register(preferred) {
        return (Some(preferred.into()), None);
    }
    for f in FALLBACKS.iter().filter(|f| !f.eq_ignore_ascii_case(preferred)) {
        if try_register(f) {
            return (Some(f.to_string()), Some(format!("Shortcut {preferred} is taken by another app. Using {f} instead. Pick another in Settings.")));
        }
    }
    (None, Some(format!("Shortcut {preferred} is taken by another app and no backup shortcut is free. Open OpenSkyfall from the tray icon, or pick another in Settings.")))
}

/// Why a hotkey must not be used, or None. Windows keeps Win+anything, Ctrl+Shift and
/// Alt+Shift for the keyboard-layout switch, Ctrl+Space for the Chinese/Japanese IME,
/// and Alt+Space is the window menu.
pub fn hotkey_problem(spec: &str) -> Option<&'static str> {
    let parts: Vec<String> = spec.split('+').map(|p| p.trim().to_lowercase()).collect();
    let has = |m: &[&str]| parts.iter().any(|p| m.contains(&p.as_str()));
    let (ctrl, alt, shift, win) = (has(&["ctrl", "control"]), has(&["alt"]), has(&["shift"]), has(&["win", "super", "meta"]));
    let _ = shift;
    let key = parts.last().cloned().unwrap_or_default();
    if parts.len() < 2 || matches!(key.as_str(), "ctrl" | "control" | "alt" | "shift" | "win" | "super" | "meta") {
        return Some("Use a modifier plus a key, like Ctrl+Alt+Space.");
    }
    if win {
        return Some("Windows keeps the Win key for itself.");
    }
    if key == "space" && ctrl && !alt && !shift {
        return Some("Ctrl+Space turns the input method (IME) on and off. Add Alt.");
    }
    if key == "space" && alt && !ctrl && !shift {
        return Some("Alt+Space opens the window menu.");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn default_hotkey_is_fine_and_clashes_are_refused() {
        assert_eq!(hotkey_problem("Ctrl+Alt+Space"), None);
        assert_eq!(hotkey_problem("Ctrl+Alt+K"), None);
        assert_eq!(hotkey_problem("Ctrl+Shift+Space"), None);
        assert!(hotkey_problem("Ctrl+Space").unwrap().contains("IME"));
        assert!(hotkey_problem("Win+Space").is_some());
        assert!(hotkey_problem("Alt+Shift").is_some());
        assert!(hotkey_problem("Alt+Space").is_some());
        assert!(hotkey_problem("Space").is_some());
        assert_eq!(hotkey_problem("Ctrl+Shift+K"), None);
    }
    #[test]
    fn a_script_switches_the_brain_to_the_scripted_model() {
        let mut s = Settings::default();
        assert_eq!(s.effective_provider(), "free:auto");
        s.fake_script = Some("C:\\t\\plan.script".into());
        assert_eq!(s.effective_provider(), "fake:scripted");
        let s = Settings { provider: "fake:scripted".into(), ..Default::default() };
        assert_eq!(s.effective_provider(), "fake:scripted");
    }
    #[test]
    fn history_and_settings_survive_a_byte_order_mark_and_bad_entries() {
        let d = std::env::temp_dir().join(format!("osky-hist-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let h = d.join("history.json");
        std::fs::write(&h, "\u{feff}[{\"title\":\"Type hello\",\"secs\":3.2,\"ok\":true,\"at\":1},{\"nope\":1}]").unwrap();
        let l = load_history(&h);
        assert_eq!(l.len(), 1);
        assert_eq!(l[0]["title"], "Type hello");
        assert!(load_history(&d.join("missing.json")).is_empty());
        let s = d.join("settings.json");
        std::fs::write(&s, "\u{feff}{\"provider\":\"openai:gpt-6-luna\",\"onboarded\":true}").unwrap();
        assert_eq!(Settings::load(&s).provider, "openai:gpt-6-luna");
        std::fs::remove_dir_all(d).ok();
    }
    #[test]
    fn a_taken_hotkey_falls_back_and_says_so() {
        let (a, n) = pick_hotkey("Ctrl+Alt+Space", |h| h != "Ctrl+Alt+Space");
        assert_eq!(a.as_deref(), Some("Ctrl+Shift+Space"));
        assert!(n.unwrap().contains("Ctrl+Alt+Space is taken by another app"));
        assert_eq!(pick_hotkey("Ctrl+Alt+Space", |_| true), (Some("Ctrl+Alt+Space".into()), None));
        let (a, n) = pick_hotkey("Ctrl+Alt+K", |h| h == "Ctrl+Alt+O");
        assert_eq!(a.as_deref(), Some("Ctrl+Alt+O"));
        assert!(n.is_some());
        let (a, n) = pick_hotkey("Ctrl+Alt+Space", |_| false);
        assert!(a.is_none() && n.unwrap().contains("tray"));
    }
    #[test]
    fn the_global_hotkey_library_reads_our_default() {
        use std::str::FromStr;
        assert!(global_hotkey::hotkey::HotKey::from_str(&Settings::default().hotkey).is_ok());
        assert!(global_hotkey::hotkey::HotKey::from_str("Ctrl+Alt+K").is_ok());
    }
    #[test]
    fn settings_round_trip_and_bad_file_gives_defaults() {
        let d = std::env::temp_dir().join(format!("osky-set-{}", std::process::id()));
        let p = d.join("settings.json");
        assert_eq!(Settings::load(&p), Settings::default());
        let s = Settings { provider: "openai:gpt-6-luna".into(), onboarded: true, ..Default::default() };
        s.save(&p).unwrap();
        assert_eq!(Settings::load(&p), s);
        std::fs::write(&p, "{not json").unwrap();
        assert_eq!(Settings::load(&p), Settings::default());
        assert_eq!(Settings::default().provider, "free:auto");
        std::fs::remove_dir_all(d).ok();
    }
}
