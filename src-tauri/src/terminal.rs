use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Condvar, Mutex, MutexGuard},
    thread,
};
use tauri::{Manager, State, WebviewWindow};
use windows::Win32::{
    Foundation::HANDLE,
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
};

const SESSION_LIMIT: usize = 16;
const OUTPUT_LIMIT: usize = 64 * 1024;
const INPUT_QUEUE_LIMIT: usize = 64;

#[derive(Default)]
pub struct Terminals(Mutex<HashMap<String, Session>>);

impl Terminals {
    pub fn close_all(&self) {
        self.0.lock().unwrap().clear();
    }

    fn sessions(
        &self,
        window: &WebviewWindow,
    ) -> Result<MutexGuard<'_, HashMap<String, Session>>, String> {
        if window.label() != "main" {
            return Err("The terminal is only available in the editor window.".into());
        }
        Ok(self.0.lock().unwrap())
    }
}

#[derive(Default)]
struct PendingOutput {
    data: Vec<u8>,
    closed: bool,
    finished: bool,
    exit: Option<String>,
}

#[derive(Default)]
struct Output {
    pending: Mutex<PendingOutput>,
    drained: Condvar,
}

impl Output {
    fn read_from(&self, mut reader: impl Read) {
        let mut buffer = [0; 8192];
        loop {
            let count = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            // Backpressure keeps the VT stream intact. Keep draining after a tab
            // closes so ClosePseudoConsole can finish on older Windows builds.
            let mut pending = self
                .drained
                .wait_while(self.pending.lock().unwrap(), |pending| {
                    !pending.closed && pending.data.len() + count > OUTPUT_LIMIT
                })
                .unwrap();
            if !pending.closed {
                pending.data.extend_from_slice(&buffer[..count]);
            }
        }
        self.pending.lock().unwrap().finished = true;
    }
}

type Job = Arc<Mutex<Option<OwnedHandle>>>;
type Console = Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>;

struct Session {
    job: Job,
    console: Console,
    input: mpsc::SyncSender<Vec<u8>>,
    output: Arc<Output>,
}

impl Session {
    fn start(cwd: &Path, size: PtySize) -> Result<Self, String> {
        let windows = std::env::var_os("SystemRoot").ok_or("SystemRoot is not set.")?;
        let mut command =
            CommandBuilder::new(PathBuf::from(windows).join("System32").join("cmd.exe"));
        command.arg("/d");
        command.cwd(cwd);

        let job = create_job().map_err(|error| error.to_string())?;
        let pair = native_pty_system()
            .openpty(size)
            .map_err(|error| error.to_string())?;
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|error| error.to_string())?;
        let (input, commands) = mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE_LIMIT);
        let output = Arc::new(Output::default());
        let output_reader = Arc::clone(&output);
        thread::Builder::new()
            .name("terminal-output".into())
            .spawn(move || output_reader.read_from(reader))
            .map_err(|error| error.to_string())?;
        thread::Builder::new()
            .name("terminal-input".into())
            .spawn(move || {
                while let Ok(data) = commands.recv() {
                    if writer.write_all(&data).is_err() {
                        break;
                    }
                }
            })
            .map_err(|error| error.to_string())?;

        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| error.to_string())?;
        // AutoRun is disabled, and user input is only accepted after assignment.
        if let Err(error) = assign_to_job(&job, child.as_ref()) {
            let _ = child.kill();
            return Err(error.to_string());
        }
        let session = Self {
            job: Arc::new(Mutex::new(Some(job))),
            console: Arc::new(Mutex::new(Some(pair.master))),
            input,
            output,
        };
        let job = Arc::clone(&session.job);
        let console = Arc::clone(&session.console);
        let output = Arc::clone(&session.output);
        thread::Builder::new()
            .name("terminal-exit".into())
            .spawn(move || {
                let exit = match child.wait() {
                    Ok(status) => format!("Command Prompt exited ({})", status.exit_code()),
                    Err(error) => format!("Could not wait for Command Prompt: {error}"),
                };
                job.lock().unwrap().take();
                let master = console.lock().unwrap().take();
                drop(master);
                output.pending.lock().unwrap().exit = Some(exit);
            })
            .map_err(|error| error.to_string())?;
        Ok(session)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.output.pending.lock().unwrap().closed = true;
        self.output.drained.notify_one();
        self.job.lock().unwrap().take();
    }
}

