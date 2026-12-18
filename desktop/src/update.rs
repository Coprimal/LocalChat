//! Velopack updates: a worker checks at launch and every 6 h and downloads in the background; a
//! 15 s tick asks `decide()` whether to apply now (nobody connected) or offer a restart in the menu.

use crate::AppEvent;
use crate::supervisor::{State, Supervisor};
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};
use std::{env, fs, process, thread};
use tao::event_loop::EventLoopProxy;
use velopack::sources::AutoSource;
use velopack::{UpdateCheck, UpdateManager, VelopackAsset};

const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const TICK: Duration = Duration::from_secs(15);
const IDLE: Duration = Duration::from_secs(60);
/// GitHub Releases of this repo: velopack reads `releases.<channel>.json` from the newest ones.
const DEFAULT_SOURCE: &str = "https://github.com/Coprimal/LocalChat";

#[derive(Debug, PartialEq)]
pub enum Decision {
    Wait,
    ApplyNow,
    OfferRestart,
}

/// Applies a downloaded update only when nobody can lose a chat: the server gave up (Error) or has
/// had no clients for 60 s, and the install folder can be replaced without asking for a password.
/// Not while the user stopped it: the restarted app would start the server again.
pub fn decide(
    pending: bool,
    server: &State,
    zero_clients_since: Option<Instant>,
    may_apply_unattended: bool,
    now: Instant,
) -> Decision {
    if !pending {
        return Decision::Wait;
    }
    let idle = match server {
        State::Error(_) => true,
        State::Running { clients: 0, .. } => {
            zero_clients_since.is_some_and(|t| now.duration_since(t) >= IDLE)
        }
        _ => false,
    };
    if idle && may_apply_unattended {
        Decision::ApplyNow
    } else {
        Decision::OfferRestart
    }
}

/// From the worker thread.
pub enum Msg {
    Checking,
    Downloading,
    Ready(Box<VelopackAsset>),
    UpToDate,
    Failed(String),
}

enum Phase {
    Idle,
    Checking,
    Downloading,
    Ready(Box<VelopackAsset>),
    /// An apply failed. Not pending any more, so the tick does not stop the server again and again.
    Failed,
}

pub struct Updater {
    manager: UpdateManager,
    check_now: Sender<()>,
    phase: Phase,
    unattended: bool,
    zero_clients_since: Option<Instant>,
}

