use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Emitter, Manager};

struct WatcherState {
    watcher: RecommendedWatcher,
    directories: HashSet<PathBuf>,
}

#[derive(Default)]
pub struct FileWatch(Mutex<Option<WatcherState>>);

impl FileWatch {
    pub fn release_under(&self, folder: &Path) -> notify::Result<()> {
        let mut state = self.0.lock().unwrap();
        let Some(state) = state.as_mut() else {
            return Ok(());
        };
        let directories: Vec<_> = state
            .directories
            .iter()
            .filter(|directory| {
                directory.starts_with(folder)
                    || directory
                        .canonicalize()
                        .is_ok_and(|directory| directory.starts_with(folder))
            })
            .cloned()
            .collect();
        for directory in &directories {
            state.watcher.unwatch(directory)?;
            state.directories.remove(directory);
        }
        #[cfg(windows)]
        if !directories.is_empty() {
            // Windows queues unwatch. Wait for the watcher thread to process it before moving the folder.
            state.watcher.configure(notify::Config::default())?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn watch_files(app: AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let directories: HashSet<_> = paths
            .iter()
            .filter_map(|path| path.parent().map(PathBuf::from))
            .collect();
        let state = app.state::<FileWatch>();
        let mut state = state.0.lock().unwrap();
        if directories.is_empty() {
            *state = None;
            return Ok(());
        }
        if state.is_none() {
            let app = app.clone();
            let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
                let paths = match result {
                    Ok(event) if event.need_rescan() || event.paths.is_empty() => None,
                    Ok(event) if event.kind.is_access() => return,
                    Ok(event) => Some(event.paths),
                    Err(_) => None,
                };
                let _ = app.emit("disk-files-changed", paths);
            })
            .map_err(|error| error.to_string())?;
            *state = Some(WatcherState {
                watcher,
                directories: HashSet::new(),
            });
        }
        let state = state.as_mut().unwrap();
        for directory in state.directories.difference(&directories) {
            let _ = state.watcher.unwatch(directory);
        }
        state
            .directories
            .retain(|directory| directories.contains(directory));
        // Watch parent directories so replacing a file with a rename keeps the watch alive.
        for directory in directories
            .difference(&state.directories)
            .cloned()
            .collect::<Vec<_>>()
        {
            match state.watcher.watch(&directory, RecursiveMode::NonRecursive) {
                Ok(()) => {
                    state.directories.insert(directory);
                }
                Err(error) => eprintln!("Could not watch {}: {error}", directory.display()),
            }
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}
