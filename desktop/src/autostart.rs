//! Start at login: SMAppService on macOS 13+, an XDG autostart entry on Linux, the HKCU Run key on Windows.

use auto_launch::{
    AutoLaunch, AutoLaunchBuilder, LinuxLaunchMode, MacOSLaunchMode, WindowsEnableMode,
};
use std::env;
use std::fs;
use std::path::PathBuf;

fn launcher() -> Result<AutoLaunch, String> {
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    // An AppImage runs from a /tmp mount that is gone after it quits: start the AppImage file itself.
    let path = env::var_os("APPIMAGE").map(PathBuf::from).unwrap_or(exe);
    if path.to_string_lossy().starts_with("/tmp/.mount_") {
        return Err(format!("{} is a temporary AppImage mount", path.display()));
    }
    // SMAppService registers the running app bundle and ignores the name and path.
    AutoLaunchBuilder::new()
        .set_app_name("LocalChat")
        .set_app_path(&path.to_string_lossy())
        .set_macos_launch_mode(MacOSLaunchMode::SMAppService)
        .set_linux_launch_mode(LinuxLaunchMode::XdgAutostart)
        .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
        .build()
        .map_err(|e| e.to_string())
}

/// macOS runs a quarantined app that was not moved out of Downloads from a random read-only path.
pub fn is_translocated() -> bool {
    env::current_exe().is_ok_and(|p| p.to_string_lossy().contains("/AppTranslocation/"))
}

pub fn is_enabled() -> bool {
    launcher().is_ok_and(|l| l.is_enabled().unwrap_or(false))
}

pub fn set_enabled(on: bool) -> Result<(), String> {
    if on && is_translocated() {
        return Err("the app runs from a translocated path".into());
    }
    let launcher = launcher()?;
    if on {
        launcher.enable()
    } else {
        launcher.disable()
    }
    .map_err(|e| e.to_string())
}

/// Turns start at login on once, at the first run. The marker is written only after it worked, so
/// a translocated or failed first run tries again at the next launch.
pub fn ensure_first_run_default() -> Result<(), String> {
    let Some(dir) = dirs::config_dir().map(|d| d.join("LocalChat")) else {
        return Ok(());
    };
    let marker = dir.join("autostart-initialized");
    if is_translocated() || marker.exists() {
        return Ok(());
    }
    set_enabled(true)?;
    fs::create_dir_all(&dir)
        .and_then(|_| fs::write(marker, ""))
        .map_err(|e| e.to_string())
}
