use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, sync::Mutex};
use std::{
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

use tauri::Url;
use tauri_plugin_opener::OpenerExt;

type GitResult<T> = Result<T, String>;
static IGNORED_CHANGES_LOCK: Mutex<()> = Mutex::new(());

// Keep command selection native. In particular, paths from status are literal
// filenames, not Git pathspecs, revisions, or additional command options.
struct Repo(PathBuf);

#[derive(Serialize)]
pub struct Snapshot {
    root: String,
    folder: bool,
    status: String,
    operation: Option<String>,
    ignored: BTreeSet<String>,
}

fn retry_auth(mut attempt: impl FnMut() -> GitResult<String>) -> GitResult<String> {
    let result = attempt();
    if let Err(error) = &result {
        if error.lines().any(|line| {
            line.starts_with("fatal: Authentication failed for 'https://")
                || line.starts_with("fatal: Authentication failed for 'http://")
        }) {
            std::thread::sleep(std::time::Duration::from_secs(1));
            return attempt();
        }
    }
    result
}

impl Repo {
    fn run(&self, args: &[&str], input: Option<&str>) -> GitResult<String> {
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        cmd.current_dir(&self.0)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_EDITOR", "true")
            .env("GIT_MERGE_AUTOEDIT", "no")
            .env("LC_ALL", "C")
            .args(["--literal-pathspecs", "--no-pager", "-c", "color.ui=false"])
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Could not start Git. Check Git is on PATH: {e}"))?;
        let write = child
            .stdin
            .take()
            .zip(input)
            .map(|(mut pipe, data)| pipe.write_all(data.as_bytes()));
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let no_index = args.first() == Some(&"diff")
            && args
                .windows(3)
                .any(|w| w == ["--no-index", "--", "/dev/null"])
            && out.status.code() == Some(1);
        if !out.status.success() && !no_index {
            let detail = format!(
                "{} {}",
                String::from_utf8_lossy(&out.stderr),
                String::from_utf8_lossy(&out.stdout)
            );
            return Err(if detail.trim().is_empty() {
                format!("Git {} failed", args[0])
            } else {
                detail.trim().to_owned()
            });
        }
        if let Some(result) = write {
            result.map_err(|e| e.to_string())?;
        }
        String::from_utf8(out.stdout).map_err(|_| "Git returned non-UTF-8 data.".into())
    }

    fn git(&self, args: &[&str]) -> GitResult<String> {
        self.run(args, None)
    }

    fn remote_git(&self, args: &[&str]) -> GitResult<String> {
        retry_auth(|| self.git(args))
    }

    fn browser_url(&self) -> GitResult<Url> {
        let names = self.git(&["remote"])?;
        let branch_remote = self
            .git(&["symbolic-ref", "--quiet", "HEAD"])
            .ok()
            .and_then(|branch| {
                let branch = branch.trim_end().strip_prefix("refs/heads/")?;
                self.git(&["config", "--get", &format!("branch.{branch}.remote")])
                    .ok()
            });
        let mut remotes: Vec<_> = names.lines().collect();
        remotes.sort_by_key(|name| match *name {
            name if Some(name) == branch_remote.as_deref().map(str::trim_end) => 0,
            "origin" => 1,
            _ => 2,
        });
        remotes
            .into_iter()
            .find_map(|name| {
                let remote = self.git(&["remote", "get-url", "--", name]).ok()?;
                remote_browser_url(remote.trim_end())
            })
            .ok_or_else(|| "No remote with a web URL is configured for this repository.".into())
    }

    fn git_dir(&self) -> GitResult<PathBuf> {
        let dir = self.git(&["rev-parse", "--absolute-git-dir"])?;
        Ok(PathBuf::from(dir.trim_end()))
    }

    fn operation(&self) -> GitResult<Option<String>> {
        let dir = self.git_dir()?;
        for (marker, operation) in [
            ("rebase-merge", "rebase"),
            ("rebase-apply", "rebase"),
            ("MERGE_HEAD", "merge"),
            ("CHERRY_PICK_HEAD", "cherry-pick"),
            ("REVERT_HEAD", "revert"),
        ] {
            if dir.join(marker).exists() {
                return Ok(Some(operation.into()));
            }
        }
        Ok(None)
    }

    fn status(&self) -> GitResult<String> {
        self.git(&[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-zb",
            "--no-renames",
            "-uall",
        ])
    }

    fn ignored_changes(&self) -> GitResult<BTreeSet<String>> {
        match fs::read(self.git_dir()?.join("pilcrow-ignored-changes.json")) {
            Ok(data) => serde_json::from_slice(&data)
                .map_err(|e| format!("Could not read Pilcrow's ignored changes: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
            Err(e) => Err(format!("Could not read Pilcrow's ignored changes: {e}")),
        }
    }

    fn set_ignored(&self, paths: Vec<String>, ignored: bool) -> GitResult<String> {
        let paths = paths
            .iter()
            .map(|path| filename(path))
            .collect::<GitResult<BTreeSet<_>>>()?;
        if paths.is_empty() {
            return Err("Select files to move.".into());
        }
        let _lock = IGNORED_CHANGES_LOCK.lock().map_err(|e| e.to_string())?;
        let mut current = self.ignored_changes()?;
        if ignored {
            if self.operation()?.is_some() {
                return Err("Finish the current Git operation before ignoring changes.".into());
            }
            let status = self.status()?;
            let mut staged = Vec::new();
            let mut changed = BTreeSet::new();
            for record in status.split('\0').skip(1) {
                let Some(path) = record.get(3..) else {
                    continue;
                };
                if !paths.contains(path) {
                    continue;
                }
                let code = &record[..2];
                if code.contains('U') || matches!(code, "AA" | "DD") {
                    return Err(format!("Resolve conflicts in {path} before ignoring it."));
                }
                changed.insert(path);
                if code != "??" && !code.starts_with(' ') {
                    staged.push(path);
                }
            }
            if paths != changed {
                return Err("Selected files changed. Refresh Git and try again.".into());
            }
            if !staged.is_empty() {
                self.move_files(&staged, false)?;
            }
            current.extend(paths.into_iter().map(str::to_owned));
        } else {
            current.retain(|path| !paths.contains(path.as_str()));
        }
        let bytes = serde_json::to_vec(&current).map_err(|e| e.to_string())?;
        crate::files::atomic_write(
            &self.git_dir()?.join("pilcrow-ignored-changes.json"),
            &bytes,
        )
        .map_err(|e| format!("Could not save ignored changes: {e}"))?;
        Ok(String::new())
    }

    fn check_stage_paths(&self, paths: &[&str]) -> GitResult<()> {
        let ignored = self.ignored_changes()?;
        for &path in paths.iter().filter(|&&path| ignored.contains(path)) {
            // Conflict resolution must still be able to stage the resolution.
            if self.git(&["ls-files", "-u", "-z", "--", path])?.is_empty() {
                return Err(format!("Move {path} out of Ignored before staging it."));
            }
        }
        Ok(())
    }

    fn move_files(&self, paths: &[&str], staged: bool) -> GitResult<String> {
        if paths.is_empty() {
            return Err("Select files to move.".into());
        }
        let mut input = String::new();
        for path in paths {
            input.push_str(filename(path)?);
            input.push('\0');
        }
        let mut args = if staged {
            self.check_stage_paths(paths)?;
            vec!["add"]
        } else if self.status()?.starts_with("## No commits yet on ") {
            vec!["rm", "--cached"]
        } else {
            vec!["restore", "--staged"]
        };
        args.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
        self.run(&args, Some(&input))
    }

    fn diff(&self, path: &str, staged: bool, untracked: bool) -> GitResult<String> {
        self.diff_context(path, staged, untracked, "-U3")
    }

    fn diff_context(
        &self,
        path: &str,
        staged: bool,
        untracked: bool,
        context: &str,
    ) -> GitResult<String> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            context,
            "--inter-hunk-context=0",
        ];
        if staged {
            args.push("--cached");
        }
        if untracked {
            args.extend(["--no-index", "--", "/dev/null"]);
        } else {
            args.push("--");
        }
        args.push(path);
        self.git(&args)
    }

    fn conflict(&self, path: &str) -> GitResult<(PathBuf, String)> {
        if self.git(&["ls-files", "-u", "-z", "--", path])?.is_empty() {
            return Err("File is no longer conflicted. Refresh Git.".into());
        }
        let file = self.0.join(path);
        if !file.symlink_metadata().is_ok_and(|m| m.is_file())
            || !file
                .canonicalize()
                .map_err(|e| e.to_string())?
                .starts_with(self.0.canonicalize().map_err(|e| e.to_string())?)
        {
            return Err("Resolve this file in Git, then refresh.".into());
        }
        let text = fs::read_to_string(&file).map_err(|e| e.to_string())?;
        if text.contains('\0') {
            return Err("Resolve this binary file in Git, then refresh.".into());
        }
        Ok((file, text))
    }

    fn revert_file(&self, path: &str, staged: bool, code: char) -> GitResult<String> {
        let status = self.git(&[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "-zuall",
            "--",
            path,
        ])?;
        let mut records = status.split_terminator('\0');
        let record = records.next().unwrap_or_default();
        let xy = record.get(..2).unwrap_or_default();
        if record.get(3..) != Some(path)
            || records.next().is_some()
            || xy.contains('U')
            || matches!(xy, "AA" | "DD")
            || !matches!(code, 'M' | 'T' | 'A' | 'D' | '?')
            || xy.chars().nth(if staged { 0 } else { 1 }) != Some(code)
            || (staged && code == '?')
        {
            return Err(
                "File status changed or is ambiguous. Refresh Git before reverting.".into(),
            );
        }
        if xy == "??" || xy == "A " {
            let file = self.0.join(path);
            if !file.symlink_metadata().is_ok_and(|m| m.is_file()) {
                return Err("Only regular files can be moved to the Recycle Bin.".into());
            }
            let target = file.canonicalize().map_err(|e| e.to_string())?;
            if !target.starts_with(self.0.canonicalize().map_err(|e| e.to_string())?) {
                return Err("File is outside the repository.".into());
            }
            crate::files::recycle(&target)?;
            return if staged {
                self.git(&["rm", "--cached", "--", path])
            } else {
                Ok(String::new())
            };
        }
        if !staged {
            return self.git(&["restore", "--worktree", "--", path]);
        }
        if xy.ends_with(' ') {
            return self.git(&[
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
                "--",
                path,
            ]);
        }
        // A combined restore would silently discard the unstaged edits too.
        // Reverse only the staged patch in the worktree, then reset the index.
        let overlap =
            "Cannot separate these changes safely. Stage or revert the unstaged edits first.";
        if xy != "MM" {
            return Err(overlap.into());
        }
        let patch = self.diff(path, true, false)?;
        self.run(&["apply", "--reverse", "--whitespace=nowarn"], Some(&patch))
            .map_err(|_| overlap.to_string())?;
        self.git(&["restore", "--staged", "--", path])
    }

    fn execute(&self, action: Action) -> GitResult<String> {
        use Action::*;
        match action {
            Diff {
                path,
                staged,
                untracked,
            } => self.diff(filename(&path)?, staged, untracked),
            LineHunk {
                path,
                staged,
                untracked,
                start,
                before,
                after,
            } => {
                if !staged {
                    self.check_stage_paths(&[filename(&path)?])?;
                }
                let diff = self.diff_context(filename(&path)?, staged, untracked, "-U0")?;
                let patch = line_patch(&diff, staged, start, &before, &after)?;
                let mut args = vec!["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn"];
                if staged {
                    args.push("-R");
                }
                self.run(&args, Some(&patch))
            }
            Hunk {
                path,
                staged,
                untracked,
                diff,
                index,
            } => {
                if !staged {
                    self.check_stage_paths(&[filename(&path)?])?;
                }
                let actual = self.diff(filename(&path)?, staged, untracked)?;
                if actual != diff {
                    return Err("Diff changed. Reopen the file and try again.".into());
                }
                let patch = single_hunk(&actual, index)?;
                let mut args = vec!["apply", "--cached", "--whitespace=nowarn"];
                if staged {
                    args.push("-R");
                }
                self.run(&args, Some(&patch))
            }
            MoveFiles { paths, staged } => self.move_files(&paths.iter().map(String::as_str).collect::<Vec<_>>(), staged),
            SetIgnored { paths, ignored } => self.set_ignored(paths, ignored),
            RevertFiles { changes } => {
                for (i, change) in changes.iter().enumerate() {
                    let path = filename(&change.path)?;
                    self.revert_file(path, change.staged, change.code)
                        .map_err(|error| {
                            format!(
                                "Reverted {i} of {} files. Stopped at {path}: {error}",
                                changes.len()
                            )
                        })?;
                }
                Ok(String::new())
            }
            Branches => self.git(&[
                "for-each-ref",
                "--format=%(refname)%09%(symref)%09%(upstream:short)%09%(if)%(worktreepath)%(then)busy%(end)",
                "refs/heads",
                "refs/remotes",
            ]),
            Log { filter, limit } => {
                let count = format!("--max-count={limit}");
                let mut args = vec![
                    "log",
                    "--date-order",
                    "--decorate=full",
                    "--no-show-signature",
                    &count,
                    "--format=%H%x00%P%x00%an%x00%as%x00%s%x00%D",
                ];
                match filter.as_str() {
                    "all" => {
                        args.extend(["--branches", "--remotes"]);
                        // A detached HEAD may not be reachable from any branch.
                        if self.git(&["rev-parse", "--verify", "HEAD"]).is_ok() {
                            args.push("HEAD");
                        }
                    }
                    "local" => args.push("--branches"),
                    "remote" => args.push("--remotes"),
                    "current" => args.push("HEAD"),
                    name if name.starts_with("refs/heads/")
                        || name.starts_with("refs/remotes/") =>
                    {
                        self.git(&["check-ref-format", name])?;
                        args.push(name);
                    }
                    _ => return Err("Unknown history filter".into()),
                }
                args.push("--");
                self.git(&args)
            }
            CommitDetails { hash } => self.git(&[
                "show",
                "--no-ext-diff",
                "--no-textconv",
                "--no-show-signature",
                "--first-parent",
                "--stat",
                "--format=fuller",
                commit_id(&hash)?,
                "--",
            ]),
            Fetch => self.remote_git(&["fetch", "--all", "--prune"]),
            UpdateBranch { name, upstream } => self.update_branch(&name, &upstream),
            Pull { rebase, smart } => self.pull(rebase, smart),
            Push => self.remote_git(&["-c", "push.autoSetupRemote=true", "push"]),
            Commit { message, push } => {
                let output = self.git(&["commit", "-m", &message])?;
                if push {
                    self.execute(Push)
                        .map_err(|e| format!("Committed locally. Push failed: {e}"))
                } else {
                    Ok(output)
                }
            }
            Create { name, from } => {
                self.git(&["switch", "-c", reference(&name)?, reference(&from)?])
            }
            Switch { name, remote } => {
                let name = reference(&name)?;
                if remote {
                    let refs = self.git(&[
                        "for-each-ref",
                        "--format=%(refname:strip=2)%09%(upstream)",
                        "refs/heads",
                    ])?;
                    let target = format!("refs/remotes/{name}");
                    if let Some(local) = refs
                        .lines()
                        .filter_map(|line| line.split_once('\t'))
                        .find_map(|(local, upstream)| (upstream == target).then_some(local))
                    {
                        self.git(&["switch", reference(local)?])
                    } else {
                        self.git(&["switch", "--track", &target])
                    }
                } else {
                    self.git(&["switch", name])
                }
            }
            Rename { name, new } => {
                self.git(&["branch", "-m", reference(&name)?, reference(&new)?])
            }
            Delete {
                name,
                remote,
                force,
            } => {
                let name = reference(&name)?;
                if remote {
                    if force {
                        return Err("Force delete is only available for local branches.".into());
                    }
                    let (origin, branch) = name.split_once('/').ok_or("Missing remote")?;
                    if !self.git(&["remote"])?.lines().any(|r| r == origin) {
                        return Err("Unknown remote".into());
                    }
                    self.git(&["push", origin, "--delete", &format!("refs/heads/{branch}")])
                } else {
                    self.git(&["branch", if force { "-D" } else { "-d" }, "--", name])
                }
            }
            Merge { name, squash } => {
                let name = reference(&name)?;
                if !squash {
                    return self.git(&["merge", "--no-edit", name]);
                }
                self.require_clean()?;
                self.git(&["merge", "--squash", name])?;
                self.git(&["commit", "-m", &format!("Squash merge {name}")])
            }
            Detach { hash } => self.git(&["switch", "--detach", commit_id(&hash)?]),
            CherryPick { hashes } => self.apply_commits("cherry-pick", hashes),
            Revert { hashes } => self.apply_commits("revert", hashes),
            Range { hash } => {
                self.require_clean()?;
                let history = self.git(&["rev-list", "--first-parent", "HEAD"])?;
                let count = history
                    .lines()
                    .position(|id| id == hash)
                    .filter(|n| *n > 0)
                    .ok_or("Select an earlier commit on the current branch.")?;
                let revisions = history.lines().take(count).collect::<Vec<_>>().join("\n");
                self.run(
                    &["revert", "--no-commit", "-m", "1", "--stdin"],
                    Some(&revisions),
                )?;
                self.git(&["commit", "-m", &format!("Revert changes after {hash}")])
            }
            Conflict { path } => Ok(self.conflict(filename(&path)?)?.1),
            Resolve {
                path,
                original,
                result,
            } => {
                let (file, current) = self.conflict(filename(&path)?)?;
                if current != original {
                    return Err("Conflict changed on disk. Reload before resolving.".into());
                }
                crate::files::atomic_write(&file, result.as_bytes()).map_err(|e| e.to_string())?;
                self.git(&["add", "--", &path])
            }
            Finish { operation, abort } => {
                if self.operation()?.as_deref() != Some(&operation) {
                    return Err("Operation changed. Refresh Git.".into());
                }
                let pending = self.pending_stash(&operation)?;
                let result = self.git(&[&operation, if abort { "--abort" } else { "--continue" }]);
                if let Some((path, id)) = pending {
                    if self.operation()?.is_none() {
                        // Rebase removes its own state directory on completion.
                        if path.exists() {
                            fs::remove_file(path).map_err(|e| format!("Changes remain in stash {id}: {e}"))?;
                        }
                        self.restore_stash(&id)?;
                    }
                }
                result
            }
        }
    }

    fn update_branch(&self, name: &str, upstream: &str) -> GitResult<String> {
        let target = format!("refs/heads/{}", reference(name)?);
        self.git(&["check-ref-format", &target])?;
        let rows = self.git(&[
            "for-each-ref",
            "--format=%(refname)%09%(upstream:short)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(worktreepath)",
            &target,
        ])?;
        let fields: Vec<_> = rows
            .lines()
            .next()
            .unwrap_or_default()
            .splitn(5, '\t')
            .collect();
        let [branch, tracking, remote, source, worktree] = fields.as_slice() else {
            return Err("Branch no longer exists. Refresh Git.".into());
        };
        if *branch != target
            || *tracking != upstream
            || remote.is_empty()
            || *remote == "."
            || !source.starts_with("refs/heads/")
        {
            return Err("The remote upstream is missing or changed. Refresh Git.".into());
        }
        if !worktree.is_empty() {
            return Err(format!("{name} is checked out in a worktree."));
        }
        // A non-forced heads refspec lets Git enforce fast-forward and worktree
        // protection at fetch time, even if the branch changed since the scan.
        self.remote_git(&[
            "fetch",
            "--no-write-fetch-head",
            "--no-tags",
            "--",
            remote,
            &format!("{source}:{target}"),
        ])
        .map_err(|e| {
            if e.contains("non-fast-forward") {
                format!("Cannot fast-forward {name}. Check it out to merge or rebase.\n{e}")
            } else {
                e
            }
        })
    }

    fn pull(&self, rebase: bool, smart: bool) -> GitResult<String> {
        let args = [
            "pull",
            "--no-edit",
            "--ff",
            if rebase { "--rebase" } else { "--no-rebase" },
        ];
        if !smart {
            return self.remote_git(&args);
        }
        if self.operation()?.is_some() || !self.git(&["ls-files", "-u", "-z"])?.is_empty() {
            return Err("Finish the current Git operation before pulling.".into());
        }
        if self
            .status()?
            .split('\0')
            .nth(1)
            .unwrap_or_default()
            .is_empty()
        {
            return self.remote_git(&args);
        }
        let label = format!(
            "Pilcrow smart pull {}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        // Stash invokes clean with the :/ pathspec internally. Literal
        // pathspec mode would leave the untracked files in the worktree.
        self.git(&[
            "--no-literal-pathspecs",
            "stash",
            "push",
            "--include-untracked",
            "-m",
            &label,
        ])?;
        // The stash stack is shared with other worktrees. Never assume that
        // stash@{0} is ours, even if push exited successfully.
        let list = self.git(&["stash", "list", "--format=%H%x09%gs"])?;
        let id = list
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .find_map(|(id, subject)| subject.ends_with(&label).then_some(id))
            .ok_or_else(|| {
                format!("Could not verify stash '{label}'. Pull cancelled. Check your stash list.")
            })?;
        let result = self.require_clean().and_then(|_| self.remote_git(&args));
        if result.is_err() {
            if let Some(op) = self.operation()? {
                let path = self.stash_marker(&op)?;
                fs::write(path, id).map_err(|e| {
                    format!("Pull paused. Restore stash {id} manually after resolving: {e}")
                })?;
                return result;
            }
        }
        self.restore_stash(id).map_err(|e| match &result {
            Ok(_) => format!("Pull completed. {e}"),
            Err(error) => format!("{e}\nPull failed: {error}"),
        })?;
        result
    }

    fn stash_marker(&self, op: &str) -> GitResult<PathBuf> {
        let mut dir = self.git_dir()?;
        if op == "rebase" {
            dir = if dir.join("rebase-merge").exists() {
                dir.join("rebase-merge")
            } else {
                dir.join("rebase-apply")
            };
        }
        Ok(dir.join("pilcrow-smart-pull"))
    }

    fn pending_stash(&self, op: &str) -> GitResult<Option<(PathBuf, String)>> {
        if !matches!(op, "merge" | "rebase") {
            return Ok(None);
        }
        let path = self.stash_marker(op)?;
        if !path.exists() {
            return Ok(None);
        }
        // An earlier merge may have been finished outside Pilcrow.
        if op == "merge" {
            let modified = |file: &Path| {
                fs::metadata(file)
                    .and_then(|m| m.modified())
                    .map_err(|e| e.to_string())
            };
            if modified(&path)? < modified(&path.with_file_name("MERGE_HEAD"))? {
                return Ok(None);
            }
        }
        let id = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        commit_id(&id)?;
        Ok(Some((path, id)))
    }

    fn restore_stash(&self, id: &str) -> GitResult<()> {
        self.git(&["stash", "apply", "--index", id])
            .map_err(|e| format!("Could not fully restore local changes. Stash {id} was kept. Review your files before retrying.\n{e}"))?;
        let list = self.git(&["stash", "list", "--format=%H"])?;
        if let Some(index) = list.lines().position(|hash| hash == id) {
            self.git(&["stash", "drop", &format!("stash@{{{index}}}")])
                .map_err(|e| format!("Local changes restored. Could not remove stash {id}: {e}"))?;
        }
        Ok(())
    }

    fn apply_commits(&self, command: &str, hashes: Vec<String>) -> GitResult<String> {
        if hashes.is_empty() {
            return Err("Select commits first.".into());
        }
        for hash in &hashes {
            commit_id(hash)?;
        }
        self.run(
            &[command, "--no-edit", "-m", "1", "--stdin"],
            Some(&hashes.join("\n")),
        )
    }

    fn require_clean(&self) -> GitResult<()> {
        if self
            .status()?
            .split('\0')
            .skip(1)
            .any(|s| !s.is_empty() && !s.starts_with("?? "))
        {
            return Err("Commit or stash tracked changes first.".into());
        }
        Ok(())
    }
}

fn filename(value: &str) -> GitResult<&str> {
    if value.is_empty()
        || Path::new(value)
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Invalid repository path".into());
    }
    Ok(value)
}

fn reference(value: &str) -> GitResult<&str> {
    if value.is_empty() || value.starts_with('-') || value.contains([':', '\n', ' ']) {
        return Err("Invalid Git reference".into());
    }
    Ok(value)
}

fn commit_id(value: &str) -> GitResult<&str> {
    if !matches!(value.len(), 40 | 64) || !value.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid commit ID".into());
    }
    Ok(value)
}

