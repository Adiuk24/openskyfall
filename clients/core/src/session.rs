//! One client session with the brain: send frames and element tables, run the
//! brain's commands through the mode gate, answer confirmations and queries.
//!
//! Defaults are the safe ones: dry-run mode (plan, post nothing), full-screen
//! capture unless the user picks Private mode, confirmations denied by a
//! client without UI, Esc twice stops everything.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use crate::backend::{AxAction, Backends};
use crate::lines::{self, Line};
use crate::media::{self, MediaKind};
use crate::plan::{self, Mapping};
use crate::privacy::{self, CaptureScope, FrameGuard, TargetBinding};
use crate::protocol::*;
use crate::safety::{self, ConfirmPolicy, Decision, InputArbiter, UserEvent};
use crate::transport::{Incoming, Transport};

/// What a command line looks like in a log: text typed or inserted is cut to its length and first 12
/// characters, so a log never holds a password or a document.
pub fn redact_line(line: &str) -> String {
    let cut = |text: &str| format!("<{} chars: {:?}>", text.chars().count(), text.chars().take(12).collect::<String>());
    match lines::parse(line) {
        Ok(Line::Type { text }) => format!("type {}", cut(&text)),
        Ok(Line::TypeElement { n, text }) => format!("type #{n} {}", cut(&text)),
        _ => line.to_string(),
    }
}

/// A command line in plain words for the card ("Clicked", "Typed “hi”"); dry-run says "Would click".
/// Anything it does not know stays as the raw text. Scroll: positive dy is down (as the Linux backend reads it).
/// An element's name for the card: Edge puts its tooltip in the name ("Bing AI Mode - Memory usage - 46.8 MB"), so keep
/// the part before " - ", at most 40 characters.
pub fn short_label(l: &str) -> String {
    let mut end = l.len();
    for sep in [" - ", " \u{2013} ", " \u{2014} ", " | ", " \u{b7} ", ": ", "\n"] {
        if let Some(i) = l.find(sep) {
            end = end.min(i);
        }
    }
    let first = l[..end].trim();
    if first.chars().count() <= 40 {
        return first.to_string();
    }
    // Longer: cut at the last word boundary that fits (a hard cut when the first word alone is too long).
    let cut: String = first.chars().take(41).collect();
    let fit = match cut.rfind(' ') {
        Some(i) if i > 0 => &cut[..i],
        _ => &cut[..cut.char_indices().nth(40).map_or(cut.len(), |(i, _)| i)],
    };
    format!("{}\u{2026}", fit.trim_end_matches([',', ' ']))
}

/// The text of a `say "..."` or `done "..."` command: the model's own words for the card's final message.
/// The dry-run placeholder `done "planned"` is not one.
pub fn final_text(line: &str) -> Option<String> {
    let rest = line.strip_prefix("say ").or_else(|| line.strip_prefix("done "))?;
    let t = rest.trim().trim_matches('"').trim();
    (!t.is_empty() && t != "planned").then(|| t.to_string())
}

pub fn plain_step(line: &str, dry: bool, label: Option<&str>) -> Option<String> {
    let (past, would) = match lines::parse(line) {
        Ok(Line::Click { .. } | Line::Double { .. }) => ("Clicked".to_string(), "click".to_string()),
        Ok(Line::Drag { .. }) => ("Dragged".to_string(), "drag".to_string()),
        // Plumbing, not a step: the card already says Done, and a wait is not worth a line.
        Ok(Line::Wait { .. } | Line::Move { .. }) => return None,
        Ok(Line::NoInput { verb }) if matches!(verb.as_str(), "done" | "say" | "inspect") => return None,
        Ok(Line::PressElement { .. }) => {
            let what = label.map(short_label).filter(|l| !l.is_empty()).unwrap_or_else(|| "a button".into());
            (format!("Pressed {what}"), format!("press {what}"))
        }
        Ok(Line::FocusElement { .. }) => ("Selected a field".to_string(), "select a field".to_string()),
        Ok(Line::Scroll { dx, dy, .. }) => {
            let d = if dy != 0 { if dy > 0 { "down" } else { "up" } } else if dx > 0 { "right" } else { "left" };
            (format!("Scrolled {d}"), format!("scroll {d}"))
        }
        Ok(Line::Type { text } | Line::TypeElement { text, .. }) => {
            let t: String = text.chars().take(40).collect();
            (format!("Typed \u{201c}{t}\u{201d}"), format!("type \u{201c}{t}\u{201d}"))
        }
        Ok(Line::Press { keys }) => {
            let k = keys.join("+");
            let k = match k.as_str() { "enter" | "return" => "Enter".to_string(), _ => k };
            (format!("Pressed {k}"), format!("press {k}"))
        }
        Ok(Line::Open { target }) => (format!("Opened {target}"), format!("open {target}")),
        _ => return Some(if dry { format!("Would {}", redact_line(line)) } else { redact_line(line) }),
    };
    Some(if dry { format!("Would {would}") } else { past })
}

/// `cmd_id`, redacted line, ok, error code, how it was delivered.
pub fn log_line(c: &WireCommand, outcome: &Result<Value, String>) -> String {
    match outcome {
        Ok(v) => format!("{} | {} | ok=true | via={}", c.cmd_id, redact_line(&c.line), v["via"].as_str().unwrap_or("-")),
        Err(e) => format!("{} | {} | ok=false | code={}", c.cmd_id, redact_line(&c.line), e.split(':').next().unwrap_or(e)),
    }
}

