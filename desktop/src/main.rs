#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod protocol;
mod supervisor;
mod tray;

use single_instance::SingleInstance;
use std::fs;
use std::sync::Arc;
use supervisor::{State, Supervisor};
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tray::{Action, Dot, Tray};
use tray_icon::menu::MenuEvent;

pub enum AppEvent {
    Sidecar(supervisor::Msg),
    Menu(MenuEvent),
}

fn main() {
    let dir = dirs::config_dir().unwrap_or_default().join("LocalChat");
    let _ = fs::create_dir_all(&dir);
    let url_file = dir.join("url");

    // macOS locks a file (so the name is a path), Linux binds an abstract socket, Windows opens a named mutex.
    // `run` below never returns, so the lock is held until the process exits.
    let lock_name = if cfg!(target_os = "macos") {
        dir.join("instance.lock").to_string_lossy().into_owned()
    } else {
        "dev.coprimal.localchat".to_string()
    };
    let instance = SingleInstance::new(&lock_name).ok();
    if instance.as_ref().is_some_and(|i| !i.is_single()) {
        if let Ok(url) = fs::read_to_string(&url_file) {
            let _ = opener::open_browser(url.trim());
        }
        return;
    }

    #[allow(unused_mut)]
    let mut event_loop = EventLoopBuilder::<AppEvent>::with_user_event().build();
    // The packaged app hides its Dock icon with LSUIElement; this does it for `cargo run` too.
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
    }

    let proxy = event_loop.create_proxy();
    MenuEvent::set_event_handler(Some(Arc::new(move |event| {
        let _ = proxy.send_event(AppEvent::Menu(event));
    })));

    let mut supervisor = Supervisor::new(event_loop.create_proxy());
    let translocated = autostart::is_translocated();
    // Not in dev builds: it would register the cargo build as a login item.
    if !cfg!(debug_assertions)
        && let Err(err) = autostart::ensure_first_run_default()
    {
        supervisor.log(&format!("[app] start at login: {err}"));
    }
    let mut tray: Option<Tray> = None;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            // The tray must be created once the loop runs (macOS, and tao's GTK thread on Linux).
            Event::NewEvents(StartCause::Init) => {
                tray = Some(Tray::new(autostart::is_enabled(), !translocated));
                supervisor.start();
            }
            Event::UserEvent(AppEvent::Sidecar(msg)) => {
                let was_running = matches!(supervisor.state(), State::Running { .. });
                supervisor.handle(msg);
                if let (false, State::Running { urls, .. }) = (was_running, supervisor.state()) {
                    let _ = fs::write(&url_file, &urls.local);
                }
            }
            Event::UserEvent(AppEvent::Menu(event)) => {
                let Some(t) = &tray else { return };
                match t.action(&event.id) {
                    Some(Action::OpenChat) => open(&supervisor, |urls| &urls.local),
                    Some(Action::OpenAdmin) => open(&supervisor, |urls| &urls.admin),
                    Some(Action::StartStop) if supervisor.is_active() => supervisor.stop(),
                    Some(Action::StartStop) => supervisor.start(),
                    Some(Action::Autostart) => {
                        if let Err(err) = autostart::set_enabled(!autostart::is_enabled()) {
                            supervisor.log(&format!("[app] start at login: {err}"));
                        }
                        // muda already toggled the check: show the real state instead.
                        t.set_autostart(autostart::is_enabled());
                    }
                    Some(Action::Quit) => {
                        supervisor.stop();
                        *control_flow = ControlFlow::Exit;
                    }
                    None => {}
                }
            }
            Event::Reopen { .. } => open(&supervisor, |urls| &urls.local),
            Event::LoopDestroyed => supervisor.stop(),
            _ => return,
        }
        if let Some(t) = &tray {
            refresh(t, &supervisor, translocated);
        }
    });
}

fn open(supervisor: &Supervisor, url: impl Fn(&protocol::Urls) -> &String) {
    if let State::Running { urls, .. } = supervisor.state() {
        let _ = opener::open_browser(url(urls));
    }
}

fn refresh(tray: &Tray, supervisor: &Supervisor, translocated: bool) {
    let status = match supervisor.state() {
        _ if translocated => "Move LocalChat to Applications".to_string(),
        State::Starting => "Starting…".to_string(),
        State::Running { urls, .. } => format!("Running at {}", urls.lan),
        State::Stopped => "Stopped".to_string(),
        State::Error(err) => format!("Error: {}", err.chars().take(80).collect::<String>()),
    };
    tray.set_status(&status);
    tray.set_dot(match supervisor.state() {
        State::Starting => Dot::Starting,
        State::Running { .. } => Dot::Running,
        State::Stopped => Dot::Stopped,
        State::Error(_) => Dot::Error,
    });
    tray.set_server(
        matches!(supervisor.state(), State::Running { .. }),
        supervisor.is_active(),
    );
    if let Some(version) = supervisor.version() {
        tray.set_version(version);
    }
}