// Match both sides against a fresh Git diff. Never apply patch bytes from the UI.
fn line_patch(
    diff: &str,
    staged: bool,
    start: usize,
    before: &str,
    after: &str,
) -> GitResult<String> {
    let stale = "Git diff changed or the lines no longer match. Refresh or use the Git panel.";
    let mut parts = diff.split("\n@@ ");
    let header = parts.next().ok_or(stale)?;
    if header.contains("\nold mode ") || diff.contains("\ndiff --git ") {
        return Err("Use the Git panel for changes to file modes.".into());
    }
    let removed = before.split_inclusive('\n').count();
    let added = after.split_inclusive('\n').count();
    let range = |count: usize| format!("{},{count}", start.saturating_add(usize::from(count > 0)));
    let source = if staged { added } else { removed };
    for part in parts {
        let (coords, body) = part.split_once('\n').ok_or(stale)?;
        let side = coords
            .split_whitespace()
            .nth(usize::from(staged))
            .ok_or(stale)?;
        let position = side.get(1..).ok_or(stale)?;
        let position = if position.contains(',') {
            position.to_owned()
        } else {
            format!("{position},1")
        };
        if position != range(source) {
            continue;
        }
        // Splitting at the next @@ consumes the last line's terminator.
        let body = if body.ends_with('\n') {
            body.to_owned()
        } else {
            format!("{body}\n")
        };
        let mut old = String::new();
        let mut new = String::new();
        let mut last_added = false;
        for line in body.split_inclusive('\n') {
            if line.starts_with("\\ No newline") {
                if last_added {
                    new.pop();
                } else {
                    old.pop();
                }
                continue;
            }
            last_added = line.starts_with('+');
            if last_added {
                new.push_str(&line[1..]);
            } else if let Some(text) = line.strip_prefix('-') {
                old.push_str(text);
            } else {
                return Err(stale.into());
            }
        }
        if old.replace("\r\n", "\n") == before && new.replace("\r\n", "\n") == after {
            // Earlier insertions/deletions aren't part of this patch. Align both
            // sides with the index, especially for a pure insertion with no context.
            return Ok(format!(
                "{header}\n@@ -{} +{} @@\n{body}",
                range(removed),
                range(added)
            ));
        }
    }
    Err(stale.into())
}

