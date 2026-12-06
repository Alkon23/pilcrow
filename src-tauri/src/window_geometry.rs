use crate::files::{atomic_write, UserData};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path, sync::Mutex};
use tauri::{Manager, State, WebviewWindow, Window};

const FILE_NAME: &str = "webview/window.json";

#[derive(Clone, Copy, Deserialize, Serialize)]
pub struct Geometry {
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

impl Geometry {
    pub fn load(root: &Path) -> Option<Self> {
        let state: Self = serde_json::from_slice(&fs::read(root.join(FILE_NAME)).ok()?).ok()?;
        (valid_dimension(state.width) && valid_dimension(state.height)).then_some(state)
    }

    pub fn capture(&mut self, window: &Window) {
        if window.is_minimized().ok() != Some(false) {
            return;
        }
        let Ok(maximized) = window.is_maximized() else {
            return;
        };
        self.maximized = maximized;
        if maximized {
            return;
        }
        if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
            let size = size.to_logical::<f64>(scale);
            if valid_dimension(size.width) && valid_dimension(size.height) {
                self.width = size.width;
                self.height = size.height;
            }
        }
    }
}

fn valid_dimension(value: f64) -> bool {
    (1.0..=32768.0).contains(&value)
}

pub struct WindowGeometry(pub Mutex<Geometry>);

pub fn capture_resize(window: &Window, event: &tauri::WindowEvent) {
    if window.label() == "main" && matches!(event, tauri::WindowEvent::Resized(_)) {
        if let Some(state) = window.try_state::<WindowGeometry>() {
            state.0.lock().unwrap().capture(window);
        }
    }
}

#[tauri::command]
pub fn save_window_geometry(
    window: WebviewWindow,
    root: State<'_, UserData>,
    state: State<'_, WindowGeometry>,
) {
    let mut geometry = state.0.lock().unwrap();
    geometry.capture(&window.as_ref().window());
    if let Err(error) = serde_json::to_vec_pretty(&*geometry)
        .map_err(std::io::Error::other)
        .and_then(|bytes| atomic_write(&root.0.join(FILE_NAME), &bytes))
    {
        eprintln!("Could not save window size: {error}");
    }
}