#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// `client` in session.create, e.g. "freefall-windows/0.1".
    pub client_name: String,
    pub mode: Mode,
    pub scope: CaptureScope,
    pub drive_consent: bool,
    pub confirm: ConfirmPolicy,
    /// `platform` in session.create (macos, windows, linux): the brain plans
    /// ctrl shortcuts on Windows and Linux. From the client name by default.
    pub platform: Option<String>,
}

impl ClientConfig {
    pub fn new(client_name: &str) -> Self {
        ClientConfig {
            client_name: client_name.to_string(),
            mode: Mode::DryRun,
            scope: CaptureScope::FullScreen { display: 1 },
            drive_consent: false,
            confirm: ConfirmPolicy::Deny,
            platform: platform_of(client_name).map(str::to_string),
        }
    }
}

/// Drains the user's input since the last call (the OS monitor).
pub type UserMonitor = Box<dyn FnMut() -> Vec<UserEvent>>;

const KEEP_FRAMES: usize = 16;
const KEEP_TABLES: usize = 8;

pub struct Client<T: Transport> {
    select_all: bool,
    /// A field we focused on a previous step (a pressed address bar): `type` aimed at the page goes there.
    last_focus: Option<AxElement>,
    pub cfg: ClientConfig,
    t: T,
    b: Backends,
    started: Instant,
    ids: u64,
    pub session: Option<String>,
    seq: u32,
    frames: VecDeque<(u32, Mapping)>,
    guard: FrameGuard,
    tables: VecDeque<(String, Vec<AxElement>)>,
    last_table: Option<(Vec<AxElement>, [u32; 2])>,
    table_serial: u32,
    arbiter: InputArbiter,
    /// Commands not finished yet, the running one first.
    queue: VecDeque<WireCommand>,
    /// When the `wait` at the front of the queue is over.
    wake: Option<Instant>,
    /// Results not sent yet.
    finished: Vec<CommandResult>,
    stopped: bool,
    /// The OS user-input monitor (low-level hooks on Windows), polled between
    /// brain messages and before every command, so takeover and Esc twice
    /// fire while a batch runs.
    monitor: Option<UserMonitor>,
    /// Local-only notes (never sent to the brain or a model).
    pub log: Vec<String>,
    /// Called with one line per command result (see [`log_line`]); the Windows runner writes runner.log.
    pub command_log: Option<Box<dyn FnMut(String)>>,
    pub said: Vec<String>,
    pub labels: Vec<String>,
    pub results: Vec<CommandResult>,
    /// One line per command that ran ("Would ..." in dry-run), drained by the runner for the card.
    pub planned: Vec<String>,
    /// The model's own closing words (`say "..."`, `done "..."`), drained by the runner as `final:` lines.
    pub finals: Vec<String>,
}

impl<T: Transport> Client<T> {
    pub fn new(cfg: ClientConfig, t: T, b: Backends) -> Self {
        let guard = FrameGuard::new(&cfg.scope);
        Client {
            cfg,
            t,
            b,
            started: Instant::now(),
            ids: 0,
            session: None,
            seq: 0,
            frames: VecDeque::new(),
            guard,
            tables: VecDeque::new(),
            last_table: None,
            table_serial: 0,
            arbiter: InputArbiter::new(),
            queue: VecDeque::new(),
            wake: None,
            finished: Vec::new(),
            stopped: false,
            monitor: None,
            log: Vec::new(),
            command_log: None,
            select_all: false,
            last_focus: None,
            said: Vec::new(),
            labels: Vec::new(),
            results: Vec::new(),
            planned: Vec::new(),
            finals: Vec::new(),
        }
    }

    pub fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    pub fn stopped(&self) -> bool {
        self.stopped
    }

    fn send(&mut self, kind: &str, data: &impl Serialize) -> Result<(), String> {
        self.ids += 1;
        let text = encode(kind, self.session.as_deref(), self.now(), self.ids, data);
        self.t.send_text(text)
    }

    fn binding(&self) -> Option<TargetBinding> {
        self.cfg.scope.binding()
    }

