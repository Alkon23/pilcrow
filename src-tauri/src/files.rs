use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::State;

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