fn single_hunk(diff: &str, index: usize) -> GitResult<String> {
    let mut parts = diff.split("\n@@ ");
    let header = parts.next().unwrap();
    let body = parts.nth(index).ok_or("Missing diff hunk")?;
    Ok(format!(
        "{header}\n@@ {body}{}",
        if body.ends_with('\n') { "" } else { "\n" }
    ))
}

#[derive(Deserialize)]
pub struct FileChange {
    path: String,
    staged: bool,
    code: char,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    LineHunk {
        path: String,
        staged: bool,
        untracked: bool,
        start: usize,
        before: String,
        after: String,
    },
    Diff {
        path: String,
        staged: bool,
        untracked: bool,
    },
    Hunk {
        path: String,
        staged: bool,
        untracked: bool,
        diff: String,
        index: usize,
    },
    MoveFiles {
        paths: Vec<String>,
        staged: bool,
    },
    SetIgnored {
        paths: Vec<String>,
        ignored: bool,
    },
    RevertFiles {
        changes: Vec<FileChange>,
    },
    Branches,
    Log {
        filter: String,
        limit: usize,
    },
    CommitDetails {
        hash: String,
    },
    Fetch,
    UpdateBranch {
        name: String,
        upstream: String,
    },
    Pull {
        rebase: bool,
        #[serde(default)]
        smart: bool,
    },
    Push,
    Commit {
        message: String,
        push: bool,
    },
    Create {
        name: String,
        from: String,
    },
    Switch {
        name: String,
        remote: bool,
    },
    Rename {
        name: String,
        new: String,
    },
    Delete {
        name: String,
        remote: bool,
        #[serde(default)]
        force: bool,
    },
    Merge {
        name: String,
        squash: bool,
    },
    Detach {
        hash: String,
    },
    CherryPick {
        hashes: Vec<String>,
    },
    Revert {
        hashes: Vec<String>,
    },
    Range {
        hash: String,
    },
    Conflict {
        path: String,
    },
    Resolve {
        path: String,
        original: String,
        result: String,
    },
    Finish {
        operation: String,
        abort: bool,
    },
}

