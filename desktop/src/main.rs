#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod protocol;
mod supervisor;
mod tray;
mod update;

use single_instance::SingleInstance;
use std::fs;
use std::sync::Arc;
use supervisor::{State, Supervisor};
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tray::{Action, Dot, Tray};
use tray_icon::menu::MenuEvent;
use update::Updater;

pub enum AppEvent {
    Sidecar(supervisor::Msg),
    Menu(MenuEvent),
    Update(update::Msg),
    Tick,
}

fn main() {
    // Runs Velopack's install/update hooks (it may exit here). No apply at startup: it would run
    // before the single-instance check, beside a running first instance and its server.
    let app = velopack::VelopackApp::build().set_auto_apply_on_startup(false);
    // Uninstall (Windows only) removes the HKCU Run value too, so login does not start a deleted exe.
    #[cfg(windows)]
    let app = app.on_before_uninstall_fast_callback(|_| {
        let _ = autostart::set_enabled(false);
    });
    let mut app = app;
    app.run();

    let dir = dirs::config_dir().unwrap_or_default().join("LocalChat");
    let _ = fs::create_dir_all(&dir);
    let url_file = dir.join("url");

    // macOS locks this file and Linux binds an abstract socket named after it: the path holds the
    // user's home, so each user has their own lock. Windows opens a named mutex, already per session.
    // `run` below never returns, so the lock is held until the process exits.
    let lock_name = if cfg!(windows) {
        "dev.coprimal.localchat".to_string()
    } else {
        dir.join("instance.lock").to_string_lossy().into_owned()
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
    let mut updater = if translocated {
        None
    } else {
        Updater::new(event_loop.create_proxy())
            .inspect_err(|err| supervisor.log(&format!("[update] off: {err}")))
            .ok()
    };
    let mut tray: Option<Tray> = None;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            // The tray must be created once the loop runs (macOS, and tao's GTK thread on Linux).
            Event::NewEvents(StartCause::Init) => {
                tray = Some(Tray::new(
                    autostart::is_enabled(),
                    !translocated,
                    updater.is_some(),
                ));
                supervisor.start();
            }
            Event::UserEvent(AppEvent::Sidecar(msg)) => {
                let was_running = matches!(supervisor.state(), State::Running { .. });
                supervisor.handle(msg);
                if let (false, State::Running { urls, .. }) = (was_running, supervisor.state()) {
                    let _ = fs::write(&url_file, &urls.local);
                }
            }
            Event::UserEvent(AppEvent::Update(msg)) => {
                if let Some(u) = &mut updater {
                    u.handle(msg, &supervisor);
                }
            }
            Event::UserEvent(AppEvent::Tick) => {
                if let Some(u) = &mut updater {
                    u.tick(&mut supervisor);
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
                    Some(Action::Update) => {
                        if let Some(u) = &mut updater {
                            u.click(&mut supervisor);
                        }
                    }
                    Some(Action::Quit) => {
                        supervisor.stop();
                        if let Some(u) = &updater {
                            u.on_quit(&supervisor);
                        }
                        *control_flow = ControlFlow::Exit;
                    }
                    None => {}
                }
            }
            Event::Reopen { .. } => open(&supervisor, |urls| &urls.local),
            Event::LoopDestroyed => supervisor.stop(),
            _ => return,
        }
        if let Some(u) = &mut updater {
            u.note(supervisor.state());
        }
        if let Some(t) = &tray {
            refresh(t, &supervisor, translocated, updater.as_ref());
        }
    });
}

fn open(supervisor: &Supervisor, url: impl Fn(&protocol::Urls) -> &String) {
    if let State::Running { urls, .. } = supervisor.state() {
        let _ = opener::open_browser(url(urls));
    }
}

fn refresh(tray: &Tray, supervisor: &Supervisor, translocated: bool, updater: Option<&Updater>) {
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
    // The installed app's version; the sidecar's (package.json) only in a dev run.
    if let Some(version) = updater
        .map(Updater::version)
        .or_else(|| supervisor.version().map(str::to_string))
    {
        tray.set_version(&version);
    }
    if let Some(u) = updater {
        let (text, enabled) = u.label();
        tray.set_update(&text, enabled);
    }
}
