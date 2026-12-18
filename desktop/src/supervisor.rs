//! Runs the Node sidecar (`localchat-server`), turns its stdout into events and restarts it when it dies.

use crate::AppEvent;
use crate::protocol::{ServerEvent, Urls, parse_line};
use std::env;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tao::event_loop::EventLoopProxy;

const MAX_STARTS_WITHOUT_READY: u32 = 5;

#[derive(Debug, Clone, PartialEq)]
pub enum State {
    Starting,
    Running { urls: Urls, clients: usize },
    Stopped,
    Error(String),
}

/// From the reader threads and restart timers, tagged with the run they belong to: a stale run's
/// messages are dropped.
#[derive(Debug)]
pub enum Msg {
    Event(u64, ServerEvent),
    Exited(u64),
    Restart(u64),
}

type Log = Arc<Mutex<Option<File>>>;

struct Run {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: JoinHandle<()>,
    /// The update version last told to this server (it starts with none).
    announced: Option<String>,
}

pub struct Supervisor {
    proxy: EventLoopProxy<AppEvent>,
    log: Log,
    last_err: Arc<Mutex<String>>,
    run: Option<Run>,
    generation: u64,
    state: State,
    version: Option<String>,
    clients: usize,
    ready_at: Option<Instant>,
    backoff: u32,
    starts_without_ready: u32,
}

impl Supervisor {
    pub fn new(proxy: EventLoopProxy<AppEvent>) -> Self {
        let log = dirs::data_local_dir()
            .map(|d| d.join("LocalChat"))
            .and_then(|dir| {
                fs::create_dir_all(&dir).ok()?;
                File::create(dir.join("localchat-app.log")).ok()
            });
        Supervisor {
            proxy,
            log: Arc::new(Mutex::new(log)),
            last_err: Arc::default(),
            run: None,
            generation: 0,
            state: State::Stopped,
            version: None,
            clients: 0,
            ready_at: None,
            backoff: 0,
            starts_without_ready: 0,
        }
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }

    pub fn is_active(&self) -> bool {
        matches!(self.state, State::Starting | State::Running { .. })
    }

    pub fn log(&self, line: &str) {
        write_log(&self.log, line);
    }

    pub fn start(&mut self) {
        if self.is_active() {
            return;
        }
        self.backoff = 0;
        self.starts_without_ready = 0;
        self.spawn();
    }

    /// Ends stdin (the server's graceful shutdown), waits up to 5 s, then kills it.
    pub fn stop(&mut self) {
        self.generation += 1;
        if let Some(run) = self.run.take() {
            let status = finish(run);
            self.log(&format!("[app] server stopped ({status})"));
        }
        self.state = State::Stopped;
    }

    /// Tells the server which downloaded update its pages may offer (`None`: none). Only changes are sent,
    /// and each new server process starts with none, so a restarted one hears it again.
    pub fn announce_update(&mut self, version: Option<&str>) {
        let Some(run) = &mut self.run else { return };
        if run.announced.as_deref() == version {
            return;
        }
        run.announced = version.map(str::to_string);
        let line = serde_json::json!({ "event": "update", "version": version });
        if let Some(stdin) = &mut run.stdin {
            // A server that just died is noticed by its stdout thread: nothing to do here.
            let _ = writeln!(stdin, "{line}").and_then(|()| stdin.flush());
        }
    }

    /// True when the current server asks to apply the downloaded update.
    pub fn handle(&mut self, msg: Msg) -> bool {
        match msg {
            Msg::Event(g, ServerEvent::ApplyUpdate) => return g == self.generation,
            Msg::Event(g, ServerEvent::Ready { urls, version, .. }) if g == self.generation => {
                self.ready_at = Some(Instant::now());
                self.starts_without_ready = 0;
                self.version = Some(version);
                self.state = State::Running {
                    urls,
                    clients: self.clients,
                };
            }
            // Browsers reconnecting after a restart can beat the `ready` line: keep their count.
            Msg::Event(g, ServerEvent::Clients { count }) if g == self.generation => {
                self.clients = count;
                if let State::Running { clients, .. } = &mut self.state {
                    *clients = count;
                }
            }
            Msg::Exited(g) if g == self.generation => self.on_exit(),
            Msg::Restart(g) if g == self.generation => self.spawn(),
            _ => {}
        }
        false
    }