impl Updater {
    /// Fails in a dev run: the app is not installed by Velopack.
    pub fn new(proxy: EventLoopProxy<AppEvent>) -> Result<Self, String> {
        let source = env::var("LOCALCHAT_UPDATE_SOURCE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_SOURCE.to_string());
        check_source(&source)?;
        let manager = UpdateManager::new(AutoSource::new(&source), None, None)
            .map_err(|err| err.to_string())?;

        // One worker, so a manual check never runs beside a periodic one (downloads take a lock).
        let (check_now, wake) = mpsc::channel();
        let (worker, tick) = (manager.clone(), proxy.clone());
        thread::spawn(move || {
            let send = |msg| {
                let _ = proxy.send_event(AppEvent::Update(msg));
            };
            loop {
                send(Msg::Checking);
                let msg = panic::catch_unwind(AssertUnwindSafe(|| check(&worker, &send)))
                    .unwrap_or_else(|_| Msg::Failed("the update check panicked".into()));
                send(msg);
                if let Err(RecvTimeoutError::Disconnected) = wake.recv_timeout(CHECK_EVERY) {
                    break;
                }
            }
        });
        thread::spawn(move || {
            while tick.send_event(AppEvent::Tick).is_ok() {
                thread::sleep(TICK);
            }
        });

        Ok(Updater {
            manager,
            check_now,
            phase: Phase::Checking,
            unattended: false,
            zero_clients_since: None,
        })
    }

    pub fn handle(&mut self, msg: Msg, supervisor: &Supervisor) {
        // A downloaded update stays offered until it is applied.
        if matches!(self.phase, Phase::Ready(_)) {
            return;
        }
        self.phase = match msg {
            Msg::Checking => Phase::Checking,
            Msg::Downloading => Phase::Downloading,
            Msg::Ready(asset) => {
                supervisor.log(&format!("[update] {} downloaded", asset.Version));
                // A failed apply restarts the old version, which finds the same package again.
                self.unattended = may_apply_unattended() && !attempted(&asset.Version);
                Phase::Ready(asset)
            }
            Msg::UpToDate => Phase::Idle,
            Msg::Failed(err) => {
                supervisor.log(&format!("[update] {err}"));
                Phase::Idle
            }
        };
    }

    /// Call after every event, so a client that came and went between two ticks still counts.
    pub fn note(&mut self, state: &State) {
        if matches!(state, State::Running { clients: 0, .. }) {
            self.zero_clients_since.get_or_insert_with(Instant::now);
        } else {
            self.zero_clients_since = None;
        }
    }

    pub fn tick(&mut self, supervisor: &mut Supervisor) {
        let pending = matches!(self.phase, Phase::Ready(_));
        let decision = decide(
            pending,
            supervisor.state(),
            self.zero_clients_since,
            self.unattended,
            Instant::now(),
        );
        if decision == Decision::ApplyNow {
            self.apply(supervisor);
        }
    }

    pub fn click(&mut self, supervisor: &mut Supervisor) {
        match self.phase {
            Phase::Ready(_) => self.apply(supervisor),
            Phase::Idle | Phase::Failed => {
                // Shown at once; the worker confirms it.
                self.phase = Phase::Checking;
                let _ = self.check_now.send(());
            }
            Phase::Checking | Phase::Downloading => {}
        }
    }

    /// After the server was stopped at Quit: the update is applied once this process has exited,
    /// with no restart. Not when it would ask for a password after the app is gone.
    pub fn on_quit(&self, supervisor: &Supervisor) {
        let Phase::Ready(asset) = &self.phase else {
            return;
        };
        if !self.unattended {
            return;
        }
        if let Err(err) = self.manager.wait_exit_then_apply_updates(
            asset.as_ref(),
            true,
            false,
            Vec::<String>::new(),
        ) {
            supervisor.log(&format!("[update] apply at quit failed: {err}"));
        }
    }

    /// The downloaded update waiting to be applied.
    pub fn ready_version(&self) -> Option<String> {
        match &self.phase {
            Phase::Ready(asset) => Some(asset.Version.clone()),
            _ => None,
        }
    }

    /// From the page's "Update" button: applies a downloaded update, never starts a check.
    pub fn apply_ready(&mut self, supervisor: &mut Supervisor) {
        if matches!(self.phase, Phase::Ready(_)) {
            self.apply(supervisor);
        }
    }

    pub fn version(&self) -> String {
        self.manager.get_current_version_as_string()
    }

    pub fn label(&self) -> (String, bool) {
        match &self.phase {
            Phase::Idle => ("Check for updates".into(), true),
            Phase::Checking => ("Checking for updates…".into(), false),
            Phase::Downloading => ("Downloading update…".into(), false),
            Phase::Ready(asset) => (format!("Restart to update to v{}", asset.Version), true),
            Phase::Failed => ("Update failed: try again".into(), true),
        }
    }

    fn apply(&mut self, supervisor: &mut Supervisor) {
        let Phase::Ready(asset) = &self.phase else {
            return;
        };
        let was_active = supervisor.is_active();
        supervisor.stop();
        supervisor.log(&format!("[update] applying {}", asset.Version));
        if let Some(marker) = attempt_marker() {
            let _ = fs::write(marker, &asset.Version);
        }
        // Exits this process on success; the updater restarts the app.
        if let Err(err) = self.manager.apply_updates_and_restart(asset.as_ref()) {
            supervisor.log(&format!("[update] apply failed: {err}"));
            self.phase = Phase::Failed;
            if was_active {
                supervisor.start();
            }
        }
    }
}

/// Packages are not signature-checked: only HTTPS or a local folder. Parsed as velopack parses it
/// (`http:host` and `http:\\host` are HTTP too); what is not a URL is a folder.
fn check_source(source: &str) -> Result<(), String> {
    match url::Url::parse(source) {
        Ok(url) if url.scheme() == "http" => Err(format!(
            "{source}: an update source must be https:// or a folder"
        )),
        _ => Ok(()),
    }
}

fn check(manager: &UpdateManager, send: &impl Fn(Msg)) -> Msg {
    // A package left from an earlier run (e.g. the restart was never clicked) needs no network.
    if let Some(asset) = manager.get_update_pending_restart() {
        return Msg::Ready(Box::new(asset));
    }
    match manager.check_for_updates() {
        Ok(UpdateCheck::UpdateAvailable(info)) => {
            send(Msg::Downloading);
            match manager.download_updates(&info, None) {
                Ok(()) => Msg::Ready(Box::new(info.TargetFullRelease)),
                Err(err) => Msg::Failed(format!("download failed: {err}")),
            }
        }
        Ok(_) => Msg::UpToDate,
        Err(err) => Msg::Failed(format!("check failed: {err}")),
    }
}

/// The last version an apply was started for. The updater can fail after this process exited, so
/// each version is applied unattended at most once; the menu item still offers it.
fn attempt_marker() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("LocalChat").join("update-attempted"))
}