#[tauri::command]
pub async fn git_action(root: PathBuf, action: Action) -> GitResult<String> {
    tauri::async_runtime::spawn_blocking(move || Repo(root).execute(action))
        .await
        .map_err(|e| e.to_string())?
}

fn remote_browser_url(remote: &str) -> Option<Url> {
    if remote.contains('\\') || remote.chars().any(char::is_control) {
        return None;
    }
    let mut url = if remote.contains("://") {
        let remote = Url::parse(remote).ok()?;
        match remote.scheme() {
            "http" | "https" => remote,
            "ssh" | "git" => {
                let mut url = Url::parse(&format!("https://{}", remote.host()?)).ok()?;
                url.set_path(remote.path());
                url
            }
            _ => return None,
        }
    } else {
        // Git's scp-style syntax: [user@]host:path. Exclude drive paths and remote helpers.
        let (authority, path) = remote.split_once(':')?;
        let host = authority.rsplit('@').next()?;
        if host.is_empty()
            || authority.len() == 1
            || authority.contains('/')
            || path.starts_with(':')
            || !host
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        {
            return None;
        }
        let mut url = Url::parse(&format!("https://{host}")).ok()?;
        url.set_path(path);
        url
    };

    let path = url.path().trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).to_owned();
    if path.trim_matches('/').is_empty() {
        return None;
    }
    url.set_path(&path);
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

