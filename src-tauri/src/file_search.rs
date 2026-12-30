use ignore::{Walk, WalkBuilder};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::ipc::Channel;

// Pilcrow has a single window and scans one workspace root at a time.
static GENERATION: AtomicUsize = AtomicUsize::new(0);

#[tauri::command]
pub fn cancel_scan() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

fn workspace_files(root: &std::path::Path) -> Walk {
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | "dist")
                )
        })
        .build()
}

#[tauri::command]
pub async fn scan_files(
    root: PathBuf,
    batch: Channel<Vec<PathBuf>>,
    limit: usize,
) -> Result<(usize, bool), String> {
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let mut paths = Vec::new();
        let mut count = 0;
        let mut limited = false;
        for result in workspace_files(&root) {
            if GENERATION.load(Ordering::Relaxed) != generation {
                return Ok((0, false));
            }
            let entry = match result {
                Ok(entry) => entry,
                Err(error) if error.depth() == Some(0) => return Err(error.to_string()),
                Err(_) => continue,
            };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                continue;
            }
            if count == limit {
                limited = true;
                break;
            }
            paths.push(entry.into_path());
            count += 1;
            if paths.len() == 512 {
                batch
                    .send(std::mem::take(&mut paths))
                    .map_err(|error| error.to_string())?;
            }
        }
        if !paths.is_empty() {
            batch.send(paths).map_err(|error| error.to_string())?;
        }
        Ok((count, limited))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn respects_nested_gitignore_and_skips_generated_folders() {
        let root = std::env::temp_dir().join(format!("pilcrow-search-{}", std::process::id()));
        for name in [
            "src/keep.ts",
            "src/skip.ts",
            "node_modules/pkg/index.ts",
            "target/cache.bin",
            "dist/app.js",
            ".git/config",
        ] {
            let file = root.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        }
        std::fs::write(root.join("src/.gitignore"), "skip.ts\n").unwrap();
        let files: Vec<_> = workspace_files(&root)
            .map(Result::unwrap)
            .filter(|entry| entry.file_type().unwrap().is_file())
            .map(|entry| entry.into_path())
            .collect();
        std::fs::remove_dir_all(&root).unwrap();
        assert!(files.contains(&root.join("src/keep.ts")));
        assert_eq!(files.len(), 2);
    }
}