fn attempted(version: &str) -> bool {
    attempt_marker()
        .and_then(|m| fs::read_to_string(m).ok())
        .is_some_and(|v| v.trim() == version)
}

/// Whether the folder holding the app can be written without a password: the `.app`'s parent on
/// macOS, the AppImage's folder on Linux. Windows installs per user.
fn may_apply_unattended() -> bool {
    if cfg!(windows) {
        return true;
    }
    let dir: Option<PathBuf> = if cfg!(target_os = "macos") {
        // LocalChat.app/Contents/MacOS/LocalChat
        env::current_exe()
            .ok()
            .and_then(|exe| exe.ancestors().nth(4).map(Path::to_path_buf))
    } else {
        env::var_os("APPIMAGE").and_then(|p| Path::new(&p).parent().map(Path::to_path_buf))
    };
    dir.is_some_and(|dir| {
        let probe = dir.join(format!(".localchat-write-test-{}", process::id()));
        let ok = fs::File::create(&probe).is_ok();
        let _ = fs::remove_file(&probe);
        ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Urls;

    fn running(clients: usize) -> State {
        State::Running {
            urls: Urls {
                local: String::new(),
                lan: String::new(),
                ips: Vec::new(),
                admin: String::new(),
            },
            clients,
        }
    }

    /// An hour after now, so subtracting up to an hour cannot underflow on a freshly booted machine.
    fn later() -> Instant {
        Instant::now() + Duration::from_secs(3600)
    }

    #[test]
    fn applies_only_after_60_s_idle() {
        let now = later();
        let ago = |s| Some(now - Duration::from_secs(s));
        assert_eq!(
            decide(true, &running(0), None, true, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(true, &running(0), ago(59), true, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(true, &running(0), ago(60), true, now),
            Decision::ApplyNow
        );
        assert_eq!(
            decide(true, &State::Error("x".into()), None, true, now),
            Decision::ApplyNow
        );
        // Stopped by the user: the restarted app would start the server again.
        assert_eq!(
            decide(true, &State::Stopped, None, true, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(true, &State::Starting, None, true, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(false, &running(0), ago(600), true, now),
            Decision::Wait
        );
    }

    #[test]
    fn never_applies_while_clients_are_connected() {
        let now = later();
        let long_ago = Some(now - Duration::from_secs(3600));
        assert_eq!(
            decide(true, &running(1), long_ago, true, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(true, &running(5), long_ago, true, now),
            Decision::OfferRestart
        );
    }

    #[test]
    fn offers_restart_when_install_folder_is_not_writable() {
        let now = later();
        let long_ago = Some(now - Duration::from_secs(3600));
        assert_eq!(
            decide(true, &running(0), long_ago, false, now),
            Decision::OfferRestart
        );
        assert_eq!(
            decide(true, &State::Error("x".into()), None, false, now),
            Decision::OfferRestart
        );
    }

    #[test]
    fn refuses_plain_http_update_sources() {
        for bad in [
            "http://host/feed",
            "HTTP://host",
            "http:host/feed",
            r"http:\\host",
        ] {
            assert!(check_source(bad).is_err(), "{bad}");
        }
        for ok in [
            "https://github.com/Coprimal/LocalChat",
            "/Users/a/LocalChatQA/feed",
            r"C:\feed",
        ] {
            assert!(check_source(ok).is_ok(), "{ok}");
        }
    }
}
