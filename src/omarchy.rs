//! Live Omarchy theme sync: watches `~/.local/state/omarchy/current` so
//! `themes/omarchy.json` updates at the same instant as Omarchy terminals.

use notify::{RecursiveMode, Watcher as _};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Must match `terminal_opacity` in `defaults/layouts/zergr.json`.
/// `TerminalView` composites `terminal_opacity` twice over `colors.chrome`.
const TERMINAL_OPACITY: f64 = 0.12;
const TERM_LAYER_ALPHA: f64 = 1.0 - (1.0 - TERMINAL_OPACITY) * (1.0 - TERMINAL_OPACITY);

static STARTED: OnceLock<()> = OnceLock::new();

pub fn start() {
    let Some(current_dir) = omarchy_current_dir() else { return };
    if !current_dir.is_dir() {
        return;
    }
    sync_theme(&current_dir);

    STARTED.get_or_init(|| {
        let dir = current_dir.clone();
        let _ = std::thread::Builder::new().name("omarchy-theme".into()).spawn(move || {
            let watch_dir = dir.clone();
            let Ok(mut watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                let Ok(event) = res else { return };
                let relevant = event.paths.iter().any(|p| {
                    matches!(
                        p.file_name().and_then(|s| s.to_str()),
                        Some("theme" | "theme.generation" | "theme.name")
                    )
                });
                if relevant {
                    sync_theme(&dir);
                }
            }) else {
                return;
            };
            if watcher.watch(&watch_dir, RecursiveMode::NonRecursive).is_err() {
                return;
            }
            loop {
                std::thread::park();
            }
        });
    });
}

