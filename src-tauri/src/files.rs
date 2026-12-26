use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;

const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub struct UserData(pub PathBuf);

fn message(action: &str, path: &Path, error: impl std::fmt::Display) -> String {
    format!("{action} {}: {error}", path.display())
}

fn temporary_path(parent: &Path) -> PathBuf {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(
        ".pilcrow-{}-{time}-{sequence}.tmp",
        std::process::id()
    ))
}

fn stage_write(path: &Path, content: &[u8]) -> io::Result<PathBuf> {
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected a file with a parent folder",
        )
    })?;
    let temp = temporary_path(parent);
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)?;
    let written = file.write_all(content).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    Ok(temp)
}

fn replace_with(temp: &Path, destination: &Path) -> io::Result<()> {
    let replaced = fs::rename(temp, destination);
    if replaced.is_err() {
        let _ = fs::remove_file(temp);
    }
    replaced
}

// Keep the previous file available until all bytes of the replacement are on disk.
pub(crate) fn atomic_write(path: &Path, content: &[u8]) -> io::Result<()> {
    let temp = stage_write(path, content)?;
    replace_with(&temp, path)
}

fn write_json(path: &Path, data: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(data).map_err(|error| error.to_string())?;
    atomic_write(path, &bytes).map_err(|error| message("Could not save", path, error))
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceFile {
    Config,
    Theme,
    Session,
    Shortcuts,
    Recent,
}

impl WorkspaceFile {
    fn name(self) -> &'static str {
        match self {
            Self::Config => "config.json",
            Self::Theme => "theme.json",
            Self::Session => "session.json",
            Self::Shortcuts => "shortcuts.json",
            Self::Recent => "recent.json",
        }
    }
}

fn read_state(
    root: &Path,
    kind: WorkspaceFile,
    fallback: Value,
    notices: &mut Vec<String>,
) -> Value {
    let path = root.join(kind.name());
    match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(data) => data,
            Err(error) => {
                let backup = temporary_path(root).with_extension("broken.json");
                match fs::rename(&path, &backup) {
                    Ok(()) => notices.push(format!(
                        "{} was invalid; a copy was kept at {}.",
                        kind.name(),
                        backup.display()
                    )),
                    Err(rename_error) => {
                        notices.push(message("Could not back up", &path, rename_error));
                        return Value::Null;
                    }
                }
                log_load_error(&path, &error);
                fallback
            }
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => fallback,
        Err(error) => {
            notices.push(message("Could not read", &path, error));
            Value::Null
        }
    }
}

fn log_load_error(path: &Path, error: &serde_json::Error) {
    eprintln!("{}", message("Could not parse", path, error));
}

#[tauri::command]
pub fn load_workspace(root: State<'_, UserData>) -> Result<Value, String> {
    fs::create_dir_all(&root.0).map_err(|error| message("Could not create", &root.0, error))?;
    let mut notices = Vec::new();
    let config = read_state(
        &root.0,
        WorkspaceFile::Config,
        json!({"version": 1, "autoUpdate": true, "autoSave": false, "draftFolder": "drafts"}),
        &mut notices,
    );
    let theme = read_state(
        &root.0,
        WorkspaceFile::Theme,
        json!({"version": 1}),
        &mut notices,
    );
    let session = read_state(
        &root.0,
        WorkspaceFile::Session,
        json!({"version": 1, "tabs": [], "activeId": null}),
        &mut notices,
    );
    let shortcuts = read_state(
        &root.0,
        WorkspaceFile::Shortcuts,
        json!({"version": 1, "bindings": {}}),
        &mut notices,
    );
    let recent = read_state(
        &root.0,
        WorkspaceFile::Recent,
        json!({"version": 1, "paths": []}),
        &mut notices,
    );
    Ok(
        json!({ "config": config, "theme": theme, "session": session, "shortcuts": shortcuts, "recent": recent, "notices": notices }),
    )
}

