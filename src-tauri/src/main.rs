#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod file_search;
mod file_watch;
mod files;
mod fonts;
mod git;
#[cfg(windows)]
mod terminal;
mod window_geometry;

use serde::Serialize;
use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager, State, WebviewWindowBuilder};

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum LaunchPath {
    File { path: PathBuf },
    Folder { path: PathBuf },
}

struct LaunchPaths(Mutex<Vec<LaunchPath>>);

fn launch_paths(args: impl Iterator<Item = String>, cwd: PathBuf) -> Vec<LaunchPath> {
    args.skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| cwd.join(arg))
        .filter_map(|path| {
            let metadata = path.metadata().ok()?;
            if metadata.is_file() {
                Some(LaunchPath::File { path })
            } else if metadata.is_dir() {
                Some(LaunchPath::Folder { path })
            } else {
                None
            }
        })
        .collect()
}

#[tauri::command]
fn take_launch_paths(pending: State<'_, LaunchPaths>) -> Vec<LaunchPath> {
    std::mem::take(&mut *pending.0.lock().unwrap())
}

#[tauri::command]
fn updates_configured(app: tauri::AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|endpoints| !endpoints.is_empty())
}

#[cfg(not(windows))]
#[tauri::command]
fn start_terminal() -> Result<(), String> {
    Err("Command Prompt requires Windows.".into())
}

fn main() {
    let initial_paths = launch_paths(
        std::env::args(),
        std::env::current_dir().unwrap_or_default(),
    );
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default()
        .manage(LaunchPaths(Mutex::new(initial_paths)))
        .manage(file_watch::FileWatch::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let pending = app.state::<LaunchPaths>();
            pending
                .0
                .lock()
                .unwrap()
                .extend(launch_paths(args.into_iter(), cwd.into()));
            let _ = app.emit("launch-paths", ());
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        );
    #[cfg(windows)]
    {
        builder = builder
            .manage(terminal::Terminals::default())
            .on_window_event(|window, event| {
                if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                    window.state::<terminal::Terminals>().close_all();
                }
            });
    }
    if context.config().plugins.0.contains_key("updater") {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder
        .on_window_event(window_geometry::capture_resize)
        .setup(|app| {
            let home = match std::env::var_os("USERPROFILE").filter(|path| !path.is_empty()) {
                Some(path) => PathBuf::from(path),
                None => app.path().home_dir()?,
            };
            let root = home.join(".pilcrow");
            let profile = root.join("webview");
            std::fs::create_dir_all(&profile)?;
            let mut config = app.config().app.windows[0].clone();
            let geometry =
                window_geometry::Geometry::load(&root).unwrap_or(window_geometry::Geometry {
                    width: config.width,
                    height: config.height,
                    maximized: config.maximized,
                });
            config.width = geometry.width.max(config.min_width.unwrap_or(1.0));
            config.height = geometry.height.max(config.min_height.unwrap_or(1.0));
            config.maximized = geometry.maximized;
            app.manage(window_geometry::WindowGeometry(Mutex::new(geometry)));
            app.manage(files::UserData(root));
            WebviewWindowBuilder::from_config(app.handle(), &config)?
                .data_directory(profile)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            git::git_scan,
            git::git_line_bases,
            git::git_action,
            git::git_open_in_browser,
            files::load_workspace,
            files::save_workspace,
            fonts::list_system_fonts,
            files::validate_draft_folder,
            files::draft,
            files::recovery,
            files::resolve_folder,
            files::resolve_file_folder,
            files::list_folder,
            file_search::scan_files,
            file_search::cancel_scan,
            files::create_folder_item,
            files::rename_folder_item,
            files::show_in_file_explorer,
            files::trash_folder_item,
            files::open_image,
            files::open_text,
            files::refresh_text,
            file_watch::watch_files,
            #[cfg(windows)]
            terminal::start_terminal,
            #[cfg(not(windows))]
            start_terminal,
            #[cfg(windows)]
            terminal::write_terminal,
            #[cfg(windows)]
            terminal::resize_terminal,
            #[cfg(windows)]
            terminal::read_terminals,
            #[cfg(windows)]
            terminal::close_terminal,
            files::inspect_text,
            files::save_text,
            take_launch_paths,
            updates_configured,
            window_geometry::save_window_geometry,
        ])
        .run(context)
        .expect("could not run pilcrow");
}
