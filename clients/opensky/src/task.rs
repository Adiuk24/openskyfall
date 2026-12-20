//! Runs one request through `opensky-windows` and turns its output lines into what the command box shows.
use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};

/// One line of runner output.
#[derive(Debug, PartialEq, Clone)]
pub enum Ev {
    Task { state: String, title: String },
    Orb { x: i64, y: i64 },
    Say(String),
    /// `<cmd_id> ok=false <reason>`
    Result { ok: bool, why: String },
    /// `step: click 10 20` or `step: Would click 10 20`
    Step(String),
    /// `final: No purple button exists`: the model's closing words
    Final(String),
    /// `error: No internet connection...`
    Err(String),
    Stopped,
    Other,
}

pub fn parse_line(l: &str) -> Ev {
    let l = l.trim();
    if let Some(r) = l.strip_prefix("task: ") {
        let (state, title) = r.split_once(' ').unwrap_or((r, ""));
        return Ev::Task { state: state.into(), title: title.into() };
    }
    if let Some(r) = l.strip_prefix("orb: ") {
        let mut n = r.split(' ').filter_map(|v| v.parse().ok());
        if let (Some(x), Some(y)) = (n.next(), n.next()) {
            return Ev::Orb { x, y };
        }
    }
    if let Some(r) = l.strip_prefix("final: ") {
        return Ev::Final(r.into());
    }
    if let Some(r) = l.strip_prefix("step: ") {
        return Ev::Step(r.into());
    }
    // From the runner's stdout, or its stderr (spawn_runner prefixes that with "stderr: "; other stderr lines, like the sharing notice, stay off the card).
    if let Some(r) = l.strip_prefix("error: ").or_else(|| l.strip_prefix("stderr: error: ")) {
        return Ev::Err(r.into());
    }
    if let Some(r) = l.strip_prefix("say: ") {
        return Ev::Say(r.into());
    }
    if l.starts_with("stopped:") {
        return Ev::Stopped;
    }
    if let Some((_, r)) = l.split_once(" ok=") {
        let (ok, why) = r.split_once(' ').unwrap_or((r, ""));
        return Ev::Result { ok: ok == "true", why: why.trim().into() };
    }
    Ev::Other
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Step {
    pub t: String,
    /// done | running | failed
    pub s: &'static str,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct Now {
    pub title: String,
    pub steps: Vec<Step>,
    pub finished: bool,
    pub failed: bool,
    /// A question the brain put to the user ("Which field: Search or Email?"); shown on the card as a question.
    pub ask: Option<String>,
    /// The model's closing words, shown once under Done/Stopped.
    pub message: Option<String>,
    #[serde(skip)]
    titled: bool,
}

impl Now {
    pub fn new(text: &str) -> Now {
        Now { title: text.into(), ..Default::default() }
    }
    /// Fold one event in. Only the last step is ever "running".
    pub fn apply(&mut self, e: &Ev) {
        let push = |me: &mut Now, t: String| {
            for s in me.steps.iter_mut().filter(|s| s.s == "running") {
                s.s = "done";
            }
            me.steps.push(Step { t, s: "running" });
        };
        match e {
            Ev::Task { state, title } => {
                // The first task title names the card (the request is shown once, as the title, never again as a step).
                if !title.is_empty() && self.steps.is_empty() && !self.titled {
                    self.title = title.clone();
                    self.titled = true;
                } else if !title.is_empty() && !title.eq_ignore_ascii_case(&self.title) && self.steps.last().is_none_or(|s| s.t != *title) {
                    push(self, title.clone());
                }
                match state.as_str() {
                    "done" => self.end(false),
                    "stopped" => self.end(true),
                    _ => {}
                }
            }
            Ev::Say(t) => {
                if t.trim_end().ends_with('?') || t.contains("Say it again") {
                    self.ask = Some(t.clone()); // shown on the card as a question, not as a step
                } else {
                    self.message = Some(t.clone()); // an answer, not a step; the card shows it once at the end
                }
            }
            // A command that failed is a line on the card, not the outcome: the runner prints every result after the
            // task ended, and a later step may have recovered it. Only the brain's done/stopped (or an error) decides.
            Ev::Result { ok: false, .. } if self.finished && !self.failed => {}
            Ev::Result { ok: false, why } => {
                let why = if why.contains("interrupted by the user") { "Stopped by you" } else { why.as_str() };
                // The same error again and again (not_landed three times) is one line with a count.
                let rep = |t: &str| t.strip_prefix(why).and_then(|r| if r.is_empty() { Some(1) } else { r.strip_prefix(" \u{d7}")?.parse::<u32>().ok() });
                match self.steps.last_mut().and_then(|s| rep(&s.t).map(|n| (s, n))) {
                    Some((s, n)) if !why.is_empty() => s.t = format!("{why} \u{d7}{}", n + 1),
                    _ => {
                        if let Some(s) = self.steps.last_mut() {
                            s.s = "failed";
                        }
                        if !why.is_empty() {
                            self.steps.push(Step { t: why.to_string(), s: "failed" });
                        }
                    }
                }
            }
            Ev::Final(t) => self.message = Some(t.clone()),
            Ev::Step(t) => push(self, t.clone()),
            Ev::Err(t) => {
                // The brain's own error text wins over the generic "task stopped" that follows it.
                if t != "task stopped" && !self.steps.iter().any(|s| s.t == *t) {
                    if let Some(s) = self.steps.last_mut() {
                        s.s = "failed";
                    }
                    self.steps.push(Step { t: t.clone(), s: "failed" });
                }
                self.failed = true;
            }
            Ev::Stopped => {
                // Esc twice with nothing in flight leaves no failed command to say so: say it here, once (an error line already explains a failed card).
                if !self.failed && !self.steps.iter().any(|s| s.t == "Stopped by you") {
                    self.steps.push(Step { t: "Stopped by you".into(), s: "failed" });
                }
                self.end(true)
            }
            _ => {}
        }
    }
    pub fn end(&mut self, failed: bool) {
        self.finished = true;
        self.failed |= failed;
        for s in self.steps.iter_mut().filter(|s| s.s == "running") {
            s.s = if failed { "failed" } else { "done" };
        }
        if !self.failed {
            // The brain said done: an earlier failed step was recovered by a later one. Keep the line, as done.
            for s in self.steps.iter_mut().filter(|s| s.s == "failed") {
                s.s = "done";
            }
        }
    }
}

/// The runner reports points in frame pixels; frames are cut down to 1920 wide.
pub fn frame_to_screen(x: i64, y: i64, screen_w: u32) -> (i64, i64) {
    if screen_w <= 1920 {
        return (x, y);
    }
    let k = screen_w as f64 / 1920.0;
    ((x as f64 * k).round() as i64, (y as f64 * k).round() as i64)
}

/// Start the runner. Lines arrive on `on_line` from a reader thread; the child is returned so Stop can kill it.
pub fn spawn_runner(
    exe: &Path,
    brain_url: &str,
    text: &str,
    mode: &str,
    bind: Option<(i64, &str)>,
    on_line: impl Fn(String) + Send + Sync + 'static,
) -> std::io::Result<Child> {
    let mut c = Command::new(exe);
    c.args(["--brain", brain_url, "--text", text, "--mode", mode, "--seconds", "300"]);
    if let Some((hwnd, title)) = bind {
        c.args(["--window", &hwnd.to_string(), "--private", title]); // one window, never its whole process
    }
    c.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000);
    let mut child = c.spawn()?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let f = std::sync::Arc::new(on_line);
    let f2 = f.clone();
    std::thread::spawn(move || BufReader::new(out).lines().map_while(Result::ok).for_each(|l| f(l)));
    std::thread::spawn(move || BufReader::new(err).lines().map_while(Result::ok).for_each(|l| f2(format!("stderr: {l}"))));
    Ok(child)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_runner_lines() {
        assert_eq!(parse_line("task: running Search for Jev"), Ev::Task { state: "running".into(), title: "Search for Jev".into() });
        assert_eq!(parse_line("orb: 640 360"), Ev::Orb { x: 640, y: 360 });
        assert_eq!(parse_line("say: Done."), Ev::Say("Done.".into()));
        assert_eq!(parse_line("c_1 ok=false bad_command: no such element"), Ev::Result { ok: false, why: "bad_command: no such element".into() });
        assert_eq!(parse_line("c_1 ok=true"), Ev::Result { ok: true, why: "".into() });
        assert_eq!(parse_line("stopped: Esc pressed twice"), Ev::Stopped);
        assert_eq!(parse_line("session s_1 with brain"), Ev::Other);
    }

    #[test]
    fn the_models_closing_words_show_once_as_the_message() {
        let mut n = Now::new("find the purple button");
        n.apply(&parse_line("final: No purple button exists"));
        n.apply(&parse_line("say: No purple button exists")); // the same words again, as an event
        n.apply(&parse_line("step: Clicked"));
        n.apply(&Ev::Stopped);
        assert_eq!(n.message.as_deref(), Some("No purple button exists"));
        assert_eq!(n.steps.iter().filter(|s| s.t.contains("purple")).count(), 0);
    }

    #[test]
    fn repeated_errors_collapse_and_an_esc_stop_reads_plainly() {
        let mut n = Now::new("x");
        for _ in 0..3 {
            n.apply(&parse_line("c_1 ok=false not_landed: the text did not appear in the field (5 characters typed)"));
        }
        assert_eq!(n.steps.len(), 1);
        assert!(n.steps[0].t.ends_with("typed) \u{d7}3"), "{:?}", n.steps);
        let mut m = Now::new("y");
        m.apply(&parse_line("c_2 ok=false bad_command: interrupted by the user"));
        assert_eq!(m.steps[0].t, "Stopped by you");
    }

    #[test]
    fn an_esc_stop_always_says_stopped_by_you_once() {
        let mut n = Now::new("open the second result");
        n.apply(&parse_line("step: Clicked"));
        n.apply(&parse_line("stopped: Esc pressed twice")); // no command was in flight: no failed result line
        assert_eq!(n.steps.last().unwrap().t, "Stopped by you");
        let mut m = Now::new("x");
        m.apply(&parse_line("c_1 ok=false bad_command: interrupted by the user"));
        m.apply(&parse_line("stopped: Esc pressed twice"));
        assert_eq!(m.steps.iter().filter(|s| s.t == "Stopped by you").count(), 1);
    }

    #[test]
    fn a_recovered_failure_does_not_fail_the_task() {
        let mut n = Now::new("search weather in Dhaka");
        n.apply(&parse_line("step: Typed \u{201c}weather\u{201d}"));
        n.apply(&parse_line("c_1 ok=false not_landed: the field does not hold the typed text (7 characters typed)"));
        n.apply(&parse_line("step: Typed \u{201c}weather\u{201d}"));
        n.apply(&parse_line("step: Pressed Enter"));
        n.apply(&parse_line("task: done Search weather in Dhaka"));
        // the runner prints every result after the task ended
        n.apply(&parse_line("c_1 ok=false not_landed: the field does not hold the typed text (7 characters typed)"));
        n.apply(&parse_line("c_2 ok=true"));
        assert!(n.finished && !n.failed, "{n:?}");
        assert!(n.steps.iter().all(|s| s.s == "done"), "{:?}", n.steps);
        assert_eq!(n.steps.iter().filter(|s| s.t.starts_with("not_landed")).count(), 1, "the early line stays (as done); the late repeat is dropped");
        // But a brain that stops the task is a failure, whatever came before.
        let mut m = Now::new("x");
        m.apply(&parse_line("c_1 ok=false not_landed: no"));
        m.apply(&parse_line("task: stopped X"));
        assert!(m.failed);
    }

    #[test]
    fn the_request_text_shows_once() {
        let mut n = Now::new("scroll down");
        n.apply(&parse_line("task: running scroll down"));
        n.apply(&parse_line("task: running Scroll down"));
        let shown: Vec<&str> = std::iter::once(n.title.as_str()).chain(n.steps.iter().map(|s| s.t.as_str())).collect();
        assert_eq!(shown.iter().filter(|t| t.to_lowercase().contains("scroll down")).count(), 1, "{shown:?}");
    }

    #[test]
    fn steps_walk_forward_and_finish() {
        let mut n = Now::new("search for Jev");
        n.apply(&parse_line("task: running Search for Jev"));
        n.apply(&parse_line("task: running Search for Jev")); // repeat: no new step
        n.apply(&parse_line("task: running Press Search"));
        assert_eq!(n.steps.len(), 1, "the first task title is the card title, not a step");
        assert_eq!(n.steps.iter().filter(|s| s.s == "running").count(), 1);
        assert_eq!(n.title, "Search for Jev");
        n.apply(&parse_line("task: done Press Search"));
        assert!(n.finished && !n.failed);
        assert!(n.steps.iter().all(|s| s.s == "done"));
    }

    #[test]
    fn the_card_lists_run_steps_and_the_real_error() {
        let mut n = Now::new("scroll down");
        n.apply(&parse_line("step: Would scroll down 5"));
        n.apply(&parse_line("error: No internet connection. Check Wi-Fi and try again."));
        n.apply(&parse_line("stderr: error: No internet connection. Check Wi-Fi and try again.")); // stderr copy: no duplicate
        n.apply(&parse_line("stderr: error: task stopped"));
        n.apply(&Ev::Stopped);
        let t: Vec<_> = n.steps.iter().map(|s| s.t.as_str()).collect();
        assert_eq!(t, ["Would scroll down 5", "No internet connection. Check Wi-Fi and try again."]);
        assert!(n.finished && n.failed && n.steps.last().unwrap().s == "failed");
    }

    #[test]
    fn a_question_from_the_brain_is_kept_for_the_card() {
        let mut n = Now::new("type new");
        n.apply(&parse_line("say: Which field: Search or Email? Say it again with the field name."));
        n.apply(&Ev::Stopped);
        assert_eq!(n.ask.as_deref(), Some("Which field: Search or Email? Say it again with the field name."));
        let mut m = Now::new("x");
        m.apply(&parse_line("say: All done."));
        assert!(m.ask.is_none());
    }

    #[test]
    fn a_stop_or_failure_is_shown_as_failed() {
        let mut n = Now::new("x");
        n.apply(&parse_line("task: running x"));
        n.apply(&parse_line("task: running Work"));
        n.apply(&Ev::Stopped);
        assert!(n.finished && n.failed && n.steps.last().unwrap().s == "failed");
    }

    #[test]
    fn orb_points_scale_with_the_screen() {
        assert_eq!(frame_to_screen(100, 50, 1920), (100, 50));
        assert_eq!(frame_to_screen(960, 540, 3840), (1920, 1080));
    }

    #[cfg(unix)]
    #[test]
    fn spawns_a_child_and_streams_its_lines() {
        let (tx, rx) = std::sync::mpsc::channel();
        let tx = std::sync::Mutex::new(tx);
        // /bin/echo ignores the flags and prints them: enough to prove the pipe.
        let mut c = spawn_runner(Path::new("/bin/echo"), "ws://x", "hi", "dry-run", Some((77, "Notepad")), move |l| {
            tx.lock().unwrap().send(l).ok();
        })
        .unwrap();
        let l = rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();
        assert!(l.contains("--text hi") && l.contains("--window 77 --private Notepad"));
        c.wait().ok();
    }
}
