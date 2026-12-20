//! OpenSky for Windows: the logic of the tray app. `main.rs` is only the window shell.
pub mod brain;
pub mod fg;
pub mod icon;
pub mod keys;
pub mod layout;
pub mod settings;
pub mod task;

/// The command box page, one file (HTML, CSS, JS).
pub const UI: &str = include_str!("../ui/index.html");
/// The companion orb page.
pub const ORB: &str = include_str!("../ui/orb.html");