fn omarchy_current_dir() -> Option<PathBuf> {
    let state_home = std::env::var_os("XDG_STATE_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))?;
    Some(state_home.join("omarchy/current"))
}

fn sync_theme(current_dir: &Path) {
    let theme_dir = current_dir.join("theme");
    let Ok(herdr_raw) = std::fs::read_to_string(theme_dir.join("herdr-app.json")) else { return };
    let Ok(base) = serde_json::from_str::<Value>(&herdr_raw) else { return };

    let (foot_bg, target_alpha) = read_foot_terminal_bg(&theme_dir.join("foot.ini"));
    let Some(base_bg) = base.get("background").and_then(Value::as_str) else { return };
    let Some(fg) = base.get("foreground").and_then(Value::as_str) else { return };
    let Some(selection) = base.get("selection").and_then(Value::as_str) else { return };
    let cursor = base.get("cursor").and_then(Value::as_str).unwrap_or(fg);
    let Some(ansi_vals) = base.get("ansi").and_then(Value::as_array) else { return };
    let ansi: Vec<&str> = ansi_vals.iter().filter_map(Value::as_str).collect();
    if ansi.len() != 16 {
        return;
    }

    let bg = foot_bg.unwrap_or_else(|| base_bg.to_ascii_uppercase());
    let base_colors = base.get("colors").and_then(Value::as_object);
    let accent = base_colors.and_then(|c| c.get("accent")).and_then(Value::as_str).unwrap_or(ansi[4]);
    let accent_fg = base_colors.and_then(|c| c.get("accent_foreground")).and_then(Value::as_str).unwrap_or(&bg);
    let solid = base_colors.and_then(|c| c.get("solid")).and_then(Value::as_str).unwrap_or(accent);
    let solid_fg = base_colors.and_then(|c| c.get("solid_foreground")).and_then(Value::as_str).unwrap_or(accent_fg);

    let overlay = if is_light(&bg) { "#000000" } else { "#ffffff" };
    let (chrome_a, bg_a, surface_a, popover_a) = if target_alpha >= 0.999 {
        (1.0, 1.0, 1.0, 1.0)
    } else {
        let chrome = (1.0 - (1.0 - target_alpha) / (1.0 - TERM_LAYER_ALPHA)).clamp(0.0, 1.0);
        (chrome, (chrome * 0.55).clamp(0.0, 1.0), (chrome + 0.20).clamp(0.0, 1.0), 0.92)
    };

    let muted = mix_hex(fg, &bg, 0.31);
    let dim = mix_hex(fg, &bg, 0.50);
    let accent_rgb = accent.get(..7).unwrap_or(accent);

    let mut colors = Map::new();
    colors.insert("background".into(), json!(format!("{bg}{}", alpha_hex(bg_a))));
    colors.insert("surface".into(), json!(format!("{bg}{}", alpha_hex(surface_a))));
    colors.insert("canvas".into(), json!(format!("{bg}00")));
    colors.insert("chrome".into(), json!(format!("{bg}{}", alpha_hex(chrome_a))));
    colors.insert("popover".into(), json!(format!("{bg}{}", alpha_hex(popover_a))));
    colors.insert("raised".into(), json!(format!("{overlay}14")));
    colors.insert("hover".into(), json!(format!("{overlay}14")));
    colors.insert("selected".into(), json!(format!("{overlay}29")));
    colors.insert("border".into(), json!(format!("{overlay}24")));
    colors.insert("input".into(), json!(format!("{overlay}12")));
    colors.insert("foreground".into(), json!(fg));
    colors.insert("muted".into(), json!(muted));
    colors.insert("dim".into(), json!(dim));
    colors.insert("accent".into(), json!(accent));
    colors.insert("accent_foreground".into(), json!(accent_fg));
    colors.insert("solid".into(), json!(solid));
    colors.insert("solid_foreground".into(), json!(solid_fg));
    colors.insert("ring".into(), json!(format!("{accent_rgb}66")));
    colors.insert("selection".into(), json!(selection));
    colors.insert("working".into(), json!(ansi[4]));
    colors.insert("blocked".into(), json!(ansi[1]));
    colors.insert("done".into(), json!(ansi[2]));
    colors.insert("idle".into(), json!(dim));
    colors.insert("unknown".into(), json!(dim));

    let theme = json!({
        "background": bg,
        "foreground": fg,
        "selection": selection,
        "cursor": cursor,
        "ansi": ansi,
        "colors": colors,
    });

    let Ok(mut rendered) = serde_json::to_string_pretty(&theme) else { return };
    rendered.push('\n');

    let dst = crate::mods::app_dir().join("themes/omarchy.json");
    if std::fs::read_to_string(&dst).ok().as_deref() == Some(rendered.as_str()) {
        return;
    }
    if let Some(parent) = dst.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = crate::persist::write_atomic(&dst, rendered.as_bytes());
}

fn read_foot_terminal_bg(path: &Path) -> (Option<String>, f64) {
    let mut bg = None;
    let mut alpha = 1.0;
    let Ok(text) = std::fs::read_to_string(path) else { return (bg, alpha) };
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let (k, v) = (k.trim(), v.trim());
        if k == "background" && v.len() == 6 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
            bg = Some(format!("#{}", v.to_ascii_uppercase()));
        } else if k == "alpha" {
            if let Ok(a) = v.parse::<f64>() {
                alpha = a.clamp(0.0, 1.0);
            }
        }
    }
    (bg, alpha)
}

fn parse_rgb(hex: &str) -> (u8, u8, u8) {
    let h = hex.trim().trim_start_matches('#');
    if h.len() < 6 {
        return (0, 0, 0);
    }
    let r = u8::from_str_radix(&h[0..2], 16).unwrap_or(0);
    let g = u8::from_str_radix(&h[2..4], 16).unwrap_or(0);
    let b = u8::from_str_radix(&h[4..6], 16).unwrap_or(0);
    (r, g, b)
}

fn is_light(hex: &str) -> bool {
    let (r, g, b) = parse_rgb(hex);
    (0.2126 * r as f64 + 0.7152 * g as f64 + 0.0722 * b as f64) / 255.0 > 0.5
}

fn mix_hex(c1: &str, c2: &str, t: f64) -> String {
    let (r1, g1, b1) = parse_rgb(c1);
    let (r2, g2, b2) = parse_rgb(c2);
    let mix = |a: u8, b: u8| ((a as f64 + (b as f64 - a as f64) * t).round().clamp(0.0, 255.0)) as u8;
    format!("#{:02x}{:02x}{:02x}", mix(r1, r2), mix(g1, g2), mix(b1, b2))
}

fn alpha_hex(a: f64) -> String {
    format!("{:02x}", (a.clamp(0.0, 1.0) * 255.0).round() as u8)
}