#[tauri::command]
pub fn save_workspace(
    root: State<'_, UserData>,
    kind: WorkspaceFile,
    data: Value,
) -> Result<(), String> {
    write_json(&root.0.join(kind.name()), &data)
}

fn record_path(root: &Path, folder: &str, id: &str, extension: &str) -> Result<PathBuf, String> {
    let relative = Path::new(folder);
    if folder.is_empty()
        || folder.contains(':')
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        || relative.components().next().is_none()
    {
        return Err(
            "Choose a folder relative to ~/.pilcrow, such as drafts or work/drafts.".into(),
        );
    }
    if id.len() != 36
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("Invalid document ID.".into());
    }
    let directory = root.join(relative);
    let canonical_root = root
        .canonicalize()
        .map_err(|error| message("Could not open", root, error))?;
    // Validate each component before creating its children, including junctions.
    let mut current = canonical_root.clone();
    for part in relative.components() {
        current.push(part);
        match fs::create_dir(&current) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(message("Could not create", &directory, error)),
        }
        current = current
            .canonicalize()
            .map_err(|error| message("Could not open", &directory, error))?;
        if !current.starts_with(&canonical_root) || current == canonical_root {
            return Err("The draft folder must stay inside ~/.pilcrow.".into());
        }
    }
    Ok(current.join(format!("{id}.{extension}")))
}

#[tauri::command]
pub fn validate_draft_folder(root: State<'_, UserData>, folder: &str) -> Result<(), String> {
    draft_path(&root.0, folder, "00000000-0000-0000-0000-000000000000").map(|_| ())
}

fn draft_path(root: &Path, folder: &str, id: &str) -> Result<PathBuf, String> {
    let first = Path::new(folder)
        .components()
        .next()
        .map(|part| part.as_os_str().to_string_lossy().to_ascii_lowercase());
    if matches!(
        first.as_deref(),
        Some("config.json" | "session.json" | "theme.json" | "recovery" | "webview")
    ) {
        return Err("Choose a folder other than a reserved pilcrow data path.".into());
    }
    record_path(root, folder, id, "txt")
}

#[tauri::command]
pub fn draft(
    root: State<'_, UserData>,
    folder: &str,
    id: &str,
    operation: &str,
    text: Option<&str>,
) -> Result<Option<String>, String> {
    let path = draft_path(&root.0, folder, id)?;
    match operation {
        "read" => fs::read_to_string(&path)
            .map(Some)
            .map_err(|error| message("Could not read draft", &path, error)),
        "write" => {
            atomic_write(&path, text.unwrap_or_default().as_bytes())
                .map_err(|error| message("Could not save draft", &path, error))?;
            Ok(None)
        }
        "delete" => remove_record(&path).map(|_| None),
        _ => Err("Invalid draft operation.".into()),
    }
}

#[tauri::command]
pub fn recovery(
    root: State<'_, UserData>,
    id: &str,
    operation: &str,
    data: Option<Value>,
) -> Result<Option<Value>, String> {
    if operation == "read" && !root.0.join("recovery").exists() {
        return Ok(None);
    }
    let path = record_path(&root.0, "recovery", id, "json")?;
    match operation {
        "read" => match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|error| message("Could not read recovery copy", &path, error)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(message("Could not read recovery copy", &path, error)),
        },
        "write" => write_json(&path, &data.ok_or("Missing recovery data.")?).map(|_| None),
        "delete" => remove_record(&path).map(|_| None),
        _ => Err("Invalid recovery operation.".into()),
    }
}

fn remove_record(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(message("Could not remove", path, error)),
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum LineEnding {
    Lf,
    Crlf,
    Cr,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFormat {
    encoding: Encoding,
    line_ending: LineEnding,
}

#[derive(Serialize)]
pub struct OpenedText {
    path: String,
    text: String,
    format: TextFormat,
    fingerprint: String,
}

fn read_bytes(path: &Path) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the file exceeds 64 MiB",
        ));
    }
    Ok(bytes)
}

