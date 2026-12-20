//! OpenSky for Windows: tray icon, command box, onboarding window, companion orb.
//! All decisions live in the library; this file wires windows and events together.
#![cfg_attr(windows, windows_subsystem = "windows")]
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState, hotkey::HotKey};
use opensky::brain::{self, BrainCfg, Supervisor};
use opensky::fg;
use opensky::keys::{self, KeyStore};
use opensky::settings::{self, Settings};
use opensky::task::{self, Ev, Now};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Child;
use std::str::FromStr;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use wry::{WebContext, WebView, WebViewBuilder};

/// The latest state as JSON, injected into every page load.
static INIT: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

enum Ux {
    Ipc(&'static str, Value),
    Line(String),
    Tick,
    Watch,
    Focus,
    Hotkey,
    Tray(TrayIconEvent),
    Menu(String),
}

#[cfg(windows)]
fn store() -> Box<dyn KeyStore> {
    Box::new(keys::CredStore)
}
#[cfg(not(windows))]
fn store() -> Box<dyn KeyStore> {
    Box::new(keys::MemStore::default()) // ponytail: Windows-only app; the Mac build is for development
}

struct Run {
    now: Now,
    start: Instant,
    child: Child,
}

struct App {
    settings: Settings,
    path: PathBuf,
    hist_path: PathBuf,
    store: Box<dyn KeyStore>,
    brain: Option<Supervisor>,
    run: Option<Run>,
    history: Vec<Value>,
    brain_ok: bool,
    /// This launch's brain port and secret (settings.port is no longer used to dial).
    brain_port: u16,
    brain_token: String,
    exe_dir: PathBuf,
    toast: String,
    hk_err: String,
    hotkey_active: String,
    hotkey_notice: String,
    theme: &'static str,
    /// The app window the user was in before OpenSky's box (what a request is bound to).
    last_app: Option<fg::AppWindow>,
    /// "window" (default, every request) or "screen" (explicit, one request, then back).
    scope: &'static str,
    /// The last finished task's card, kept on screen until the next request.
    last_done: Option<Value>,
}

fn secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl App {
    fn exe(&self, name: &str) -> PathBuf {
        self.exe_dir.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() })
    }
    fn start_brain(&mut self) {
        if let Some(mut b) = self.brain.take() {
            b.stop();
        }
        let mut env = keys::brain_env(&*self.store, self.settings.vendor());
        if let Some(f) = self.settings.script() { env.push(("OPENSKY_FAKE_SCRIPT_FILE".into(), f)); }
        env.push(("OPENSKY_BRAIN_TOKEN".into(), self.brain_token.clone()));
        self.brain = Some(Supervisor::start(BrainCfg::new(self.exe("opensky-brain"), self.brain_port, &self.settings.effective_provider(), env)));
    }
    fn save(&self) {
        self.settings.save(&self.path).ok();
    }
    /// State for ONE window: `view` is that window's own view (the box, or what the main window shows now).
    fn state(&self, view: &str) -> Value {
        let now = self.run.as_ref().map(|r| {
            let mut v = serde_json::to_value(&r.now).unwrap();
            v["start"] = json!(secs() * 1000 - r.start.elapsed().as_millis() as u64 % 1 - r.start.elapsed().as_millis() as u64);
            v["secs"] = json!(r.start.elapsed().as_secs_f64());
            v
        }).or_else(|| self.last_done.clone());
        let t = secs();
        let recent: Vec<Value> = self.history.iter().map(|h| {
            let mut h = h.clone();
            h["ago"] = json!(t.saturating_sub(h["at"].as_u64().unwrap_or(t)));
            h
        }).collect();
        let keyed: serde_json::Map<String, Value> = keys::VENDORS.iter().map(|v| (v.to_string(), json!(self.store.get(v).is_some()))).collect();
        let mut settings = self.settings.clone();
        settings.provider = settings.effective_provider();
        json!({"view": view, "brain": if self.brain_ok {"ok"} else {"down"}, "settings": settings, "keys": keyed,
               "now": now, "recent": recent, "toast": self.toast, "hotkeyError": self.hk_err,
               "hotkey": self.hotkey_active, "hotkeyNotice": self.hotkey_notice, "theme": self.theme, "scope": self.scope,
               "target": self.last_app.as_ref().map(|a| a.title.clone()).unwrap_or_default()})
    }
    fn finish_run(&mut self) {
        if let Some(mut r) = self.run.take() {
            r.child.kill().ok();
            r.child.wait().ok();
            let failed = r.now.failed;
            let mut card = serde_json::to_value(&r.now).unwrap();
            card["start"] = json!(0);
            card["secs"] = json!(r.start.elapsed().as_secs_f64());
            self.last_done = Some(card);
            self.history.insert(0, json!({"title": r.now.title, "secs": r.start.elapsed().as_secs_f64(), "ok": !failed, "at": secs()}));
            self.history.truncate(20);
            std::fs::write(&self.hist_path, serde_json::to_string(&self.history).unwrap()).ok();
        }
    }
}