#[tauri::command]
pub async fn git_open_in_browser(app: tauri::AppHandle, root: PathBuf) -> GitResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let url = Repo(root).browser_url()?;
        app.opener()
            .open_url(url.to_string(), None::<&str>)
            .map_err(|error| format!("Could not open the repository in a browser: {error}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

// Resolve both revisions relative to the file, independently of the Git sidebar.
fn line_bases(file: &Path) -> Option<[String; 2]> {
    let repo = Repo(file.parent()?.to_owned());
    let name = file.file_name()?.to_str()?;
    if name.contains(['\r', '\n']) {
        return None;
    }
    let queries = format!("HEAD:./{name}\n:./{name}\n");
    let info = repo
        .run(&["cat-file", "--batch-check"], Some(&queries))
        .ok()?;
    let mut lines = info.lines();
    let mut blob = || {
        let line = lines.next()?;
        if line.ends_with(" missing") {
            return Some(None);
        }
        let mut fields = line.split_whitespace();
        let id = fields.next()?;
        if fields.next()? != "blob" || fields.next()?.parse::<usize>().ok()? > 2_000_000 {
            return None;
        }
        Some(Some(id))
    };
    let head = blob()?;
    let index = blob()?;
    if index.is_none() {
        if !repo.git(&["ls-files", "-u", "--", name]).ok()?.is_empty() {
            return None;
        }
        if head.is_none()
            && repo
                .git(&["ls-files", "--others", "--exclude-standard", "--", name])
                .ok()?
                .is_empty()
        {
            return None;
        }
    }
    let read = |id: Option<&str>| {
        let Some(id) = id else {
            return Some(String::new());
        };
        let text = repo.git(&["cat-file", "blob", id]).ok()?;
        (!text.contains('\0')).then(|| text.replace("\r\n", "\n"))
    };
    let original = read(head)?;
    let staged = if head == index {
        original.clone()
    } else {
        read(index)?
    };
    Some([original, staged])
}

#[tauri::command]
pub async fn git_line_bases(path: PathBuf) -> Option<[String; 2]> {
    tauri::async_runtime::spawn_blocking(move || line_bases(&path))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn git_scan(folders: Vec<PathBuf>, files: Vec<PathBuf>) -> GitResult<Vec<Snapshot>> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut snapshots = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut dirs = std::collections::HashSet::new();
        for (dir, folder) in folders.into_iter().map(|p| (p, true)).chain(
            files
                .into_iter()
                .filter_map(|p| p.parent().map(|d| (d.to_owned(), false))),
        ) {
            if !dir.is_dir() || !dirs.insert(dir.clone()) {
                continue;
            }
            let root = match Repo(dir).git(&["rev-parse", "--show-toplevel"]) {
                Ok(s) => s.trim_end().to_owned(),
                Err(e)
                    if e.contains("not a git repository")
                        || e.contains("must be run in a work tree") =>
                {
                    continue
                }
                Err(e) => return Err(e),
            };
            if !seen.insert(root.clone()) {
                continue;
            }
            let repo = Repo(PathBuf::from(&root));
            snapshots.push(Snapshot {
                root,
                folder,
                status: repo.status()?,
                operation: repo.operation()?,
                ignored: repo.ignored_changes()?,
            });
        }
        Ok(snapshots)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authentication_retry_recovers_or_returns_the_second_failure() {
        let failure = "remote: Failed to authenticate user\r\nfatal: Authentication failed for 'https://example.org/repo.git/'";
        for expected in [Ok("fetched".to_owned()), Err(failure.to_owned())] {
            let mut attempts = [Err(failure.to_owned()), expected.clone()].into_iter();
            assert_eq!(retry_auth(|| attempts.next().unwrap()), expected);
            assert!(attempts.next().is_none());
        }
    }

    #[test]
    fn authentication_retry_skips_success_and_unrelated_errors() {
        for expected in [
            Ok(String::new()),
            Err("fatal: Could not resolve host".to_owned()),
            Err("remote: fatal: Authentication failed for 'https://example.org/'".to_owned()),
            Err("! [rejected] main -> main (non-fast-forward)".to_owned()),
        ] {
            let mut attempt = Some(expected.clone());
            assert_eq!(retry_auth(|| attempt.take().unwrap()), expected);
        }
    }

    struct Fixture(Repo);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "pilcrow-git-{}-{:?}-{}",
                std::process::id(),
                std::thread::current().id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            let test = Self(Repo(path));
            test.0.git(&["init", "-b", "main"]).unwrap();
            for (key, value) in [
                ("user.email", "pilcrow@example.org"),
                ("user.name", "Pilcrow Test"),
                ("core.autocrlf", "false"),
                ("commit.gpgsign", "false"),
                ("core.hooksPath", ".git/no-hooks"),
            ] {
                test.0.git(&["config", "--local", key, value]).unwrap();
            }
            test
        }
    }

    fn commit_file(repo: &Repo, path: &str, text: &str) {
        fs::write(repo.0.join(path), text).unwrap();
        repo.git(&["add", "--", path]).unwrap();
        repo.git(&["commit", "-m", text]).unwrap();
    }

    fn tracking_pair() -> (Fixture, Fixture) {
        let remote = Fixture::new();
        let local = Fixture::new();
        commit_file(&remote.0, "base", "initial\n");
        let repo = &local.0;
        repo.git(&["remote", "add", "mirror", remote.0 .0.to_str().unwrap()])
            .unwrap();
        repo.git(&["fetch", "mirror"]).unwrap();
        repo.git(&["switch", "-c", "topic", "--track", "mirror/main"])
            .unwrap();
        (remote, local)
    }

    #[test]
    fn ignored_changes_unstage_files_without_changing_the_worktree_and_can_be_included_again() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let tracked = "notes [1].md";
        let untracked = "scratch notes.md";
        commit_file(repo, tracked, "original\n");
        fs::write(repo.0.join(tracked), "staged\n").unwrap();
        repo.git(&["add", "--", tracked]).unwrap();
        fs::write(repo.0.join(tracked), "staged\nlocal edit\n").unwrap();
        fs::write(repo.0.join(untracked), "scratch\n").unwrap();
        let paths = vec![tracked.into(), untracked.into()];

        repo.execute(Action::SetIgnored {
            paths: paths.clone(),
            ignored: true,
        })
        .unwrap();
        assert_eq!(
            repo.git(&["show", &format!(":{tracked}")]).unwrap(),
            "original\n"
        );
        assert_eq!(
            fs::read_to_string(repo.0.join(tracked)).unwrap(),
            "staged\nlocal edit\n"
        );
        assert_eq!(
            fs::read_to_string(repo.0.join(untracked)).unwrap(),
            "scratch\n"
        );
        assert!(repo
            .status()
            .unwrap()
            .contains(&format!("?? {untracked}\0")));
        assert_eq!(
            Repo(repo.0.clone()).ignored_changes().unwrap(),
            BTreeSet::from([tracked.into(), untracked.into()])
        );
        assert!(repo
            .move_files(&[tracked, untracked], true)
            .unwrap_err()
            .contains("out of Ignored"));

        repo.git(&["add", "--", tracked]).unwrap();
        assert!(repo.status().unwrap().contains(&format!("M  {tracked}\0")));
        repo.move_files(&[tracked], false).unwrap();
        repo.execute(Action::SetIgnored {
            paths,
            ignored: false,
        })
        .unwrap();
        assert!(repo.ignored_changes().unwrap().is_empty());
        repo.move_files(&[tracked, untracked], true).unwrap();
        assert!(repo
            .status()
            .unwrap()
            .contains(&format!("A  {untracked}\0")));
    }

    #[test]
    fn ignored_changes_preserve_first_commit_additions_and_reject_conflicts() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let path = "notes";
        fs::write(repo.0.join(path), "first\n").unwrap();
        repo.git(&["add", "--", path]).unwrap();
        let set_ignored = |ignored| {
            repo.execute(Action::SetIgnored {
                paths: vec![path.into()],
                ignored,
            })
        };
        set_ignored(true).unwrap();
        assert!(repo.status().unwrap().contains("?? notes\0"));
        set_ignored(false).unwrap();
        commit_file(repo, path, "first\n");
        repo.git(&["switch", "-c", "topic"]).unwrap();
        commit_file(repo, path, "topic\n");
        repo.git(&["switch", "main"]).unwrap();
        commit_file(repo, path, "main\n");
        assert!(repo.git(&["merge", "topic"]).is_err());
        assert!(set_ignored(true).is_err());
        assert!(repo.status().unwrap().contains("UU notes\0"));
        assert!(repo.ignored_changes().unwrap().is_empty());
    }

    #[test]
    fn force_delete_only_removes_local_branches_not_checked_out_in_any_worktree() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        commit_file(repo, "base", "initial");
        repo.git(&["switch", "-c", "topic"]).unwrap();
        commit_file(repo, "topic", "unmerged");
        let delete = |name: &str, remote, force| {
            repo.execute(Action::Delete {
                name: name.into(),
                remote,
                force,
            })
        };
        assert!(delete("topic", false, true).is_err());
        repo.git(&["switch", "main"]).unwrap();
        let error = delete("topic", false, false).unwrap_err();
        assert!(error
            .lines()
            .next()
            .unwrap()
            .to_lowercase()
            .starts_with("error: the branch 'topic' is not fully merged"));
        repo.git(&["worktree", "add", "linked", "topic"]).unwrap();
        assert!(delete("topic", false, true).is_err());
        repo.git(&["worktree", "remove", "linked"]).unwrap();
        assert!(delete("origin/topic", true, true)
            .unwrap_err()
            .contains("only available for local branches"));
        delete("topic", false, true).unwrap();
        assert!(repo
            .git(&["show-ref", "--verify", "refs/heads/topic"])
            .is_err());
        repo.git(&["branch", "merged"]).unwrap();
        delete("merged", false, false).unwrap();
    }

    #[test]
    fn update_branch_respects_upstream_and_leaves_active_worktree_alone() {
        let (remote, local) = tracking_pair();
        let repo = &local.0;
        let update = || {
            repo.execute(Action::UpdateBranch {
                name: "topic".into(),
                upstream: "mirror/main".into(),
            })
        };
        assert!(update().is_err());
        repo.git(&["switch", "-c", "work"]).unwrap();
        fs::write(repo.0.join("base"), "editing").unwrap();
        repo.git(&["add", "base"]).unwrap();
        let before = repo.status().unwrap();
        commit_file(&remote.0, "incoming", "next");
        update().unwrap();
        assert_eq!(repo.status().unwrap(), before);
        assert_eq!(repo.git(&["show", "topic:incoming"]).unwrap(), "next");
        assert!(!repo.0.join("incoming").exists());
        assert!(repo.update_branch("topic", "other/main").is_err());
        repo.git(&["worktree", "add", "linked", "topic"]).unwrap();
        let linked = Repo(repo.0.join("linked"));
        commit_file(&linked, "local", "diverged");
        commit_file(&remote.0, "incoming", "more");
        assert!(update().unwrap_err().contains("checked out"));
        repo.git(&["worktree", "remove", "linked"]).unwrap();
        assert!(update().unwrap_err().contains("fast-forward"));
        assert_eq!(repo.git(&["show", "topic:local"]).unwrap(), "diverged");
    }

    #[test]
    fn smart_pull_preserves_partial_staging_untracked_files_and_existing_stashes() {
        let (remote, local) = tracking_pair();
        let repo = &local.0;
        let file = repo.0.join("base");
        fs::write(&file, "older").unwrap();
        repo.git(&["stash", "push"]).unwrap();
        let older = repo.git(&["stash", "list"]).unwrap();
        fs::write(&file, "staged").unwrap();
        repo.git(&["add", "base"]).unwrap();
        fs::write(&file, "edited").unwrap();
        fs::write(repo.0.join("new"), "keep").unwrap();
        for rebase in [false, true] {
            let incoming = if rebase { "second" } else { "first" };
            commit_file(&remote.0, "incoming", incoming);
            repo.execute(Action::Pull {
                rebase,
                smart: true,
            })
            .unwrap();
            assert_eq!(repo.git(&["show", "HEAD:incoming"]).unwrap(), incoming);
            assert_eq!(repo.git(&["show", ":base"]).unwrap(), "staged");
            assert_eq!(fs::read_to_string(&file).unwrap(), "edited");
            assert_eq!(fs::read_to_string(repo.0.join("new")).unwrap(), "keep");
            assert_eq!(repo.git(&["stash", "list"]).unwrap(), older);
        }
        repo.git(&["remote", "remove", "mirror"]).unwrap();
        assert!(repo.pull(false, true).is_err());
        assert_eq!(repo.git(&["show", ":base"]).unwrap(), "staged");
        assert_eq!(fs::read_to_string(file).unwrap(), "edited");
        assert_eq!(repo.git(&["stash", "list"]).unwrap(), older);
    }

    #[test]
    fn smart_pull_resumes_restoration_after_merge_continue_or_rebase_abort() {
        for rebase in [false, true] {
            let (remote, local) = tracking_pair();
            let repo = &local.0;
            commit_file(repo, "base", "local\n");
            commit_file(&remote.0, "base", "remote\n");
            fs::write(repo.0.join("new"), "keep").unwrap();
            assert!(repo.pull(rebase, true).is_err());
            let operation = repo.operation().unwrap().unwrap();
            assert!(!repo.0.join("new").exists());
            if !rebase {
                fs::write(repo.0.join("base"), "resolved").unwrap();
                repo.git(&["add", "base"]).unwrap();
            }
            repo.execute(Action::Finish {
                operation,
                abort: rebase,
            })
            .unwrap();
            assert_eq!(fs::read_to_string(repo.0.join("new")).unwrap(), "keep");
            assert!(repo.git(&["stash", "list"]).unwrap().is_empty());
        }
    }

    #[test]
    fn smart_pull_keeps_recovery_stash_on_apply_conflict() {
        let (remote, local) = tracking_pair();
        let repo = &local.0;
        fs::write(repo.0.join("base"), "local\n").unwrap();
        commit_file(&remote.0, "base", "incoming\n");
        assert!(repo.pull(false, true).unwrap_err().contains("was kept"));
        assert_eq!(repo.git(&["show", "stash:base"]).unwrap(), "local\n");
        assert_eq!(repo.git(&["show", "HEAD:base"]).unwrap(), "incoming\n");
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0 .0);
        }
    }

    #[test]
    fn browser_urls_convert_network_remotes_without_forwarding_credentials() {
        for (remote, expected) in [
            (
                "https://user:token@example.org:8443/group/repo.git/?token=secret#ref",
                "https://example.org:8443/group/repo",
            ),
            (
                "ssh://git@example.org:2222/group/nested/repo.git",
                "https://example.org/group/nested/repo",
            ),
            (
                "git@example.org:group/repo.git",
                "https://example.org/group/repo",
            ),
            (
                "git://example.org/group/my%20repo.git",
                "https://example.org/group/my%20repo",
            ),
        ] {
            assert_eq!(remote_browser_url(remote).unwrap().as_str(), expected);
        }
        for remote in [
            "C:/repos/test.git",
            "../test.git",
            "file:///test.git",
            "ext::command",
            "https://example.org/",
        ] {
            assert!(remote_browser_url(remote).is_none(), "{remote}");
        }
    }

    #[test]
    fn browser_uses_branch_remote_then_origin_then_other_remotes() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        assert!(repo.browser_url().is_err());
        repo.git(&["remote", "add", "mirror", "git@example.org:mirror/repo.git"])
            .unwrap();
        repo.git(&[
            "remote",
            "add",
            "origin",
            "https://example.org/origin/repo.git",
        ])
        .unwrap();
        assert_eq!(repo.browser_url().unwrap().path(), "/origin/repo");
        repo.git(&["config", "branch.main.remote", "mirror"])
            .unwrap();
        assert_eq!(repo.browser_url().unwrap().path(), "/mirror/repo");
        repo.git(&["config", "branch.main.remote", "."]).unwrap();
        repo.git(&["remote", "set-url", "origin", "../local-repo"])
            .unwrap();
        assert_eq!(repo.browser_url().unwrap().path(), "/mirror/repo");
    }

    #[test]
    fn popup_moves_only_the_selected_edit_even_with_nearby_changes() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let path = "notes [1].md";
        let file = repo.0.join(path);
        let toggle = |staged, untracked, start, before: &str, after: &str| {
            repo.execute(Action::LineHunk {
                path: path.into(),
                staged,
                untracked,
                start,
                before: before.into(),
                after: after.into(),
            })
        };
        let original = "a\nb\nc\nd";
        fs::write(&file, original).unwrap();
        toggle(false, true, 0, "", original).unwrap();
        toggle(true, false, 0, "", original).unwrap();
        assert!(repo.git(&["ls-files"]).unwrap().is_empty());
        repo.git(&["add", "."]).unwrap();
        repo.git(&["commit", "-m", "initial"]).unwrap();
        let edited = "extra\na\nb\ninsert\nc\nchanged";
        fs::write(&file, edited).unwrap();
        toggle(false, false, 2, "", "insert\n").unwrap();
        assert_eq!(line_bases(&file).unwrap()[1], "a\nb\ninsert\nc\nd");
        assert!(toggle(false, false, 4, "d", "stale").is_err());
        toggle(false, false, 4, "d", "changed").unwrap();
        toggle(true, false, 2, "", "insert\n").unwrap();
        assert_eq!(line_bases(&file).unwrap()[1], "a\nb\nc\nchanged");
        toggle(true, false, 3, "d", "changed").unwrap();
        assert_eq!(line_bases(&file).unwrap()[1], original);
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
        fs::write(&file, "a\nc\nd").unwrap();
        toggle(false, false, 1, "b\n", "").unwrap();
        assert_eq!(line_bases(&file).unwrap()[1], "a\nc\nd");
        toggle(true, false, 1, "b\n", "").unwrap();
        assert_eq!(line_bases(&file).unwrap()[1], original);
    }

    #[test]
    fn editor_bases_follow_staging_in_nested_folders() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let file = repo.0.join("folder/notes [1].md");
        fs::create_dir(file.parent().unwrap()).unwrap();
        fs::write(&file, "first\n").unwrap();
        assert_eq!(line_bases(&file).unwrap(), ["", ""]);
        repo.git(&["add", "."]).unwrap();
        assert_eq!(line_bases(&file).unwrap(), ["", "first\n"]);
        repo.git(&["commit", "-m", "initial"]).unwrap();
        fs::write(&file, "second\n").unwrap();
        repo.git(&["add", "."]).unwrap();
        fs::write(&file, "third\n").unwrap();
        assert_eq!(line_bases(&file).unwrap(), ["first\n", "second\n"]);
        repo.git(&["commit", "-m", "next"]).unwrap();
        assert_eq!(line_bases(&file).unwrap(), ["second\n", "second\n"]);
    }

    #[test]
    fn stage_and_reverse_one_hunk_without_touching_worktree() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let path = "notes [1].md";
        let file = repo.0.join(path);
        let original = (1..=25).map(|i| format!("Line {i}\n")).collect::<String>();
        fs::write(&file, &original).unwrap();
        repo.execute(Action::MoveFiles {
            paths: vec![path.into()],
            staged: true,
        })
        .unwrap();
        repo.git(&["commit", "-m", "base"]).unwrap();
        let edited = original
            .replace("Line 2\n", "First\n")
            .replace("Line 23\n", "Second\n");
        fs::write(&file, &edited).unwrap();
        let apply = |staged, index, diff| {
            repo.execute(Action::Hunk {
                path: path.into(),
                staged,
                untracked: false,
                index,
                diff,
            })
        };
        let diff = repo.diff(path, false, false).unwrap();
        apply(false, 1, diff.clone()).unwrap();
        let staged = repo.diff(path, true, false).unwrap();
        assert!(staged.contains("+Second") && !staged.contains("+First"));
        assert!(apply(false, 0, diff).is_err());
        apply(true, 0, staged).unwrap();
        assert!(repo.diff(path, true, false).unwrap().is_empty());
        assert_eq!(fs::read_to_string(file).unwrap(), edited);
    }

    #[test]
    fn revert_only_the_selected_side_of_a_partially_staged_file() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let path = "notes [1].md";
        let file = repo.0.join(path);
        let original = (1..=25).map(|i| format!("Line {i}\n")).collect::<String>();
        fs::write(&file, &original).unwrap();
        repo.git(&["add", "--", path]).unwrap();
        repo.git(&["commit", "-m", "base"]).unwrap();
        let staged = original.replace("Line 2\n", "Staged\n");
        let both = staged.replace("Line 23\n", "Unstaged\n");
        fs::write(&file, &staged).unwrap();
        repo.git(&["add", "--", path]).unwrap();
        fs::write(&file, &both).unwrap();
        repo.revert_file(path, false, 'M').unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), staged);
        assert!(repo.diff(path, true, false).unwrap().contains("+Staged"));

        let overlap = staged.replace("Staged", "Overlapping");
        fs::write(&file, &overlap).unwrap();
        assert!(repo.revert_file(path, true, 'M').is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), overlap);
        assert!(repo.diff(path, true, false).unwrap().contains("+Staged"));

        fs::write(&file, &both).unwrap();
        repo.revert_file(path, true, 'M').unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            original.replace("Line 23\n", "Unstaged\n")
        );
        assert!(repo.diff(path, true, false).unwrap().is_empty());
        assert!(repo.revert_file(path, true, 'M').is_err());
        repo.revert_file(path, false, 'M').unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), original);

        repo.git(&["rm", "--", path]).unwrap();
        repo.revert_file(path, true, 'D').unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), original);
        assert!(repo.diff(path, true, false).unwrap().is_empty());
    }

    #[test]
    fn move_only_selected_literal_paths_before_and_after_first_commit() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let paths = ["[a].txt", "-file with spaces", "a.txt"];
        let move_files = |staged| {
            repo.execute(Action::MoveFiles {
                paths: paths[..2].iter().map(|p| p.to_string()).collect(),
                staged,
            })
            .unwrap()
        };
        for value in ["new", "edited"] {
            for path in paths {
                fs::write(repo.0.join(path), value).unwrap();
            }
            move_files(true);
            let names = repo
                .git(&["diff", "--cached", "--name-only", "-z"])
                .unwrap();
            assert_eq!(names, "-file with spaces\0[a].txt\0");
            move_files(false);
            assert!(repo
                .git(&["diff", "--cached", "--name-only"])
                .unwrap()
                .is_empty());
            assert_eq!(fs::read_to_string(repo.0.join(paths[0])).unwrap(), value);
            if value == "new" {
                repo.git(&["add", "."]).unwrap();
                repo.git(&["commit", "-m", "base"]).unwrap();
            }
        }
    }

    #[test]
    fn log_includes_remote_only_commits_and_preserves_parent_order() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let file = repo.0.join("file.txt");
        let commit = |value: &str| {
            fs::write(&file, value).unwrap();
            repo.git(&["add", "."]).unwrap();
            repo.git(&["commit", "-m", value]).unwrap();
            repo.git(&["rev-parse", "HEAD"]).unwrap().trim().to_owned()
        };
        let base = commit("base");
        repo.git(&["switch", "--detach"]).unwrap();
        let a = commit("first");
        let b = commit("second");
        let remote = "refs/remotes/origin/refactor_authentication";
        repo.git(&["update-ref", remote, &b]).unwrap();
        repo.git(&["switch", "main"]).unwrap();
        let log = |filter: &str| {
            repo.execute(Action::Log {
                filter: filter.into(),
                limit: 300,
            })
            .unwrap()
        };
        let all = log("all");
        assert_eq!(all.lines().count(), 3);
        assert!(all.starts_with(&format!("{b}\0{a}\0")));
        assert!(all.contains(remote));
        assert!(all.contains("HEAD -> refs/heads/main"));
        assert_eq!(log("local").lines().count(), 1);
        assert_eq!(log("current").lines().count(), 1);
        assert_eq!(log("remote"), log(remote));
        assert!(log("remote").starts_with(&b));
        assert!(repo
            .execute(Action::CommitDetails { hash: b.clone() })
            .unwrap()
            .contains("file.txt"));
        assert_eq!(repo.git(&["rev-parse", "HEAD"]).unwrap().trim(), base);
        repo.execute(Action::CherryPick {
            hashes: vec![a.clone(), b.clone()],
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "second");
        repo.execute(Action::Revert { hashes: vec![b, a] }).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "base");
    }

    #[test]
    fn range_keeps_target_and_adds_one_commit() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let file = repo.0.join("notes.md");
        for value in ["keep", "first", "second"] {
            fs::write(&file, value).unwrap();
            repo.git(&["add", "--", "notes.md"]).unwrap();
            repo.git(&["commit", "-m", value]).unwrap();
        }
        let hash = repo
            .git(&["rev-parse", "HEAD~2"])
            .unwrap()
            .trim()
            .to_owned();
        repo.execute(Action::Range { hash }).unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "keep");
        assert_eq!(
            repo.git(&["rev-list", "--count", "HEAD"]).unwrap().trim(),
            "4"
        );
    }

    #[test]
    fn stale_resolution_cannot_overwrite_external_edits() {
        let fixture = Fixture::new();
        let repo = &fixture.0;
        let file = repo.0.join("app.js");
        let commit = |text: &str| {
            fs::write(&file, text).unwrap();
            repo.git(&["add", "--", "app.js"]).unwrap();
            repo.git(&["commit", "-m", text]).unwrap();
        };
        commit("base");
        repo.git(&["switch", "-c", "feature"]).unwrap();
        commit("incoming");
        repo.git(&["switch", "main"]).unwrap();
        commit("local");
        assert!(repo
            .execute(Action::Merge {
                name: "feature".into(),
                squash: false
            })
            .is_err());
        assert_eq!(repo.operation().unwrap().as_deref(), Some("merge"));
        let original = repo.conflict("app.js").unwrap().1;
        fs::write(&file, "external").unwrap();
        let resolve = |original| {
            repo.execute(Action::Resolve {
                path: "app.js".into(),
                original,
                result: "combined".into(),
            })
        };
        assert!(resolve(original).is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "external");
        resolve("external".into()).unwrap();
        repo.execute(Action::Finish {
            operation: "merge".into(),
            abort: false,
        })
        .unwrap();
        assert_eq!(repo.git(&["show", "HEAD:app.js"]).unwrap(), "combined");
    }
}