fn fingerprint(bytes: &[u8]) -> String {
    // FNV-1a is stable across builds; this detects outside edits, not tampering.
    let hash = bytes.iter().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    });
    format!("{:x}:{hash:016x}", bytes.len())
}

fn decode(bytes: &[u8]) -> Result<(String, TextFormat), &'static str> {
    let (text, encoding) = if let Some(body) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        (
            std::str::from_utf8(body)
                .map_err(|_| "invalid UTF-8")?
                .to_owned(),
            Encoding::Utf8Bom,
        )
    } else if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes[0] == 0xff;
        if bytes.len() % 2 != 0 {
            return Err("incomplete UTF-16 code unit");
        }
        let words = bytes[2..]
            .chunks_exact(2)
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect::<Vec<_>>();
        let encoding = if little_endian {
            Encoding::Utf16Le
        } else {
            Encoding::Utf16Be
        };
        (
            String::from_utf16(&words).map_err(|_| "invalid UTF-16")?,
            encoding,
        )
    } else {
        (
            std::str::from_utf8(bytes)
                .map_err(|_| "unsupported text encoding")?
                .to_owned(),
            Encoding::Utf8,
        )
    };
    if text.contains('\0') {
        return Err("the file contains binary data");
    }
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    let cr = text.matches('\r').count() - crlf;
    let line_ending = if crlf > 0 && crlf >= lf && crlf >= cr {
        LineEnding::Crlf
    } else if cr > lf {
        LineEnding::Cr
    } else {
        LineEnding::Lf
    };
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    Ok((
        text,
        TextFormat {
            encoding,
            line_ending,
        },
    ))
}

fn encode(text: &str, format: TextFormat) -> Vec<u8> {
    let text = match format.line_ending {
        LineEnding::Lf => std::borrow::Cow::Borrowed(text),
        LineEnding::Crlf => text.replace('\n', "\r\n").into(),
        LineEnding::Cr => text.replace('\n', "\r").into(),
    };
    match format.encoding {
        Encoding::Utf8 => text.into_owned().into_bytes(),
        Encoding::Utf8Bom => [b"\xef\xbb\xbf", text.as_bytes()].concat(),
        Encoding::Utf16Le => [0xff, 0xfe]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect(),
        Encoding::Utf16Be => [0xfe, 0xff]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_be_bytes))
            .collect(),
    }
}

#[derive(Serialize)]
pub struct FolderEntry {
    name: String,
    path: PathBuf,
    folder: bool,
}

#[derive(Serialize)]
pub struct FolderListing {
    path: PathBuf,
    entries: Vec<FolderEntry>,
}

fn folder_path(path: &Path) -> io::Result<PathBuf> {
    let resolved = path.canonicalize()?;
    if !resolved.metadata()?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotADirectory,
            "expected a folder",
        ));
    }
    Ok(resolved)
}