fn create_job() -> windows::core::Result<OwnedHandle> {
    // The job handle is not inherited. Dropping it ends the shell and its children.
    let handle = unsafe { CreateJobObjectW(None, None) }?;
    let job = unsafe { OwnedHandle::from_raw_handle(handle.0) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    }?;
    Ok(job)
}

fn assign_to_job(job: &OwnedHandle, child: &dyn Child) -> io::Result<()> {
    let process = child
        .as_raw_handle()
        .ok_or_else(|| io::Error::other("Missing process handle"))?;
    unsafe { AssignProcessToJobObject(HANDLE(job.as_raw_handle()), HANDLE(process)) }
        .map_err(io::Error::other)
}

fn terminal_size(cols: u16, rows: u16) -> Result<PtySize, String> {
    if cols == 0 || rows == 0 || cols > 1000 || rows > 1000 {
        return Err("Invalid terminal size.".into());
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

#[derive(Serialize)]
pub struct Update {
    id: String,
    data: Vec<u8>,
    exit: Option<String>,
}

#[tauri::command]
pub fn start_terminal(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    id: String,
    file: Option<PathBuf>,
    folder: Option<PathBuf>,
    exact: bool,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let size = terminal_size(cols, rows)?;
    let mut sessions = terminals.sessions(&window)?;
    if sessions.contains_key(&id) {
        return Err("This terminal session already exists.".into());
    }
    if sessions.len() >= SESSION_LIMIT {
        return Err(format!(
            "Only {SESSION_LIMIT} terminal sessions can run at once."
        ));
    }

    let cwd = file
        .as_deref()
        .and_then(Path::parent)
        .filter(|path| path.is_absolute() && path.is_dir())
        .or_else(|| {
            folder
                .as_deref()
                .filter(|path| path.is_absolute() && path.is_dir())
        });
    let cwd = match cwd {
        Some(path) => crate::files::shell_path(path),
        None if exact => return Err("The selected directory is no longer available.".into()),
        None => window
            .app_handle()
            .path()
            .home_dir()
            .map_err(|error| error.to_string())?,
    };
    let session = Session::start(&cwd, size)
        .map_err(|error| format!("Could not start Command Prompt: {error}"))?;
    sessions.insert(id, session);
    Ok(())
}

#[tauri::command]
pub fn write_terminal(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    if data.len() > 8192 {
        return Err("Terminal input exceeds the chunk size.".into());
    }
    let sessions = terminals.sessions(&window)?;
    let session = sessions
        .get(&id)
        .ok_or("This terminal session has ended.")?;
    session.input.try_send(data).map_err(|error| match error {
        mpsc::TrySendError::Full(_) => "The terminal input queue is full.".into(),
        mpsc::TrySendError::Disconnected(_) => "This terminal session has ended.".into(),
    })
}

#[tauri::command]
pub async fn resize_terminal(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let size = terminal_size(cols, rows)?;
    let console = terminals
        .sessions(&window)?
        .get(&id)
        .map(|session| Arc::clone(&session.console));
    if let Some(console) = console {
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(console) = console.lock().unwrap().as_ref() {
                console.resize(size).map_err(|error| error.to_string())?;
            }
            Ok::<_, String>(())
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    Ok(())
}

#[tauri::command]
pub fn read_terminals(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
) -> Result<Vec<Update>, String> {
    let mut updates = Vec::new();
    terminals.sessions(&window)?.retain(|id, session| {
        let mut pending = session.output.pending.lock().unwrap();
        let exit = if pending.finished {
            pending.exit.take()
        } else {
            None
        };
        let running = exit.is_none();
        if !pending.data.is_empty() || !running {
            updates.push(Update {
                id: id.clone(),
                data: std::mem::take(&mut pending.data),
                exit,
            });
            session.output.drained.notify_one();
        }
        running
    });
    Ok(updates)
}

#[tauri::command]
pub fn close_terminal(
    window: WebviewWindow,
    terminals: State<'_, Terminals>,
    id: String,
) -> Result<(), String> {
    terminals.sessions(&window)?.remove(&id);
    Ok(())
}
