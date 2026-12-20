//! Starts `opensky-brain`, restarts it if it dies, stops it on quit.
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct BrainCfg {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

impl BrainCfg {
    pub fn new(exe: PathBuf, port: u16, provider: &str, env: Vec<(String, String)>) -> Self {
        let args = ["serve", "--port", &port.to_string(), "--provider", provider].map(String::from).to_vec();
        BrainCfg { program: exe, args, env }
    }
}

/// 32 random bytes as hex, fresh per launch: the secret the brain demands and only this app knows.
pub fn random_token() -> String {
    use std::hash::{BuildHasher, Hasher};
    (0..4).map(|_| format!("{:016x}", std::collections::hash_map::RandomState::new().build_hasher().finish())).collect()
}

/// A free loopback port for the brain this launch (the app learns it by choosing it).
pub fn free_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0)).and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(8775)
}

/// What the app's own clients dial: this launch's port and token.
pub fn brain_url(port: u16, token: &str) -> String {
    format!("ws://127.0.0.1:{port}/v1/session?token={token}")
}

/// Wait before restart number `failures` (1-based) of a brain that died fast: 0.5 s doubling to 15 s,
/// so a broken install does not spin the CPU.
pub fn restart_delay(failures: u32) -> Duration {
    Duration::from_millis((500u64 << failures.saturating_sub(1).min(5)).min(15_000))
}

/// A brain that lived this long was healthy; its death resets the back-off.
const HEALTHY: Duration = Duration::from_secs(30);

