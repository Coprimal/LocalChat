//! The tray icon and its menu. main.rs sets the texts; menu clicks come back as `Action`s.

use image::RgbaImage;
use std::cell::Cell;
use tray_icon::menu::{AboutMetadata, CheckMenuItem, Menu, MenuId, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

pub enum Action {
    OpenChat,
    OpenAdmin,
    StartStop,
    Autostart,
    Update,
    Quit,
}

/// The server state, shown as a coloured dot at the bottom right of the logo.
#[derive(Clone, Copy, PartialEq)]
pub enum Dot {
    Running,
    Starting,
    Stopped,
    Error,
}

pub struct Tray {
    icon: TrayIcon,
    logo: RgbaImage,
    dot: Cell<Dot>,
    status: MenuItem,
    open: MenuItem,
    admin: MenuItem,
    start_stop: MenuItem,
    autostart: CheckMenuItem,
    version: MenuItem,
    update: MenuItem,
    quit: MenuItem,
}

impl Tray {
    /// `updates`: show the update item (not in a dev run or a translocated app).
    /// `version`: the installed app's version, for the About panel.
    pub fn new(
        autostart_on: bool,
        autostart_allowed: bool,
        updates: bool,
        version: Option<String>,
    ) -> Self {
        let status = MenuItem::new("Starting…", false, None);
        let open = MenuItem::new("Open chat", false, None);
        let admin = MenuItem::new("Admin", false, None);
        let start_stop = MenuItem::new("Stop server", true, None);
        let autostart = CheckMenuItem::new("Start at login", autostart_allowed, autostart_on, None);
        let about = PredefinedMenuItem::about(Some("About LocalChat"), Some(about(version)));
        let version = MenuItem::new("LocalChat", false, None);
        let update = MenuItem::new("Check for updates", false, None);
        let quit = MenuItem::new("Quit", true, None);

        let menu = Menu::new();
        menu.append_items(&[
            &status,
            &PredefinedMenuItem::separator(),
            &open,
            &admin,
            &PredefinedMenuItem::separator(),
            &start_stop,
            &autostart,
            &PredefinedMenuItem::separator(),
            &about,
            &version,
        ])
        .expect("tray menu");
        // muda cannot hide an item: leave it out when updates are off.
        if updates {
            menu.append(&update).expect("tray menu");
        }
        menu.append(&quit).expect("tray menu");

        let logo = image::load_from_memory_with_format(
            include_bytes!("../icons/tray.png"),
            image::ImageFormat::Png,
        )
        .expect("tray png")
        .into_rgba8();
        // Colour icon on every OS: a macOS template icon would lose the dot's colour.
        let icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("LocalChat")
            .with_icon(with_dot(&logo, Dot::Starting))
            .build()
            .expect("tray icon");

        Tray {
            icon,
            logo,
            dot: Cell::new(Dot::Starting),
            status,
            open,
            admin,
            start_stop,
            autostart,
            version,
            update,
            quit,
        }
    }

    pub fn action(&self, id: &MenuId) -> Option<Action> {
        Some(match id {
            id if id == self.open.id() => Action::OpenChat,
            id if id == self.admin.id() => Action::OpenAdmin,
            id if id == self.start_stop.id() => Action::StartStop,
            id if id == self.autostart.id() => Action::Autostart,
            id if id == self.update.id() => Action::Update,
            id if id == self.quit.id() => Action::Quit,
            _ => return None,
        })
    }

    pub fn set_dot(&self, dot: Dot) {
        if self.dot.replace(dot) != dot {
            let _ = self.icon.set_icon(Some(with_dot(&self.logo, dot)));
        }
    }

    pub fn set_status(&self, text: &str) {
        self.status.set_text(text);
    }

    /// `running`: the server has its URLs. `active`: it is running or starting.
    pub fn set_server(&self, running: bool, active: bool) {
        self.open.set_enabled(running);
        self.admin.set_enabled(running);
        self.start_stop.set_text(if active {
            "Stop server"
        } else {
            "Start server"
        });
    }

    pub fn set_version(&self, version: &str) {
        self.version.set_text(format!("LocalChat {version}"));
    }

    pub fn set_update(&self, text: &str, enabled: bool) {
        self.update.set_text(text);
        self.update.set_enabled(enabled);
    }

    pub fn set_autostart(&self, on: bool) {
        self.autostart.set_checked(on);
    }
}

/// Shown natively by muda: macOS draws only name, version, copyright and credits; Windows and
/// Linux draw authors, comments, license and website instead.
fn about(version: Option<String>) -> AboutMetadata {
    const AUTHOR: &str = "Coprimal";
    const LICENSE: &str = "MIT License";
    const URL: &str = "https://github.com/Coprimal/LocalChat";
    AboutMetadata {
        name: Some("LocalChat".into()),
        version,
        authors: Some(vec![AUTHOR.into()]),
        comments: Some("Chat with everyone on your Wi-Fi.".into()),
        copyright: Some(format!("Copyright © 2026 {AUTHOR}")),
        license: Some(LICENSE.into()),
        website: Some(URL.into()),
        credits: Some(format!("By {AUTHOR}\n{LICENSE}\n{URL}")),
        ..Default::default()
    }
}

/// The logo with a status dot at the bottom right, cut out of the logo by a thin transparent ring
/// so it stands out. Edges are anti-aliased by pixel coverage.
fn with_dot(logo: &RgbaImage, dot: Dot) -> Icon {
    let img = dotted(logo, dot);
    let (w, h) = img.dimensions();
    Icon::from_rgba(img.into_raw(), w, h).expect("tray icon")
}

fn dotted(logo: &RgbaImage, dot: Dot) -> RgbaImage {
    let color: [f32; 3] = match dot {
        Dot::Running => [52.0, 199.0, 89.0],
        Dot::Starting => [255.0, 204.0, 0.0],
        Dot::Stopped => [142.0, 142.0, 147.0],
        Dot::Error => [255.0, 59.0, 48.0],
    };
    let mut img = logo.clone();
    let (w, h) = img.dimensions();
    let r = w as f32 * 0.19;
    let gap = w as f32 * 0.06;
    let (cx, cy) = (w as f32 - r, h as f32 - r);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let d = (x as f32 + 0.5 - cx).hypot(y as f32 + 0.5 - cy);
        let fill = (r + 0.5 - d).clamp(0.0, 1.0);
        let cut = (r + gap + 0.5 - d).clamp(0.0, 1.0);
        let under = px[3] as f32 / 255.0 * (1.0 - cut);
        let alpha = fill + under * (1.0 - fill);
        if alpha > 0.0 {
            for c in 0..3 {
                px[c] =
                    ((color[c] * fill + px[c] as f32 * under * (1.0 - fill)) / alpha).round() as u8;
            }
        }
        px[3] = (alpha * 255.0).round() as u8;
    }
    img
}