    fn spawn(&mut self) {
        self.generation += 1;
        self.starts_without_ready += 1;
        self.clients = 0;
        self.ready_at = None;
        self.last_err.lock().unwrap().clear();
        self.state = State::Starting;

        let sidecar = sidecar_path();
        let mut cmd = Command::new(&sidecar);
        cmd.env("LOCALCHAT_APP", "1")
            .env("LOCALCHAT_WEB_DIR", web_dir())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let msg = format!("cannot start {}: {err}", sidecar.display());
                self.log(&format!("[app] {msg}"));
                self.state = State::Error(msg);
                return;
            }
        };
        self.log(&format!("[app] server started (pid {})", child.id()));

        let generation = self.generation;
        let (proxy, log) = (self.proxy.clone(), self.log.clone());
        let stdout = child.stdout.take().expect("piped stdout");
        thread::spawn(move || {
            for_each_line(stdout, |line| {
                write_log(&log, line);
                if let Some(event) = parse_line(line) {
                    let _ = proxy.send_event(AppEvent::Sidecar(Msg::Event(generation, event)));
                }
            });
            let _ = proxy.send_event(AppEvent::Sidecar(Msg::Exited(generation)));
        });

        let (log, last_err) = (self.log.clone(), self.last_err.clone());
        let stderr = child.stderr.take().expect("piped stderr");
        let stderr = thread::spawn(move || {
            let mut in_block = false;
            for_each_line(stderr, |line| {
                write_log(&log, line);
                note_reason(&mut last_err.lock().unwrap(), &mut in_block, line);
            });
        });

        self.run = Some(Run {
            stdin: child.stdin.take(),
            child,
            stderr,
            announced: None,
        });
    }

    fn on_exit(&mut self) {
        let Some(run) = self.run.take() else { return };
        let status = finish(run);
        let last_err = self.last_err.lock().unwrap().clone();
        self.log(&format!("[app] server exited ({status})"));

        if self.starts_without_ready >= MAX_STARTS_WITHOUT_READY {
            self.log("[app] giving up: the server never got ready");
            self.state = State::Error(if last_err.is_empty() {
                format!("server exited ({status})")
            } else {
                last_err
            });
            return;
        }
        if self
            .ready_at
            .is_some_and(|t| t.elapsed() >= Duration::from_secs(60))
        {
            self.backoff = 0;
        }
        let delay = Duration::from_secs((1u64 << self.backoff.min(5)).min(30));
        self.backoff += 1;
        self.log(&format!("[app] restarting in {} s", delay.as_secs()));
        self.state = State::Starting;

        let (proxy, generation) = (self.proxy.clone(), self.generation);
        thread::spawn(move || {
            thread::sleep(delay);
            let _ = proxy.send_event(AppEvent::Sidecar(Msg::Restart(generation)));
        });
    }
}

/// Drops stdin, waits up to 5 s for the exit, then kills. Returns the exit status as text.
fn finish(mut run: Run) -> String {
    drop(run.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        match run.child.try_wait() {
            Ok(Some(status)) => break status.to_string(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = run.child.kill();
                break match run.child.wait() {
                    Ok(status) => format!("killed, {status}"),
                    Err(err) => format!("killed, {err}"),
                };
            }
        }
    };
    // The server has no child processes, so its stderr closes with it and this returns at once.
    let _ = run.stderr.join();
    status
}

/// Lines as lossy UTF-8, so one bad byte can't end the reader early.
fn for_each_line(reader: impl Read, mut f: impl FnMut(&str)) {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::new();
    while matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
        f(String::from_utf8_lossy(&buf).trim_end());
        buf.clear();
    }
}

/// Whether a stderr line can say why the server failed. Its own errors end with a usage hint, and
/// a crash ends with stack frames, the error's fields and Node's version: skip those.
fn is_reason(line: &str) -> bool {
    !line.trim().is_empty()
        && !line.starts_with(char::is_whitespace)
        && !line.starts_with("Run \"localchat --help\"")
        && !line.starts_with("Node.js v")
        && !line.starts_with("(node:")
        && line != "}"
}

/// Keeps the first line of the last block of reason lines: a multi-line message starts with what
/// went wrong (which data folder is missing) and goes on with what to do about it.
fn note_reason(reason: &mut String, in_block: &mut bool, line: &str) {
    let is = is_reason(line);
    if is && !*in_block {
        *reason = line.to_string();
    }
    *in_block = is;
}

fn write_log(log: &Log, line: &str) {
    if let Some(file) = log.lock().unwrap().as_mut() {
        let _ = writeln!(file, "{line}");
    }
}

fn exe_dir() -> PathBuf {
    env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Into::into))
        .unwrap_or_default()
}

fn sidecar_path() -> PathBuf {
    env::var_os("LOCALCHAT_SIDECAR")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir().join(format!("localchat-server{}", env::consts::EXE_SUFFIX)))
}

fn web_dir() -> PathBuf {
    env::var_os("LOCALCHAT_WEB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                exe_dir().join("../Resources/web")
            } else {
                exe_dir().join("web")
            }
        })
}

#[cfg(test)]
mod tests {
    use super::note_reason;

    fn reason(stderr: &str) -> Option<String> {
        let (mut reason, mut in_block) = (String::new(), false);
        stderr
            .lines()
            .for_each(|l| note_reason(&mut reason, &mut in_block, l));
        (!reason.is_empty()).then_some(reason)
    }

    #[test]
    fn error_status_shows_why_the_server_failed() {
        let usage = "Invalid --port: abc\nRun \"localchat --help\" for usage.\n";
        assert_eq!(reason(usage).as_deref(), Some("Invalid --port: abc"));

        let missing = "The data folder /Volumes/USB/chat (set on the admin page) has no LocalChat data.\n\
            Make it available again, or delete /Users/a/.localchat/location.json to use /Users/a/.localchat.\n\
            Run \"localchat --help\" for usage.\n";
        assert_eq!(
            reason(missing).as_deref(),
            Some(
                "The data folder /Volumes/USB/chat (set on the admin page) has no LocalChat data."
            )
        );

        let crash = "node:fs:1414\n  const result = binding.mkdir(\n                         ^\n\n\
            Error: ENOTDIR: not a directory, mkdir '/dev/null/x'\n    at mkdirSync (node:fs:1414:26)\n\
            \x20   at async main (server.cjs:77824:5) {\n  errno: -20,\n  code: 'ENOTDIR'\n}\n\nNode.js v24.23.0\n";
        assert_eq!(
            reason(crash).as_deref(),
            Some("Error: ENOTDIR: not a directory, mkdir '/dev/null/x'")
        );
    }
}