pub struct Supervisor {
    stop: Arc<AtomicBool>,
    pub spawns: Arc<AtomicU32>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// brain.log next to runner.log (`%APPDATA%\OpenSky`): the brain's stdout and stderr, so per-call timing can be read
/// afterwards. Rotated once past 1 MB (brain.log.1 is the previous one). None when there is no such folder.
pub fn open_brain_log(dir: &std::path::Path) -> Option<std::fs::File> {
    std::fs::create_dir_all(dir).ok()?;
    let p = dir.join("brain.log");
    if std::fs::metadata(&p).is_ok_and(|m| m.len() > 1_000_000) {
        std::fs::rename(&p, dir.join("brain.log.1")).ok();
    }
    std::fs::OpenOptions::new().create(true).append(true).open(p).ok()
}

fn spawn(cfg: &BrainCfg) -> std::io::Result<Child> {
    let mut c = Command::new(&cfg.program);
    c.args(&cfg.args).envs(cfg.env.iter().cloned()).env("OPENSKY_EXIT_WITH_APP", "1");
    // stdin stays open (piped) until we die; the brain exits when it closes.
    c.stdin(Stdio::piped());
    let log = std::env::var_os("APPDATA").and_then(|d| open_brain_log(&std::path::PathBuf::from(d).join("OpenSky")));
    if log.is_some() {
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
    } else {
        c.stdout(Stdio::null()).stderr(Stdio::null());
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // CREATE_NO_WINDOW
    let mut child = c.spawn()?;
    if let Some(f) = log {
        let f = Arc::new(std::sync::Mutex::new(f));
        let out = child.stdout.take().map(|o| Box::new(o) as Box<dyn std::io::Read + Send>);
        let err = child.stderr.take().map(|o| Box::new(o) as Box<dyn std::io::Read + Send>);
        for r in [out, err].into_iter().flatten() {
            let f = f.clone();
            std::thread::spawn(move || {
                use std::io::{BufRead, Write};
                for l in std::io::BufReader::new(r).lines().map_while(Result::ok) {
                    if let Ok(mut f) = f.lock() {
                        writeln!(f, "{}", stamp(&l, std::time::SystemTime::now(), local_offset_secs())).ok();
                    }
                }
            });
        }
    }
    Ok(child)
}

/// `HH:MM:SS.mmm+06:00 line`: local time with its UTC offset, so per-call timing can be read from brain.log.
pub fn stamp(line: &str, at: std::time::SystemTime, offset_secs: i32) -> String {
    let d = at.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let ms = d.subsec_millis();
    let s = (d.as_secs() as i64 + offset_secs as i64).rem_euclid(86_400);
    let o = offset_secs.unsigned_abs();
    let sign = if offset_secs < 0 { '-' } else { '+' };
    format!("{:02}:{:02}:{:02}.{ms:03}{sign}{:02}:{:02} {line}", s / 3600, s / 60 % 60, s % 60, o / 3600, o / 60 % 60)
}

/// Seconds east of UTC for this PC right now (Windows time zone incl. daylight saving); 0 elsewhere.
pub fn local_offset_secs() -> i32 {
    #[cfg(windows)]
    // SAFETY: fills a plain struct.
    unsafe {
        use windows::Win32::System::Time::{GetTimeZoneInformation, TIME_ZONE_INFORMATION};
        let mut z = TIME_ZONE_INFORMATION::default();
        let id = GetTimeZoneInformation(&mut z);
        let bias = z.Bias + if id == 2 { z.DaylightBias } else { z.StandardBias };
        return -bias * 60;
    }
    #[cfg(not(windows))]
    0
}

fn sleep_unless(stop: &AtomicBool, d: Duration) {
    let end = Instant::now() + d;
    while !stop.load(SeqCst) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
}

impl Supervisor {
    pub fn start(cfg: BrainCfg) -> Supervisor {
        let stop = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicU32::new(0));
        let (s, n) = (stop.clone(), spawns.clone());
        let thread = std::thread::spawn(move || {
            let mut failures = 0u32;
            while !s.load(SeqCst) {
                let started = Instant::now();
                let child = spawn(&cfg);
                n.fetch_add(1, SeqCst);
                if let Ok(mut child) = child {
                    loop {
                        if s.load(SeqCst) {
                            child.kill().ok();
                            child.wait().ok();
                            return;
                        }
                        if child.try_wait().ok().flatten().is_some() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                failures = if started.elapsed() >= HEALTHY { 1 } else { failures + 1 };
                sleep_unless(&s, restart_delay(failures));
            }
        });
        Supervisor { stop, spawns, thread: Some(thread) }
    }
    /// Stops the brain and waits for it to be gone.
    pub fn stop(&mut self) {
        self.stop.store(true, SeqCst);
        if let Some(t) = self.thread.take() {
            t.join().ok();
        }
    }
}
impl Drop for Supervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(all(test, unix))]
mod tests {
    #[test]
    fn brain_log_lines_carry_a_timestamp() {
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(3_723_045); // 01:02:03.045 UTC
        assert_eq!(super::stamp("call 120ms", at, 6 * 3600), "07:02:03.045+06:00 call 120ms");
        assert_eq!(super::stamp("x", at, -(5 * 3600 + 1800)), "19:32:03.045-05:30 x");
    }

    #[test]
    fn brain_log_is_created_and_rotated() {
        let d = std::env::temp_dir().join(format!("osky-brainlog-{}", std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        assert!(super::open_brain_log(&d).is_some() && d.join("brain.log").exists());
        std::fs::write(d.join("brain.log"), vec![b'x'; 1_100_000]).unwrap();
        super::open_brain_log(&d).unwrap();
        assert!(d.join("brain.log.1").exists() && std::fs::metadata(d.join("brain.log")).unwrap().len() == 0);
        std::fs::remove_dir_all(&d).ok();
    }

    use super::*;
    #[test]
    fn token_is_random_and_reaches_the_client_url() {
        let (a, b) = (random_token(), random_token());
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert_eq!(brain_url(5, &a), format!("ws://127.0.0.1:5/v1/session?token={a}"));
        assert_ne!(free_port(), 0);
    }
    #[test]
    fn args_and_backoff() {
        let c = BrainCfg::new("b".into(), 8775, "free:auto", vec![]);
        assert_eq!(c.args, ["serve", "--port", "8775", "--provider", "free:auto"]);
        let d: Vec<u64> = (1..=8).map(|i| restart_delay(i).as_millis() as u64).collect();
        assert_eq!(d, [500, 1000, 2000, 4000, 8000, 15000, 15000, 15000]);
    }
    #[test]
    fn restarts_a_dying_brain_and_stops_a_living_one() {
        let dying = BrainCfg { program: "/bin/sh".into(), args: vec!["-c".into(), "exit 1".into()], env: vec![] };
        let mut s = Supervisor::start(dying);
        std::thread::sleep(Duration::from_millis(1800));
        s.stop();
        assert!(s.spawns.load(SeqCst) >= 2, "restarted");
        let living = BrainCfg { program: "/bin/sh".into(), args: vec!["-c".into(), "sleep 60".into()], env: vec![] };
        let mut s = Supervisor::start(living);
        std::thread::sleep(Duration::from_millis(300));
        let t = Instant::now();
        s.stop();
        assert!(t.elapsed() < Duration::from_secs(2), "stop kills the child");
        assert_eq!(s.spawns.load(SeqCst), 1);
    }
}