#[tauri::command]
pub async fn resolve_folder(path: PathBuf) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || {
        folder_path(&path).map_err(|error| message("Could not open folder", &path, error))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn is_git_worktree(folder: &Path) -> bool {
    let marker = folder.join(".git");
    if marker.is_dir() {
        return marker.join("HEAD").is_file();
    }
    if !marker.is_file() {
        return false;
    }

    // Linked worktrees and submodules store the metadata directory in a gitfile.
    let mut gitfile = String::new();
    if fs::File::open(marker)
        .and_then(|file| file.take(8192).read_to_string(&mut gitfile))
        .is_err()
    {
        return false;
    }
    gitfile
        .strip_prefix("gitdir: ")
        .map(|target| target.trim_end_matches(['\r', '\n']))
        .filter(|target| !target.is_empty())
        .is_some_and(|target| folder.join(target).join("HEAD").is_file())
}

#[derive(Serialize)]
pub struct FileFolder {
    folder: PathBuf,
    path: PathBuf,
}

#[tauri::command]
pub async fn resolve_file_folder(path: PathBuf) -> Result<FileFolder, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let parent = path
            .parent()
            .ok_or_else(|| format!("Could not find the parent folder of {}.", path.display()))?;
        let name = path
            .file_name()
            .ok_or_else(|| format!("Expected a file path: {}.", path.display()))?;
        let parent =
            folder_path(parent).map_err(|error| message("Could not open folder", parent, error))?;
        let folder = parent
            .ancestors()
            .find(|folder| is_git_worktree(folder))
            .unwrap_or(&parent)
            .to_path_buf();
        Ok(FileFolder {
            folder,
            path: parent.join(name),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_folder(path: &Path) -> io::Result<FolderListing> {
    let resolved = folder_path(path)?;
    let mut entries = Vec::new();
    for entry in path.read_dir()? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let entry_path = entry.path();
        entries.push(FolderEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            folder: kind.is_dir() || (kind.is_symlink() && entry_path.is_dir()),
            path: entry_path,
        });
    }
    Ok(FolderListing {
        path: resolved,
        entries,
    })
}

#[tauri::command]
pub async fn list_folder(path: PathBuf) -> Result<FolderListing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_folder(&path).map_err(|error| message("Could not list folder", &path, error))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn check_folder_destination(path: &Path, root: &Path, user_data: &Path) -> Result<(), String> {
    let managed = user_data
        .canonicalize()
        .map_err(|error| message("Could not check", user_data, error))?;
    if !path.starts_with(root) || path.starts_with(&managed) || managed.starts_with(path) {
        return Err(
            "This location is outside the open folder or contains Pilcrow's app data.".into(),
        );
    }
    Ok(())
}

#[derive(Serialize)]
pub struct CreatedFolderItem {
    path: PathBuf,
    parent: PathBuf,
}

fn check_folder_item_name(name: &str) -> Result<(), String> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    if name.trim().is_empty()
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || r#"<>:"/\|?*"#.contains(ch))
        || device
    {
        return Err("Enter a valid file or folder name without a path.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn create_folder_item(
    user_data: State<'_, UserData>,
    root: PathBuf,
    parent: PathBuf,
    name: String,
    folder: bool,
) -> Result<CreatedFolderItem, String> {
    let user_data = user_data.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        check_folder_item_name(&name)?;
        let root =
            folder_path(&root).map_err(|error| message("Could not open folder", &root, error))?;
        let parent = folder_path(&parent)
            .map_err(|error| message("Could not open folder", &parent, error))?;
        let path = parent.join(name);
        check_folder_destination(&path, &root, &user_data)?;
        if folder {
            fs::create_dir(&path)
        } else {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map(drop)
        }
        .map_err(|error| message("Could not create", &path, error))?;
        Ok(CreatedFolderItem { path, parent })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
pub struct RenameRecovery {
    id: String,
    path: PathBuf,
}

fn stage_rename_recovery(
    user_data: &Path,
    tabs: &[RenameRecovery],
    from: &Path,
    to: &Path,
) -> Result<(), String> {
    let display_from = shell_path(from);
    for tab in tabs {
        let record = record_path(user_data, "recovery", &tab.id, "json")?;
        let bytes = match fs::read(&record) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(message("Could not read recovery copy", &record, error)),
        };
        let mut copy: Value = serde_json::from_slice(&bytes)
            .map_err(|error| message("Could not read recovery copy", &record, error))?;
        let normalized = tab.path.canonicalize().unwrap_or_else(|_| tab.path.clone());
        let matches_tab = ["path", "renamedPath"]
            .into_iter()
            .filter_map(|key| copy.get(key).and_then(Value::as_str).map(Path::new))
            .any(|path| {
                path == tab.path || path.canonicalize().is_ok_and(|path| path == normalized)
            });
        if !matches_tab {
            continue;
        }
        let suffix = tab
            .path
            .strip_prefix(from)
            .or_else(|_| tab.path.strip_prefix(&display_from))
            .or_else(|_| normalized.strip_prefix(from))
            .map_err(|error| message("Could not relocate recovery copy for", &tab.path, error))?;
        // Either session path can still recover the edits if the rename is interrupted.
        let renamed = if suffix.as_os_str().is_empty() {
            to.to_owned()
        } else {
            to.join(suffix)
        };
        copy["path"] = json!(tab.path);
        copy["renamedPath"] = json!(renamed);
        write_json(&record, &copy)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn rename_folder_item(
    app: tauri::AppHandle,
    user_data: State<'_, UserData>,
    root: PathBuf,
    path: PathBuf,
    folder: bool,
    name: String,
    recovery_tabs: Vec<RenameRecovery>,
) -> Result<CreatedFolderItem, String> {
    let user_data = user_data.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        check_folder_item_name(&name)?;
        let root =
            folder_path(&root).map_err(|error| message("Could not open folder", &root, error))?;
        let parent = path
            .parent()
            .ok_or("A filesystem root cannot be renamed.")?;
        let parent =
            folder_path(parent).map_err(|error| message("Could not open folder", parent, error))?;
        let from = parent.join(
            path.file_name()
                .ok_or("A filesystem root cannot be renamed.")?,
        );
        let metadata = from
            .symlink_metadata()
            .map_err(|error| message("Could not inspect", &from, error))?;
        let resolved = from
            .canonicalize()
            .map_err(|error| message("Could not inspect", &from, error))?;
        check_folder_destination(&resolved, &root, &user_data)?;
        if path != from
            || resolved != from
            || metadata.file_type().is_symlink()
            || metadata.is_dir() != folder
        {
            return Err(
                "The item is a link or has changed on disk. Reopen the folder before trying again."
                    .into(),
            );
        }
        let to = parent.join(name);
        check_folder_destination(&to, if from == root { &parent } else { &root }, &user_data)?;
        if from != to {
            stage_rename_recovery(&user_data, &recovery_tabs, &from, &to)?;
            if folder {
                app.state::<crate::file_watch::FileWatch>()
                    .release_under(&from)
                    .map_err(|error| message("Could not release file watches in", &from, error))?;
            }
            rename_without_replacing(&from, &to)
                .map_err(|error| message("Could not rename", &from, error))?;
        }
        Ok(CreatedFolderItem { path: to, parent })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn rename_without_replacing(from: &Path, to: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

    let from: Vec<_> = from.as_os_str().encode_wide().chain([0]).collect();
    let to: Vec<_> = to.as_os_str().encode_wide().chain([0]).collect();
    // Neither destination replacement nor cross-volume copies are allowed.
    unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVE_FILE_FLAGS(0),
        )
    }
    .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
fn rename_without_replacing(_from: &Path, _to: &Path) -> Result<(), String> {
    Err("Renaming items is available on Windows.".into())
}

#[tauri::command]
pub async fn show_in_file_explorer(app: tauri::AppHandle, path: PathBuf) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let metadata = path
            .metadata()
            .map_err(|error| message("Could not inspect", &path, error))?;
        let opener = app.opener();
        let result = if metadata.is_dir() {
            let shell_path = shell_path(&path);
            let path = shell_path
                .to_str()
                .ok_or("The folder path is not valid Unicode.")?;
            opener.open_path(path, None::<&str>)
        } else {
            opener.reveal_item_in_dir(&path)
        };
        result.map_err(|error| message("Could not open File Explorer for", &path, error))
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn shell_path(path: &Path) -> PathBuf {
    if let Some(path) = path.to_str() {
        if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(local) = path.strip_prefix(r"\\?\") {
            return PathBuf::from(local);
        }
    }
    path.to_owned()
}

#[derive(Deserialize)]
pub struct OpenFolderFile {
    id: String,
    path: PathBuf,
    dirty: bool,
}

#[derive(Serialize)]
pub struct TrashedFolderItem {
    path: PathBuf,
    parent: PathBuf,
    affected: Vec<PathBuf>,
}

#[tauri::command]
pub async fn trash_folder_item(
    user_data: State<'_, UserData>,
    root: PathBuf,
    path: PathBuf,
    folder: bool,
    files: Vec<OpenFolderFile>,
) -> Result<TrashedFolderItem, String> {
    let user_data = user_data.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            folder_path(&root).map_err(|error| message("Could not open folder", &root, error))?;
        let parent = path
            .parent()
            .ok_or("A filesystem root cannot be deleted.")?;
        let parent =
            folder_path(parent).map_err(|error| message("Could not open folder", parent, error))?;
        let name = path
            .file_name()
            .ok_or("A filesystem root cannot be deleted.")?;
        let target = parent.join(name);
        let metadata = target
            .symlink_metadata()
            .map_err(|error| message("Could not inspect", &target, error))?;
        let resolved = target
            .canonicalize()
            .map_err(|error| message("Could not inspect", &target, error))?;
        check_folder_destination(&resolved, &root, &user_data)?;
        if resolved != target || metadata.file_type().is_symlink() || metadata.is_dir() != folder {
            return Err(
                "The item is a link or has changed on disk. Reopen the folder before trying again."
                    .into(),
            );
        }
        let covers =
            |candidate: &Path| candidate == target || (folder && candidate.starts_with(&target));
        let mut affected = Vec::new();
        for file in files {
            if covers(&file.path) || file.path.canonicalize().is_ok_and(|path| covers(&path)) {
                let pending = record_path(&user_data, "recovery", &file.id, "json")?;
                let has_recovery = match pending.symlink_metadata() {
                    Ok(_) => true,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => false,
                    Err(error) => {
                        return Err(message(
                            "Could not check the recovery copy for",
                            &file.path,
                            error,
                        ))
                    }
                };
                if file.dirty || has_recovery {
                    return Err(message(
                        "Open the tab and save unsaved edits elsewhere before deleting",
                        &file.path,
                        "unsaved edits",
                    ));
                }
                affected.push(file.path);
            }
        }
        recycle(&target)
            .map_err(|error| message("Could not move to the Recycle Bin", &target, error))?;
        match target.symlink_metadata() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(message("Could not verify deletion of", &target, error)),
            Ok(_) => {
                return Err(message(
                    "Could not verify deletion of",
                    &target,
                    "the item still exists",
                ))
            }
        }
        Ok(TrashedFolderItem {
            path: target,
            parent,
            affected,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
pub(crate) fn recycle(path: &Path) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::{
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
        UI::Shell::{
            FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName,
            FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_NO_CONNECTED_ELEMENTS, FOF_NO_UI,
        },
    };

    let path = path
        .to_str()
        .ok_or("The Recycle Bin needs a valid Windows path.")?;
    let path = path
        .strip_prefix(r"\\?\")
        .filter(|path| path.as_bytes().get(1) == Some(&b':'))
        .ok_or("The Recycle Bin is available only for supported local drives.")?;
    // Shell parsing normalizes dots and spaces that verbatim Windows paths preserve.
    if path.split('\\').any(|part| part.ends_with(['.', ' '])) {
        return Err("The Recycle Bin cannot safely open this path.".into());
    }
    let path = HSTRING::from(path);
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|error| error.to_string())?;
        let result = (|| -> windows::core::Result<bool> {
            let operation: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None)?;
            operation.SetOperationFlags(
                FOF_NO_UI | FOF_NO_CONNECTED_ELEMENTS | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE,
            )?;
            operation.DeleteItem(&item, None)?;
            operation.PerformOperations()?;
            Ok(operation.GetAnyOperationsAborted()?.as_bool())
        })();
        CoUninitialize();
        match result {
            Ok(false) => Ok(()),
            Ok(true) => Err("Windows did not recycle the item.".into()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn recycle(_path: &Path) -> Result<(), String> {
    Err("Moving items to the Recycle Bin is available on Windows.".into())
}

#[tauri::command]
pub async fn open_image(path: PathBuf) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes =
            read_bytes(&path).map_err(|error| message("Could not open image", &path, error))?;
        let supported = bytes.starts_with(b"\x89PNG\r\n\x1a\n")
            || bytes.starts_with(b"\xff\xd8\xff")
            || bytes.starts_with(b"GIF87a")
            || bytes.starts_with(b"GIF89a")
            || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"));
        if !supported {
            return Err(message(
                "Could not open image",
                &path,
                "expected a PNG, JPEG, GIF, or WebP image",
            ));
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn open_text(path: PathBuf) -> Result<OpenedText, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, fingerprint) = read_snapshot(&path)?;
        open_snapshot(path, bytes, fingerprint)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn refresh_text(
    path: PathBuf,
    expected: Option<String>,
) -> Result<Option<OpenedText>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, fingerprint) = read_snapshot(&path)?;
        if expected.as_deref() == Some(fingerprint.as_str()) {
            return Ok(None);
        }
        open_snapshot(path, bytes, fingerprint).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_snapshot(path: &Path) -> Result<(Vec<u8>, String), String> {
    let bytes = read_bytes(path).map_err(|error| message("Could not open", path, error))?;
    let fingerprint = fingerprint(&bytes);
    Ok((bytes, fingerprint))
}

fn open_snapshot(path: PathBuf, bytes: Vec<u8>, fingerprint: String) -> Result<OpenedText, String> {
    let (text, format) = decode(&bytes).map_err(|error| message("Could not open", &path, error))?;
    Ok(OpenedText {
        path: path.to_string_lossy().into_owned(),
        text,
        format,
        fingerprint,
    })
}

fn current_fingerprint(path: &Path) -> Result<Option<String>, String> {
    match read_bytes(path) {
        Ok(bytes) => Ok(Some(fingerprint(&bytes))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(message("Could not check", path, error)),
    }
}

#[tauri::command]
pub async fn inspect_text(path: PathBuf) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || current_fingerprint(&path))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum WriteResult {
    Saved { fingerprint: String },
    Changed,
}

#[tauri::command]
pub async fn save_text(
    root: State<'_, UserData>,
    path: PathBuf,
    text: String,
    format: TextFormat,
    expected: Option<String>,
) -> Result<WriteResult, String> {
    let root = root.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let destination = if path.exists() {
            path.canonicalize()
                .map_err(|error| message("Could not open", &path, error))?
        } else {
            let parent = path.parent().ok_or("Choose a destination folder.")?;
            let filename = path.file_name().ok_or("Choose a filename.")?;
            parent
                .canonicalize()
                .map_err(|error| message("Could not open", parent, error))?
                .join(filename)
        };
        let canonical_root = root
            .canonicalize()
            .map_err(|error| message("Could not open", &root, error))?;
        if destination.starts_with(&canonical_root) {
            return Err(
                "Choose a destination outside ~/.pilcrow, which is reserved for app data.".into(),
            );
        }
        let bytes = encode(&text, format);
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(message(
                "Could not save",
                &path,
                "the file would exceed 64 MiB",
            ));
        }
        let temp = stage_write(&destination, &bytes)
            .map_err(|error| message("Could not save", &path, error))?;
        // Check the original after staging, so edits made while writing the
        // replacement are also detected.
        match current_fingerprint(&destination) {
            Ok(actual) if actual == expected => {}
            other => {
                let _ = fs::remove_file(&temp);
                return other.map(|_| WriteResult::Changed);
            }
        }
        replace_with(&temp, &destination)
            .map_err(|error| message("Could not save", &path, error))?;
        Ok(WriteResult::Saved {
            fingerprint: fingerprint(&bytes),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}