/// One WebView2 window. The page comes from our own `opensky://` protocol (not `about:blank` + NavigateToString),
/// the WebView2 profile lives in %LOCALAPPDATA%\OpenSky\WebView2 (always writable), and the page says "ready"
/// once loaded; until then the host sends it nothing.
fn webview(window: &Window, query: &str, ctx: &mut WebContext, proxy: EventLoopProxy<Ux>, tag: &'static str, transparent: bool) -> WebView {
    let orb = tag == "orb";
    let url = if cfg!(windows) { format!("http://opensky.localhost/{}?{query}", if orb { "orb.html" } else { "index.html" }) } else { format!("opensky://localhost/{}?{query}", if orb { "orb.html" } else { "index.html" }) };
    WebViewBuilder::new_with_web_context(ctx)
        .with_url(url)
        .with_custom_protocol("opensky".into(), |_id, req| {
            let body = if req.uri().path().ends_with("orb.html") { opensky::ORB.to_string() } else {
                // The page starts with the real state (history, shortcut, settings) already in it, so its very first
                // view is right; it does not wait for the host's first push.
                let init = INIT.lock().unwrap().clone().replace('<', "\\u003c");
                opensky::UI.replacen("<head>", &format!("<head><script>window.__INIT__={init};</script>"), 1)
            };
            wry::http::Response::builder().header("Content-Type", "text/html; charset=utf-8").body(std::borrow::Cow::Owned(body.into_bytes())).unwrap()
        })
        .with_transparent(transparent)
        .with_ipc_handler(move |req| {
            if let Ok(v) = serde_json::from_str::<Value>(req.body()) {
                proxy.send_event(Ux::Ipc(tag, v)).ok();
            }
        })
        .build(window)
        .expect("WebView2 could not start: install the Evergreen WebView2 runtime from Microsoft")
}

type Geo = (PhysicalPosition<i32>, tao::dpi::PhysicalSize<u32>, f64);
/// Open the command box above the tray icon (or bottom-right when opened by the hotkey) and focus the ask field.
fn show_box(popover: &Window, view: &WebView, (pos, size, scale): Geo, at: Option<PhysicalPosition<f64>>) {
    let sz = popover.outer_size();
    let (w, h) = (sz.width as f64, sz.height as f64);
    let (left, right, bottom) = (pos.x as f64, pos.x as f64 + size.width as f64, pos.y as f64 + size.height as f64);
    let x = at.map_or(right - w - 12.0 * scale, |p| p.x - w / 2.0).clamp(left, right - w);
    let y = at.map_or(bottom - h - 56.0 * scale, |p| p.y - h - 8.0 * scale).max(pos.y as f64);
    popover.set_outer_position(PhysicalPosition::new(x, y));
    popover.set_visible(true);
    popover.set_focus();
    let _ = view.focus(); // the WebView2 itself, so typing goes to the page
    view.evaluate_script("osky.focus&&osky.focus()").ok();
}