    /// Send `session.create` and wait for `session.created`.
    pub fn start(&mut self, timeout: Duration) -> Result<SessionCreated, String> {
        let mut modes = vec![Mode::DryRun];
        if self.cfg.mode != Mode::DryRun {
            modes.push(self.cfg.mode);
        }
        let target_app = match &self.cfg.scope {
            CaptureScope::Private { name, .. } => Some(name.clone()),
            CaptureScope::FullScreen { .. } => None,
        };
        let mut capabilities = vec![CAPABILITIES[0].to_string()];
        if target_app.is_some() {
            capabilities.push(CAPABILITIES[1].to_string()); // element tables need a bound target
        }
        // The brain uses the first display until the frame metadata arrives.
        let mut displays = self.b.capture.displays();
        if self.cfg.platform.as_deref() == Some("windows")
            && let CaptureScope::Private { display, .. } = self.cfg.scope
            && let Some(index) = displays.iter().position(|d| d.id == display)
        {
            displays[..=index].rotate_right(1);
        }
        let create = SessionCreate {
            client: self.cfg.client_name.clone(),
            displays,
            modes,
            mode: self.cfg.mode,
            input_backend: if self.cfg.mode.posts_nothing() {
                "dry-run".into()
            } else {
                self.b.input.name().into()
            },
            target_app,
            capabilities,
            drive_consent: (self.cfg.mode == Mode::Drive).then_some(self.cfg.drive_consent),
            platform: self.cfg.platform.clone(),
        };
        self.send(ev::SESSION_CREATE, &create)?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(BrainEvent::SessionCreated(c)) = self.pump(deadline - Instant::now())? {
                return Ok(c);
            }
        }
        Err("no session.created from the brain".into())
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send(ev::INPUT_TEXT_APPEND, &json!({ "text": text }))
    }

    /// Capture and send one frame if the scope allows it, then the target's
    /// element table (Private mode). Returns whether a frame was sent.
    pub fn capture_once(&mut self) -> Result<bool, String> {
        if self.stopped || self.guard.tripped().is_some() {
            return Ok(false);
        }
        // Live layout first (#748): bounds, windows and input must agree
        // with the OS right now, not with startup coordinates.
        self.b.capture.refresh();
        let display = self.cfg.scope.display();
        let bounds = self.b.capture.display_bounds(display).ok_or("unknown display")?;
        let windows = self.b.capture.windows();
        let plan = match privacy::plan_capture(&self.cfg.scope, bounds, &windows) {
            Ok(p) => p,
            Err(why) => {
                self.log.push(format!("no frame: {why:?}"));
                return Ok(false);
            }
        };
        // Commands run in this same loop, so every input acknowledged so far
        // was posted before this instant and none during the grab.
        let captured = self.now();
        let frame = self.b.capture.grab(display, &plan)?;
        if !self.guard.allow(frame.owner, self.b.probe.as_ref()) {
            self.log
                .push(format!("capture stopped: {}", self.guard.tripped().unwrap_or("guard")));
            return Ok(false);
        }
        self.seq += 1;
        let seq = self.seq;
        let size = [frame.width, frame.height];
        self.t
            .send_binary(media::encode(MediaKind::ScreenFrame, self.now(), seq, &frame.jpeg))?;
        let private = plan.keep.is_some();
        let meta = FrameMeta {
            seq,
            width: frame.width,
            height: frame.height,
            display,
            scale: frame.width as f64 / plan.region[2],
            changed_rect: None,
            region: private.then_some(plan.region),
            windows: plan.windows,
            captured: Some(captured),
        };
        self.send(ev::FRAME_META, &meta)?;
        self.frames.push_back((
            seq,
            Mapping {
                region: plan.region,
                frame: size,
            },
        ));
        while self.frames.len() > KEEP_FRAMES {
            self.frames.pop_front();
        }
        if let Some(target) = self.binding() {
            self.send_table(target, seq, plan.region, size)?;
        }
        Ok(true)
    }

    fn send_table(&mut self, target: TargetBinding, seq: u32, region: [f64; 4], size: [u32; 2]) -> Result<(), String> {
        let tree = self.b.ax.tree(target, region, size)?;
        let (elements, truncated) = privacy::element_table(&tree, target, size);
        if self.last_table.as_ref() == Some(&(elements.clone(), size))
            && let Some((table, _)) = self.tables.back()
        {
            let table = table.clone();
            return self.send(
                ev::AX_ELEMENTS,
                &AxElements {
                    table,
                    frame_seq: seq,
                    frame: size,
                    elements: None,
                    truncated: None,
                    unchanged: Some(true),
                },
            );
        }
        self.table_serial += 1;
        let table = format!("t{}", self.table_serial);
        self.tables.push_back((table.clone(), elements.clone()));
        while self.tables.len() > KEEP_TABLES {
            self.tables.pop_front();
        }
        self.last_table = Some((elements.clone(), size));
        if let Some(sink) = self.command_log.as_mut() {
            // Titles and the length of a value only, never the text itself.
            let rows: Vec<String> = elements.iter().take(40).map(|e| {
                let title: String = e.title.as_deref().or(e.label.as_deref()).unwrap_or("").chars().take(24).collect();
                let value = e.value.as_ref().map(|v| format!(" value=<{} chars>", v.chars().count())).unwrap_or_default();
                format!("#{} {} {:?}{}", e.n.unwrap_or(0), e.role, title, value)
            }).collect();
            sink(format!("{table}: {}", rows.join("; ")));
        }
        self.send(
            ev::AX_ELEMENTS,
            &AxElements {
                table,
                frame_seq: seq,
                frame: size,
                elements: Some(elements),
                truncated: truncated.then_some(true),
                unchanged: None,
            },
        )
    }

    /// Receive and handle at most one message, and carry on after a `wait`
    /// that is over. Returns early when a `wait` ends before `timeout`.
    pub fn pump(&mut self, timeout: Duration) -> Result<Option<BrainEvent>, String> {
        let left = |t: Instant| t.saturating_duration_since(Instant::now());
        let timeout = self.wake.map_or(timeout, |t| timeout.min(left(t)));
        let text = match self.t.recv(timeout)? {
            // Only when nothing has arrived: a stop already sent comes first.
            None => return self.run_queue().map(|_| None),
            Some(Incoming::Binary(_)) => return Ok(None), // agent voice: not in this skeleton
            Some(Incoming::Closed) => return Err("brain closed the session".into()),
            Some(Incoming::Text(t)) => t,
        };
        let event = BrainEvent::parse(&text)?;
        self.handle(&event)?;
        Ok(Some(event))
    }

    fn handle(&mut self, event: &BrainEvent) -> Result<(), String> {
        match event {
            BrainEvent::SessionCreated(c) => self.session = Some(c.session.clone()),
            BrainEvent::Label(l) => {
                if matches!(l.label.as_str(), "Paused" | "Listening") {
                    // The task ended. As on macOS, what is left never runs and
                    // nothing stays held; the brain forgets its holds here too.
                    self.queue.clear();
                    self.wake = None;
                    self.release_input();
                }
                self.labels.push(l.label.clone());
            }
            BrainEvent::Say(s) => {
                self.said.push(s.text.clone());
                if let Some(sink) = self.command_log.as_mut() {
                    sink(format!("say: {}", s.text.chars().take(240).collect::<String>())); // the brain's own words, never the user's text
                }
            }
            BrainEvent::Error(e) => self.log.push(format!("brain error {}: {}", e.code, e.message)),
            BrainEvent::Commands(c) => {
                self.queue.extend(c.cmds.iter().cloned());
                self.run_queue()?;
            }
            BrainEvent::ConfirmRequest(r) => {
                let approved = self.cfg.confirm == ConfirmPolicy::Approve && !self.stopped;
                self.log.push(format!("confirm {:?}: {}", approved, r.summary));
                self.send(
                    ev::CONFIRM_REPLY,
                    &ConfirmReply {
                        confirm_id: r.confirm_id.clone(),
                        approved,
                    },
                )?;
            }
            BrainEvent::AxQuery(q) => {
                // Only the bound target's elements; without one, nothing (no other app is read).
                let (elements, frame) = match (self.binding(), self.frames.back().map(|(_, m)| *m)) {
                    (Some(target), Some(m)) => {
                        let tree = self.b.ax.tree(target, m.region, m.frame)?;
                        (privacy::element_table(&tree, target, m.frame).0, Some(m.frame))
                    }
                    _ => (Vec::new(), None),
                };
                let app = match &self.cfg.scope {
                    CaptureScope::Private { name, .. } => Some(name.clone()),
                    CaptureScope::FullScreen { .. } => None,
                };
                self.send(
                    ev::AX_RESULT,
                    &AxResult {
                        query_id: q.query_id.clone(),
                        app,
                        elements,
                        frame,
                    },
                )?;
            }
            BrainEvent::TaskUpdated(_) | BrainEvent::Other(_) => {}
        }
        Ok(())
    }

    /// Run queued commands up to a `wait` that is not over, and send their
    /// results. It never sleeps: frames, queries and stop go on meanwhile.
    fn run_queue(&mut self) -> Result<(), String> {
        while let Some(c) = self.queue.front().cloned() {
            // The user moves first: a takeover or Esc twice since the last
            // command NACKs the rest, which then never run.
            if self.poll_user()? != Decision::Ignore {
                break;
            }
            if let Ok(Line::Wait { ms }) = lines::parse(&c.line)
                && !self.stopped
            {
                let now = Instant::now();
                if now < *self.wake.get_or_insert(now + Duration::from_millis(ms)) {
                    break;
                }
                self.wake = None;
            }
            let result = self.execute(&c);
            self.finished.push(result);
            self.queue.pop_front();
        }
        self.send_results()
    }

    fn send_results(&mut self) -> Result<(), String> {
        if self.finished.is_empty() {
            return Ok(());
        }
        let results = std::mem::take(&mut self.finished);
        self.results.extend(results.iter().cloned());
        self.send(ev::COMMAND_RESULTS, &CommandResults { results })
    }

    fn execute(&mut self, c: &WireCommand) -> CommandResult {
        let outcome = self.run(c);
        let at = self.now();
        if let Some(sink) = self.command_log.as_mut() {
            sink(log_line(c, &outcome));
        }
        if let Ok(v) = &outcome {
            let label = c.element.as_ref().and_then(|r| {
                let (_, t) = self.tables.iter().find(|(t, _)| *t == r.table)?;
                let e = t.iter().find(|e| e.n == Some(r.n))?;
                e.title.clone().or_else(|| e.label.clone())
            });
            if let Some(t) = final_text(&c.line) {
                self.finals.push(t);
            }
            if let Some(step) = plain_step(&c.line, v["via"] == "dry-run", label.as_deref()) {
                self.planned.push(step);
            }
        }
        match outcome {
            Ok(observed) => CommandResult {
                cmd_id: c.cmd_id.clone(),
                ok: true,
                at,
                error: None,
                observed: Some(observed),
            },
            Err(error) => CommandResult {
                cmd_id: c.cmd_id.clone(),
                ok: false,
                at,
                error: Some(error),
                observed: None,
            },
        }
    }

    /// One command; remembers whether it was select-all (Ctrl/Cmd+A), which makes the next element typing replace.
    fn run(&mut self, c: &WireCommand) -> Result<Value, String> {
        let r = self.run_inner(c);
        if lines::parse(&c.line).is_ok_and(|l| l.posts_input() && !l.is_element()) {
            self.last_focus = None; // a click or key elsewhere: the keyboard is not where we left it
        }
        self.select_all = r.is_ok()
            && matches!(lines::parse(&c.line), Ok(Line::Press { keys })
                if keys.len() == 2 && matches!(keys[0].to_ascii_lowercase().as_str(), "control" | "ctrl" | "cmd" | "command") && keys[1].eq_ignore_ascii_case("a"));
        r
    }

    fn run_inner(&mut self, c: &WireCommand) -> Result<Value, String> {
        if self.stopped {
            return Err("bad_command: stopped by the user".into());
        }
        let line = lines::parse(&c.line).map_err(|e| format!("bad_command: {e}"))?;
        if !line.posts_input() {
            return Ok(json!({ "via": "noop" }));
        }
        let target = self.binding();
        safety::check_mode(self.cfg.mode, c.mode, self.cfg.drive_consent, target.is_some())?;
        if line.is_element() {
            return self.run_element(c, &line);
        }
        if matches!(&line, Line::Release { key } if key == "all") {
            if self.cfg.mode == Mode::DryRun {
                return Ok(json!({ "via": "dry-run", "planned": ["release all"] }));
            }
            // The brain's own `release all` ends a drag where the pointer is.
            let released = self.release(false);
            return Ok(json!({ "via": "hid-events", "released": released }));
        }
        if let Line::Open { target } = &line {
            return self.open(target);
        }
        let found = c
            .frame_seq
            .or(c.seq)
            .and_then(|seq| self.frames.iter().find(|(s, _)| *s == seq).map(|(_, m)| *m));
        // A key press needs no screen point, so it needs no frame either.
        let mapping = match found {
            Some(m) => m,
            None if line.is_keyboard_only() => self.frames.back().map(|(_, m)| *m).unwrap_or(plan::Mapping { region: [0.0; 4], frame: [1, 1] }),
            None => return Err("no_frame_mapping".into()),
        };
        let events = plan::plan(&line, &mapping)?;
        if self.cfg.mode == Mode::DryRun {
            let planned: Vec<String> = events.iter().map(ToString::to_string).collect();
            return Ok(json!({ "via": "dry-run", "planned": planned }));
        }
        let typed = match &line {
            Line::Type { text } if matches!(self.cfg.mode, Mode::Background | Mode::Drive) => target.map(|t| (t, text.clone(), self.b.ax.focused_text(t))),
            _ => None,
        };
        match self.b.input.post(&events, self.cfg.mode, target) {
            Ok(via) => {
                // A posted character can vanish without an error (WinUI apps ignore them): read it back.
                if let Some((t, text, before)) = typed {
                    self.verify_landed(t, None, &text, before)?;
                }
                Ok(json!({ "via": via }))
            }
            Err(e) => {
                // Part of the events may have gone out: let go of anything
                // the agent still holds before reporting the failure.
                let released = self.release_input();
                if !released.is_empty() {
                    self.log.push(format!("released after a failed post: {released:?}"));
                }
                Err(e)
            }
        }
    }

    /// Let go of every key and button the agent holds (drive mode), as a stop
    /// does: a held mouse button goes back to where it went down first.
    /// Returns the names released; a failure is logged, never fatal.
    pub fn release_input(&mut self) -> Vec<String> {
        self.release(true)
    }

    fn release(&mut self, back: bool) -> Vec<String> {
        if self.cfg.mode.posts_nothing() {
            return Vec::new();
        }
        let res = if back {
            self.b.input.let_go()
        } else {
            self.b.input.release_all()
        };
        match res {
            Ok(names) => names,
            Err(e) => {
                self.log.push(format!("release failed: {e}"));
                Vec::new()
            }
        }
    }

    /// The OS user-input monitor, polled between brain messages and before
    /// every command.
    pub fn set_user_monitor(&mut self, monitor: UserMonitor) {
        self.monitor = Some(monitor);
    }

    /// Feed everything the user did since the last poll to the session.
    /// Returns the strongest decision (KillAll over Interrupt over Ignore).
    pub fn poll_user(&mut self) -> Result<Decision, String> {
        let events = match self.monitor.as_mut() {
            Some(m) => m(),
            None => return Ok(Decision::Ignore),
        };
        let mut strongest = Decision::Ignore;
        for e in events {
            match self.on_user_event(e)? {
                Decision::KillAll => strongest = Decision::KillAll,
                Decision::Interrupt if strongest == Decision::Ignore => strongest = Decision::Interrupt,
                _ => {}
            }
        }
        Ok(strongest)
    }

    /// `open "name"`: no input events. A session with a target app opens only
    /// that app (`Notepad` is `notepad.exe`). Dry-run plans it; the clients
    /// have no launcher yet, so acting says so instead of acknowledging it.
    fn open(&self, name: &str) -> Result<Value, String> {
        let app = |s: &str| s.trim().to_lowercase().trim_end_matches(".exe").to_string();
        // A web link opens in the default browser even from an app-bound task: it is a new browser
        // window, never input into another app (the gate allows only http, https and mailto).
        if let CaptureScope::Private { name: target, .. } = &self.cfg.scope
            && app(name) != app(target)
            && web_url(name).is_none()
        {
            return Err("off_target_app".into());
        }
        if self.cfg.mode == Mode::DryRun {
            return Ok(json!({ "via": "dry-run", "planned": ["open"] }));
        }
        // Web links only (the brain's gate already allows nothing else); apps and folders stay unsupported.
        if let Some(url) = web_url(name) {
            #[cfg(windows)]
            let spawned = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
            #[cfg(not(windows))]
            let spawned = std::process::Command::new("xdg-open").arg(url).spawn();
            return spawned.map(|_| json!({ "via": "url" })).map_err(|e| format!("open_not_found: {e}"));
        }
        Err("bad_command: this client cannot open apps or folders yet".into())
    }

    fn run_element(&mut self, c: &WireCommand, line: &Line) -> Result<Value, String> {
        let target = self.binding().ok_or("no_target_app")?;
        let r = c.element.as_ref().ok_or("bad_command: element line without a table")?;
        let n = match line {
            Line::PressElement { n } | Line::TypeElement { n, .. } | Line::FocusElement { n } => *n,
            _ => unreachable!(),
        };
        if n != r.n {
            return Err("bad_command: element id differs from the table reference".into());
        }
        let (_, table) = self.tables.iter().find(|(t, _)| *t == r.table).ok_or("stale_target")?;
        let el = table.iter().find(|e| e.n == Some(n)).cloned().ok_or("stale_target")?;
        // Re-read: the element must still be there with the same role, name and frame.
        let m = self.frames.back().map(|(_, m)| *m).ok_or("no_frame_mapping")?;
        let tree = self.b.ax.tree(target, m.region, m.frame)?;
        let (now, _) = privacy::element_table(&tree, target, m.frame);
        let same = |e: &AxElement| {
            e.role == el.role
                && (
                    e.title.as_ref(),
                    e.label.as_ref(),
                    e.placeholder.as_ref(),
                    e.id.as_ref(),
                ) == (
                    el.title.as_ref(),
                    el.label.as_ref(),
                    el.placeholder.as_ref(),
                    el.id.as_ref(),
                )
                && (e.x - el.x).abs() <= 1
                && (e.y - el.y).abs() <= 1
                && (e.w - el.w).abs() <= 1
                && (e.h - el.h).abs() <= 1
        };
        // The page nudged it (a tooltip, a reflow, up to 40 px) since the table: find it again once by role and name.
        let mut current = match now.iter().find(|e| same(e)) {
            Some(e) => e.clone(),
            None => {
                let named = el.title.is_some() || el.label.is_some() || el.id.is_some();
                let mut again = now.iter().filter(|e| e.role == el.role && (e.x - el.x).abs() <= 40 && (e.y - el.y).abs() <= 40 && (e.title.as_ref(), e.label.as_ref(), e.id.as_ref()) == (el.title.as_ref(), el.label.as_ref(), el.id.as_ref()));
                match (named, again.next(), again.next()) {
                    (true, Some(e), None) => e.clone(),
                    _ => return Err("stale_target".into()),
                }
            }
        };
        let mut action = match line {
            Line::PressElement { .. } => AxAction::Press,
            Line::FocusElement { .. } => AxAction::Focus,
            // Right after select-all, typing replaces; otherwise it adds to what is there.
            Line::TypeElement { text, .. } if self.select_all => AxAction::Replace(text.clone()),
            Line::TypeElement { text, .. } => AxAction::Insert(text.clone()),
            _ => unreachable!(),
        };
        // Typing aimed at the page while a field we focused last step still has the keyboard: it goes to the field.
        let mut note = None;
        if matches!(action, AxAction::Insert(_) | AxAction::Replace(_)) {
            let focused = self.last_focus.take();
            if let Some(f) = focused.filter(|_| !matches!(current.role.as_str(), "field" | "combobox")) {
                note = Some(format!("typed into the focused field \"{}\" instead of the page element", f.title.clone().or(f.label.clone()).unwrap_or_default()));
                current = f;
                // The bar holds the old address: the new text replaces it, never adds to it.
                if let AxAction::Insert(t) = &action {
                    action = AxAction::Replace(t.clone());
                }
            }
        }
        if current.enabled == Some(false) && action != AxAction::Focus {
            return Err("element_disabled".into());
        }
        // Background mode must not steal foreground focus (#747): a Focus
        // action (or Press on a text field, which focuses) is refused
        // recoverably so the planner can use coordinates or ask for Drive.
        // Dry-run above already planned it without posting anything.
        if self.cfg.mode == Mode::Background
            && !self.b.ax.focus_without_raising()
            && (matches!(action, AxAction::Focus)
                || (matches!(action, AxAction::Press)
                    && matches!(current.role.as_str(), "field" | "combobox" | "document")))
        {
            return Err(
                "background_focus: focusing would steal the foreground in Background mode; use coordinates or Drive mode"
                    .into(),
            );
        }
        let read_back = json!({ "role": current.role, "title": current.title, "label": current.label });
        if self.cfg.mode == Mode::DryRun {
            let verb = match action {
                AxAction::Press => "press",
                AxAction::Focus => "focus",
                AxAction::Insert(_) | AxAction::Replace(_) => "insert",
            };
            return Ok(json!({ "via": "dry-run", "planned": [format!("ax {verb} #{n}")], "element": read_back }));
        }
        let mut fell_back = false;
        let via = match self.b.ax.act(target, &current, &action) {
            Ok(v) => v,
            // A rich document (Win11 Notepad) has no ValuePattern: nothing can set its value. A Chromium omnibox
            // reports read-only or refuses SetValue. Type at the caret instead, as a keyboard would: right after
            // select-all that replaces the selection. A field first gets focus (its centre is clicked if that fails).
            Err(e) if e.starts_with("bad_command: element takes no text")
                || e.starts_with("bad_command: the field is read-only")
                || e.starts_with("uia: act:") =>
            {
                match &action {
                    AxAction::Insert(t) | AxAction::Replace(t) => {
                        // An address bar or search box: select all first, as a user would, so the text replaces
                        // what is there (a rich document keeps append, or replace after its own select-all).
                        fell_back = matches!(current.role.as_str(), "field" | "combobox") && !e.starts_with("bad_command: element takes no text");
                        self.type_at_caret(target, &current, m, t, fell_back)?;
                        "typed-at-caret"
                    }
                    // InvokePattern fails with 0x80004005 on some controls: a real click does the press.
                    AxAction::Press if e.contains("0x80004005") => {
                        self.click_centre(target, &current, m)?;
                        "clicked"
                    }
                    _ => return Err(e),
                }
            }
            Err(e) => return Err(e),
        };
        // Typing is only "ok" when the text is really there afterwards (read back, when the backend can).
        if let AxAction::Insert(t) | AxAction::Replace(t) = &action {
            // After a fallback the field's own value may not be readable (omnibox): the focused element's counts too.
            if fell_back || note.is_some() {
                // A bar that replaced its old text holds the new text, not old text plus new.
                if self.verify_exact(target, &current, t).is_err() && matches!(current.role.as_str(), "field" | "combobox") {
                    // SetValue "worked" but the bar does not hold the text (Chromium ignores or appends): type it.
                    self.type_at_caret(target, &current, m, t, true)?;
                    self.verify_exact(target, &current, t)?;
                }
            } else {
                self.verify_landed(target, Some(&current), t, None)?;
            }
        }
        if matches!(current.role.as_str(), "field" | "combobox") && (via == "clicked" || via == "ax-focus") {
            self.last_focus = Some(current.clone());
        }
        Ok(json!({ "via": via, "element": read_back, "note": note }))
    }

    /// Focus the element (its centre is clicked if focus is refused), optionally select all, then type as a keyboard would.
    fn type_at_caret(&mut self, target: TargetBinding, el: &AxElement, m: plan::Mapping, text: &str, select_all: bool) -> Result<(), String> {
        if self.b.ax.act(target, el, &AxAction::Focus).is_err() {
            self.click_centre(target, el, m)?;
        }
        // Chromium's address bar takes the keyboard a moment after SetFocus/click: typing before that is lost.
        for i in 0..5 {
            if self.b.ax.has_focus(target, el) != Some(false) {
                break;
            }
            if i < 4 {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        let none = plan::Mapping { region: [0.0; 4], frame: [1, 1] };
        if select_all {
            let all = plan::plan(&lines::parse("press control+a")?, &none)?;
            self.b.input.post(&all, self.cfg.mode, Some(target))?;
        }
        let events = plan::plan(&Line::Type { text: text.to_string() }, &none)?;
        self.b.input.post(&events, self.cfg.mode, Some(target)).map(|_| ())
    }

    /// A real left click at the middle of an element (frame pixels), for when UIA cannot act on it.
    fn click_centre(&mut self, target: TargetBinding, el: &AxElement, m: plan::Mapping) -> Result<(), String> {
        let line = Line::Click { x: el.x + el.w / 2, y: el.y + el.h / 2, button: lines::Button::Left, count: 1 };
        let events = plan::plan(&line, &m)?;
        self.b.input.post(&events, self.cfg.mode, Some(target)).map(|_| ())
    }

    /// For an address bar: the value (the element's, else the focused element's) is the typed text, optionally with an
    /// autocomplete suffix after it, and not the old text with the new tacked on.
    fn verify_exact(&mut self, target: TargetBinding, el: &AxElement, text: &str) -> Result<(), String> {
        let want = text.trim();
        if want.is_empty() || !self.b.ax.reads_back() {
            return Ok(());
        }
        let mut last = None;
        for i in 0..6 {
            if i > 0 {
                std::thread::sleep(Duration::from_millis(100));
            }
            last = self.b.ax.read_text(target, el).or_else(|| self.b.ax.focused_text(target));
            if last.as_deref().is_some_and(|t| t.trim().starts_with(want)) {
                return Ok(());
            }
        }
        match last {
            None => Err("unverified: the typed text could not be read back, so it is not known whether it landed".into()),
            Some(_) => Err(format!("not_landed: the field does not hold the typed text ({} characters typed)", text.chars().count())),
        }
    }

    /// `not_landed` unless `text` shows up in the element (or the focused element) within ~0.6 s; `unverified`
    /// when the text cannot be read at all. A backend that never reads text back (Linux) leaves typing as it was.
    fn verify_landed(&mut self, target: TargetBinding, el: Option<&AxElement>, text: &str, before: Option<String>) -> Result<(), String> {
        let want = text.trim();
        if want.is_empty() || !self.b.ax.reads_back() {
            return Ok(());
        }
        let read = |me: &mut Self| match el {
            Some(e) => me.b.ax.read_text(target, e),
            None => me.b.ax.focused_text(target),
        };
        let mut last = None;
        for i in 0..6 {
            if i > 0 {
                std::thread::sleep(Duration::from_millis(100));
            }
            last = read(self);
            if let Some(t) = &last
                && t.contains(want)
                && (el.is_some() || before.as_deref() != Some(t.as_str()))
            {
                return Ok(());
            }
        }
        match last {
            None => Err("unverified: the typed text could not be read back, so it is not known whether it landed".into()),
            Some(_) => Err(format!("not_landed: the text did not appear in the field ({} characters typed)", text.chars().count())),
        }
    }// Feed one user input event from the OS monitor. Esc twice stops the
    /// session for good; other user input NACKs what is in flight.
    ///
    /// Takeover follows the macOS client: it applies while commands are in
    /// flight or the agent holds a key or button, and not in background or
    /// guide mode (the user keeps working elsewhere there). Esc twice applies
    /// in every mode. Both let go of whatever the agent holds.
    pub fn on_user_event(&mut self, e: UserEvent) -> Result<Decision, String> {
        let interrupts = !matches!(self.cfg.mode, Mode::Background | Mode::Guide);
        let busy = interrupts && (!self.queue.is_empty() || !self.b.input.held().is_empty());
        let d = self.arbiter.observe(e, busy);
        let scope = match d {
            Decision::Ignore => return Ok(d),
            Decision::Interrupt => NackScope::UserInput,
            Decision::KillAll => {
                self.stopped = true;
                NackScope::Escape
            }
        };
        let released = self.release_input();
        self.wake = None;
        let cmd_ids: Vec<String> = self.queue.drain(..).map(|c| c.cmd_id).collect();
        let at = self.now();
        self.finished.extend(cmd_ids.iter().map(|id| CommandResult {
            cmd_id: id.clone(),
            ok: false,
            at,
            error: Some("bad_command: interrupted by the user".into()),
            observed: None,
        }));
        let nack = InputNack {
            scope,
            cmd_ids,
            released,
        };
        self.send(ev::INPUT_NACK, &nack)?;
        self.send_results()?;
        Ok(d)
    }

    /// `client.state` with the pointer and held keys. `frontmost` is the
    /// frontmost app instance; only the target's name is ever sent.
    pub fn send_state(
        &mut self,
        held: Vec<String>,
        pointer: Point,
        frontmost: Option<TargetBinding>,
    ) -> Result<(), String> {
        let state = ClientState {
            held,
            frontmost_app: privacy::frontmost_for_wire(frontmost, &self.cfg.scope),
            pointer,
            drive_consent: (self.cfg.mode == Mode::Drive).then_some(self.cfg.drive_consent),
        };
        self.send(ev::CLIENT_STATE, &state)
    }
}

/// Exit, an error or a panic: never leave a key or button down.
impl<T: Transport> Drop for Client<T> {
    fn drop(&mut self) {
        let _ = self.release_input();
    }
}

/// An http(s) link with no spaces or quotes, else None.
fn web_url(s: &str) -> Option<&str> {
    let s = s.trim();
    let lower = s.to_ascii_lowercase();
    ((lower.starts_with("https://") || lower.starts_with("http://")) && s.len() > 8 && !s.contains(|c: char| c.is_whitespace() || c == '"'))
        .then_some(s)
}

#[cfg(test)]
mod plain_step_tests {
    use super::plain_step as ps;
    fn plain_step(l: &str, dry: bool) -> String {
        ps(l, dry, None).unwrap()
    }

    #[test]
    fn card_steps_are_plain_words() {
        assert_eq!(plain_step("scroll 640 360 0 300", false), "Scrolled down");
        assert_eq!(plain_step("scroll 640 360 0 -3", false), "Scrolled up");
        assert_eq!(plain_step("scroll 640 360 0 5", true), "Would scroll down");
        assert_eq!(plain_step("click 640 360", false), "Clicked");
        assert_eq!(plain_step("click 640 360", true), "Would click");
        assert_eq!(plain_step("type \"hello\"", false), "Typed \u{201c}hello\u{201d}");
        assert_eq!(plain_step("press enter", false), "Pressed Enter");
        assert_eq!(plain_step("open Notepad", false), "Opened Notepad");
        assert_eq!(plain_step("open Notepad", true), "Would open Notepad");
        assert_eq!(super::web_url("https://www.google.com/search?q=a%20b"), Some("https://www.google.com/search?q=a%20b"));
        for bad in ["Notepad", "file:///C:/x", "javascript:alert(1)", "https://a b", "http://"] { assert_eq!(super::web_url(bad), None, "{bad}"); }
        assert_eq!(plain_step("frobnicate 1", false), "frobnicate 1"); // unknown: raw text
        assert_eq!(plain_step("press #67", false), "Pressed a button");
        assert_eq!(ps("press #67", false, Some("Search")).unwrap(), "Pressed Search");
        assert_eq!(ps("press #67", true, Some("Search")).unwrap(), "Would press Search");
        assert_eq!(ps("move 90 226", false, None), None);
        assert_eq!(ps("press #1", false, Some("Bing AI Mode - Memory usage - 46.8 MB")).unwrap(), "Pressed Bing AI Mode");
        assert_eq!(super::short_label(&"x".repeat(60)).chars().count(), 41, "one long word: hard cut plus the ellipsis");
        assert_eq!(super::short_label("AccuWeather 10-Day Weather Forecast for Dhaka, Dhaka, Bangladesh"), "AccuWeather 10-Day Weather Forecast for\u{2026}");
        assert_eq!(super::short_label("Dhaka \u{b7} Weather"), "Dhaka");
        assert_eq!(super::short_label("Search: Bing"), "Search");
        assert_eq!(super::short_label("Weather forecast for Dhaka today - Bing - Memory usage - 46.8 MB"), "Weather forecast for Dhaka today");
        assert_eq!(ps("say \"hi\"", false, None), None);
        assert_eq!(ps("inspect", false, None), None);
        assert_eq!(super::final_text("done \"No purple button exists\"").as_deref(), Some("No purple button exists"));
        assert_eq!(super::final_text("done \"Opened the second result: Weather - Bing\"").as_deref(), Some("Opened the second result: Weather - Bing"));
        assert_eq!(super::final_text("say \"Found it\"").as_deref(), Some("Found it"));
        assert_eq!(super::final_text("done \"planned\""), None);
        assert_eq!(plain_step("drag 302 500 310 500", false), "Dragged");
        assert_eq!(plain_step("drag 302 500 310 500", true), "Would drag");
        assert_eq!(ps("wait 250", false, None), None);
        assert_eq!(ps("done \"planned\"", false, None), None);
    }
}
