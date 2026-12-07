#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod file_watch;
mod files;
mod window_geometry;

use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager, State, WebviewWindowBuilder};

struct LaunchFiles(Mutex<Vec<PathBuf>>);

fn launch_paths(args: impl Iterator<Item = String>, cwd: PathBuf) -> Vec<PathBuf> {
    args.skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| cwd.join(arg))
        .filter(|path| path.is_file())
        .collect()
}

#[tauri::command]
fn take_launch_files(pending: State<'_, LaunchFiles>) -> Vec<PathBuf> {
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

fn main() {
    let initial_files = launch_paths(
        std::env::args(),
        std::env::current_dir().unwrap_or_default(),
    );
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default()
        .manage(LaunchFiles(Mutex::new(initial_files)))
        .manage(file_watch::FileWatch::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let pending = app.state::<LaunchFiles>();
            pending
                .0
                .lock()
                .unwrap()
                .extend(launch_paths(args.into_iter(), cwd.into()));
            let _ = app.emit("launch-files", ());
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        );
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
            files::load_workspace,
            files::save_workspace,
            files::validate_draft_folder,
            files::draft,
            files::recovery,
            files::open_text,
            files::refresh_text,
            file_watch::watch_files,
            files::inspect_text,
            files::save_text,
            take_launch_files,
            updates_configured,
            window_geometry::save_window_geometry,
        ])
        .run(context)
        .expect("could not run pilcrow");
}