fn main() {
    let el = EventLoopBuilder::<Ux>::with_user_event().build();
    let proxy = el.create_proxy();
    let dir = settings::data_dir();
    let path = dir.join("settings.json");
    let hist_path = dir.join("history.json");
    let settings = Settings::load(&path);
    let history = settings::load_history(&hist_path);
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf())).unwrap_or_default();
    let mut app = App {
        settings, path, hist_path, store: store(), brain: None, run: None, history, brain_ok: false, brain_port: brain::free_port(), brain_token: brain::random_token(), exe_dir, toast: String::new(), hk_err: String::new(),
        last_done: None, hotkey_active: String::new(), hotkey_notice: String::new(), theme: "light", last_app: None, scope: "window",
    };
    app.start_brain();

    let popover = WindowBuilder::new();
    #[cfg(windows)]
    let popover = tao::platform::windows::WindowBuilderExtWindows::with_undecorated_shadow(popover, true);
    let popover = popover.with_decorations(false).with_transparent(false).with_always_on_top(true).with_resizable(false)
        .with_visible(false).with_inner_size(LogicalSize::new(360.0, 640.0)).with_title("OpenSkyfall").build(&el).unwrap();
    let main_win = WindowBuilder::new().with_title("OpenSkyfall").with_resizable(false).with_visible(!app.settings.onboarded)
        .with_inner_size(LogicalSize::new(720.0, 640.0)).build(&el).unwrap();
    let orb_win = WindowBuilder::new().with_decorations(false).with_transparent(true).with_always_on_top(true).with_visible(false)
        .with_title("OpenSkyfall companion").build(&el).unwrap();
    orb_win.set_ignore_cursor_events(true).ok(); // click-through
    #[cfg(windows)]
    let _ = tao::platform::windows::WindowExtWindows::set_skip_taskbar(&orb_win, true);
    #[cfg(windows)]
    let _ = tao::platform::windows::WindowExtWindows::set_skip_taskbar(&popover, true);
    // The box is an opaque window with DWM's own rounded corners and shadow (Windows 11): no transparent
    // pixels, so no square corners can show through in any theme.
    #[cfg(windows)]
    round_corners(&popover);
    let mon = orb_win.primary_monitor();
    let (mon_pos, mon_size, mon_scale) = mon.map(|m| (m.position(), m.size(), m.scale_factor())).unwrap_or((PhysicalPosition::new(0, 0), tao::dpi::PhysicalSize::new(1920, 1080), 1.0));
    orb_win.set_outer_position(mon_pos);
    orb_win.set_inner_size(mon_size);

    app.theme = theme_name(main_win.theme());
    *INIT.lock().unwrap() = app.state("box").to_string();
    // The WebView2 profile folder: always writable, never next to the exe (which may be in Program Files).
    let wv_dir = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(settings::data_dir).join("OpenSky").join("WebView2");
    std::fs::create_dir_all(&wv_dir).ok();
    let mut ctx = WebContext::new(Some(wv_dir));
    let start = if app.settings.onboarded { "settings" } else { "onboarding" };
    let pop_view = webview(&popover, "v=box", &mut ctx, proxy.clone(), "box", false);
    let main_view = webview(&main_win, &format!("v=main&start={start}"), &mut ctx, proxy.clone(), "main", false);
    let orb_view = webview(&orb_win, "v=orb", &mut ctx, proxy.clone(), "orb", true);
    // A page gets state only after it said "ready"; every show sends it again.
    let mut ready = [false; 2]; // box, main

    let tray = {
        let menu = Menu::new();
        let (open, set, quit) = (MenuItem::with_id("open", "Open OpenSkyfall", true, None), MenuItem::with_id("settings", "Settings", true, None), MenuItem::with_id("quit", "Quit", true, None));
        menu.append_items(&[&open, &set, &quit]).ok();
        TrayIconBuilder::new().with_menu(Box::new(menu)).with_menu_on_left_click(false).with_tooltip("OpenSkyfall")
            .with_icon(Icon::from_rgba(opensky::icon::rgba(32), 32, 32).unwrap()).build().expect("tray icon")
    };
    let p = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |e| { p.send_event(Ux::Tray(e)).ok(); }));
    let p = proxy.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| { p.send_event(Ux::Menu(e.id.0)).ok(); })));

    // Global hotkey: the chosen one, else the first free of a short list. Says so when it is not the chosen one.
    let hk = GlobalHotKeyManager::new().ok();
    let mut hotkey: Option<HotKey> = None;
    let register = |hk: &Option<GlobalHotKeyManager>, spec: &str| -> Option<HotKey> {
        let h = HotKey::from_str(spec).ok()?;
        hk.as_ref()?.register(h).ok().map(|_| h)
    };
    let (active, notice) = settings::pick_hotkey(&app.settings.hotkey, |spec| match register(&hk, spec) { Some(h) => { hotkey = Some(h); true } None => false });
    app.hotkey_active = active.unwrap_or_default();
    app.hotkey_notice = notice.unwrap_or_default();
    let p = proxy.clone();
    GlobalHotKeyEvent::set_event_handler(Some(move |e: GlobalHotKeyEvent| { if e.state == HotKeyState::Pressed { p.send_event(Ux::Hotkey).ok(); } }));
    let p = proxy.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(700));
        if p.send_event(Ux::Tick).is_err() { break; }
    });

    let p = proxy.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(120));
        if p.send_event(Ux::Watch).is_err() { break; }
    });
    let own_pid = std::process::id();
    let mut shown_at = Instant::now();
    let mut hidden_at = Instant::now() - std::time::Duration::from_secs(10);
    let geo = (mon_pos, mon_size, mon_scale);
    let mut last_pos: Option<PhysicalPosition<f64>> = None;
    let mut view_main = start;
    // Send state to the views that are ready.
    macro_rules! push {
        ($app:expr, box) => { if ready[0] { pop_view.evaluate_script(&format!("window.osky&&osky.set({})", $app.state("box"))).ok(); } };
        ($app:expr, main) => { if ready[1] { main_view.evaluate_script(&format!("window.osky&&osky.set({})", $app.state(view_main))).ok(); } };
        ($app:expr, all) => { push!($app, box); push!($app, main); };
    }
    // Open the box: remember the app the user was in first, then show.
    macro_rules! open_box {
        ($app:expr) => {{
            if let Some(a) = fg::foreground() { $app.last_app = Some(a); }
            if $app.last_app.as_ref().is_some_and(|a| !fg::still_there(a.hwnd)) { $app.last_app = None; }
            $app.toast.clear();
            $app.history = settings::load_history(&$app.hist_path); // what is on disk, always
            *INIT.lock().unwrap() = $app.state("box").to_string();
            shown_at = Instant::now();
            { let p = proxy.clone(); std::thread::spawn(move || { for ms in [80u64, 250] { std::thread::sleep(std::time::Duration::from_millis(ms)); p.send_event(Ux::Focus).ok(); } }); }
            show_box(&popover, &pop_view, geo, last_pos);
            push!($app, box);
        }};
    }

    el.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id == main_win.id() { main_win.set_visible(false); }
            }
            // Windows tells us live when the user switches light/dark.
            Event::WindowEvent { event: WindowEvent::ThemeChanged(t), .. } => { app.theme = theme_name(t); push!(app, all); }
            Event::UserEvent(Ux::Tray(TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. })) => {
                if popover.is_visible() { popover.set_visible(false); }
                else if hidden_at.elapsed().as_millis() < 500 { /* the click that just hid it */ } else {
                    last_pos = Some(PhysicalPosition::new(rect.position.x + rect.size.width as f64 / 2.0, rect.position.y));
                    open_box!(app);
                }
            }
            Event::UserEvent(Ux::Hotkey) => { open_box!(app); }
            Event::UserEvent(Ux::Menu(id)) => match id.as_str() {
                "quit" => { app.finish_run(); if let Some(mut b) = app.brain.take() { b.stop(); } let _ = &tray; *flow = ControlFlow::Exit; }
                "open" => { open_box!(app); }
                _ => { view_main = "settings"; main_win.set_visible(true); main_win.set_focus(); push!(app, main); }
            },
            // Hide when the user moves to another program; never for focus moving inside OpenSky.
            Event::UserEvent(Ux::Watch) => {
                if popover.is_visible() && fg::should_hide(shown_at.elapsed().as_millis(), fg::foreground_pid(), own_pid) {
                    popover.set_visible(false);
                    hidden_at = Instant::now();
                }
            }
            Event::UserEvent(Ux::Focus) => { if popover.is_visible() { let _ = pop_view.focus(); pop_view.evaluate_script("osky.focus&&osky.focus()").ok(); } }
            Event::UserEvent(Ux::Tick) => {
                let ok = std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], app.brain_port).into(), std::time::Duration::from_millis(150)).is_ok();
                let mut dirty = ok != app.brain_ok;
                app.brain_ok = ok;
                // Track the app the user is working in, so a click on the tray icon (which makes the taskbar the foreground) still knows it.
                if !popover.is_visible() { if let Some(a) = fg::foreground() { dirty |= app.last_app.as_ref() != Some(&a); app.last_app = Some(a); } }
                // The runner exited: close the task (done, or failed by its exit code), record it in History and Recent.
                let exited = app.run.as_mut().and_then(|r| r.child.try_wait().ok().flatten());
                if let Some(st) = exited {
                    if let Some(r) = app.run.as_mut() { if !r.now.finished { r.now.end(!st.success()); } }
                    app.finish_run();
                    orb_win.set_visible(false); orb_view.evaluate_script("orb.hide()").ok();
                    dirty = true;
                }
                if app.run.is_some() { dirty = true; }
                if dirty { push!(app, box); }
            }
            Event::UserEvent(Ux::Line(l)) => {
                if let Some(r) = app.run.as_mut() {
                    let ev = task::parse_line(&l);
                    if let Ev::Orb { x, y } = ev {
                        let (x, y) = task::frame_to_screen(x, y, mon_size.width);
                        orb_win.set_visible(true);
                        orb_view.evaluate_script(&format!("orb.go({},{})", x as f64 / mon_scale, y as f64 / mon_scale)).ok();
                    }
                    r.now.apply(&ev);
                    push!(app, box);
                }
            }
            Event::UserEvent(Ux::Ipc(tag, m)) => {
                let s = |k: &str| m[k].as_str().unwrap_or("").to_string();
                match m["t"].as_str().unwrap_or("") {
                    "ready" => { if std::env::var_os("OPENSKY_SMOKE").is_some() { eprintln!("ready {tag}"); } match tag { "box" => ready[0] = true, "main" => ready[1] = true, _ => {} } if tag == "box" { push!(app, box); } else if tag == "main" { push!(app, main); } }
                    "resize" => {
                        // Never taller than the monitor's work area; the page scrolls inside.
                        let (top, bottom) = work_area(&popover, geo);
                        let scale = popover.scale_factor();
                        let h = opensky::layout::clamp_height(m["h"].as_f64().unwrap_or(640.0), (bottom - top) / scale);
                        popover.set_inner_size(LogicalSize::new(360.0, h));
                        if popover.is_visible() {
                            if let Ok(p) = popover.outer_position() {
                                let y = opensky::layout::keep_inside(p.y as f64, popover.outer_size().height as f64, top + opensky::layout::MARGIN * scale, bottom - opensky::layout::MARGIN * scale);
                                popover.set_outer_position(PhysicalPosition::new(p.x as f64, y));
                            }
                        }
                    }
                    "hide" => popover.set_visible(false),
                    "mode" => { app.settings.mode = s("v"); app.save(); push!(app, all); }
                    "scope" => { app.scope = if s("v") == "screen" { "screen" } else { "window" }; push!(app, box); }
                    "ask" => {
                        let text = s("text");
                        // Window scope: bind the window the user was in. Screen scope: explicit, preview only, one request.
                        let screen = app.scope == "screen";
                        let target = app.last_app.clone().filter(|a| fg::still_there(a.hwnd));
                        if app.run.is_some() { app.toast = "OpenSkyfall is already working. Stop it first.".into(); }
                        else if !app.brain_ok { app.toast = "OpenSkyfall is still starting. Try again in a moment.".into(); }
                        else if !screen && target.is_none() { app.toast = "Click the app you want help with first, then open OpenSkyfall.".into(); }
                        else {
                            app.last_done = None;
                            let mode = if screen { "dry-run" } else { app.settings.mode.as_str() };
                            let p = proxy.clone();
                            let bind = if screen { None } else { target.as_ref().map(|a| (a.hwnd, a.title.as_str())) };
                            match task::spawn_runner(&app.exe("opensky-windows"), &brain::brain_url(app.brain_port, &app.brain_token), &text, mode, bind, move |l| { p.send_event(Ux::Line(l)).ok(); }) {
                                Ok(child) => { app.toast = if screen && app.settings.mode != "dry-run" { "Whole-screen shares can only preview (Dry-run).".into() } else { String::new() }; app.scope = "window"; pop_view.evaluate_script("osky.clearInput&&osky.clearInput()").ok(); app.run = Some(Run { now: Now::new(&text), start: Instant::now(), child }); }
                                Err(e) => app.toast = format!("Could not start the runner: {e}"),
                            }
                        }
                        push!(app, box);
                    }
                    "stop" => { if let Some(r) = app.run.as_mut() { r.now.end(true); } app.finish_run(); orb_win.set_visible(false); push!(app, box); }
                    "open" => { view_main = if s("v") == "history" { "history" } else { "settings" }; popover.set_visible(false); main_win.set_visible(true); main_win.set_focus(); push!(app, main); }
                    "quit" => { app.finish_run(); if let Some(mut b) = app.brain.take() { b.stop(); } *flow = ControlFlow::Exit; }
                    "provider" => { app.settings.provider = s("v"); app.save(); app.start_brain(); push!(app, all); }
                    "saveKey" => {
                        let v = s("vendor");
                        match app.store.set(&v, &s("key")) {
                            Ok(()) => { app.settings.provider = format!("{v}:{}", settings::default_model(&v)); app.save(); app.start_brain(); }
                            Err(e) => app.hk_err = e,
                        }
                        push!(app, all);
                    }
                    "hotkey" => {
                        let spec = s("v");
                        app.hk_err = settings::hotkey_problem(&spec).map(String::from).or_else(|| HotKey::from_str(&spec).err().map(|_| "OpenSkyfall cannot read that shortcut.".into())).unwrap_or_default();
                        if app.hk_err.is_empty() {
                            let old = hotkey.take();
                            if let Some(m) = &hk { if let Some(o) = old { m.unregister(o).ok(); } }
                            match register(&hk, &spec) {
                                Some(h) => { hotkey = Some(h); app.hotkey_active = spec.clone(); app.hotkey_notice.clear(); app.settings.hotkey = spec; app.save(); }
                                None => { app.hk_err = "Another app already uses that shortcut.".into(); hotkey = old.and_then(|o| register(&hk, &o.into_string())); }
                            }
                        }
                        push!(app, all);
                    }
                    "finish" => { app.settings.onboarded = true; app.save(); main_win.set_visible(false); view_main = "settings"; push!(app, main); open_box!(app); }
                    "close" => main_win.set_visible(false),
                    "jserror" => { use std::io::Write; if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(settings::data_dir().join("ui-errors.log")) { writeln!(f, "{tag}: {m}").ok(); } }
                    other => if std::env::var_os("OPENSKY_SMOKE").is_some() { eprintln!("ipc {tag} {other}: {m}"); },
                }
            }
            _ => {}
        }
    });
}

#[cfg(windows)]
fn round_corners(w: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::*;
    // SAFETY: a plain attribute call on our own window; failing (Windows 10) just leaves square corners.
    unsafe {
        let pref = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(HWND(w.hwnd() as *mut _), DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as *const _, size_of_val(&pref) as u32);
    }
}

/// Top and bottom (physical pixels) of the work area of the monitor the box is on: the screen without the taskbar.
fn work_area(w: &Window, (pos, size, _): Geo) -> (f64, f64) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Gdi::*;
        // SAFETY: plain queries on our own window; a failed call falls through to the full monitor.
        unsafe {
            let m = MonitorFromWindow(HWND(w.hwnd() as *mut _), MONITOR_DEFAULTTONEAREST);
            let mut info = MONITORINFO { cbSize: size_of::<MONITORINFO>() as u32, ..Default::default() };
            if GetMonitorInfoW(m, &mut info).as_bool() {
                return (info.rcWork.top as f64, info.rcWork.bottom as f64);
            }
        }
    }
    let _ = w;
    (pos.y as f64, pos.y as f64 + size.height as f64 - 48.0)
}

fn theme_name(t: tao::window::Theme) -> &'static str {
    if t == tao::window::Theme::Dark { "dark" } else { "light" }
}
