# Pilcrow

Pilcrow is a minimal, tabbed desktop text editor for notes and code..

**[Download the latest release](https://github.com/Alkon23/pilcrow/releases/latest)** — choose the installer for Windows 11 x64 or the AppImage for Linux x64. On Linux, make the AppImage executable before opening it.

**[See full changelog](CHANGELOG.md)** - summary of all changes made to the application per release and upcoming changes

## Quick tour

### Markdown preview

Open a `.md` file and select **Split Screen** to see the rendered Markdown beside your edits. Choose **Full Preview** to read the document or **Full Text** to return to the source.

![Pilcrow showing Markdown source on the left and the rendered Field notes document on the right.](docs/screenshots/markdown-preview.png)

### Syntax highlighting

Open a supported file to highlight keywords, strings, and comments automatically. The language selector defaults to **Auto** and remembers per-tab overrides. Change window and syntax colors under **Settings → Edit theme**.

![Pilcrow showing a JavaScript file with syntax highlighting, line numbers, tabs, and the folder sidebar.](docs/screenshots/javascript-highlighting.png)

### Git integration

With Git installed and on your `PATH`, open a repository folder and select **Git** in the sidebar. Browse the commit graph across branches, review staged and unstaged changes, and stage a whole file or an individual hunk.

![Overlapping Pilcrow windows: the Git log behind shows merge commits and unmerged branches; the diff in front shows staged and unstaged files and a Stage hunk button.](docs/screenshots/git-integration.png)

## Files and recovery

The first `Ctrl+S` on a draft asks where to save it. Named files remain in their chosen locations. With Auto-save off, recovery copies protect pending edits without writing them to the named file.

Pilcrow keeps its own data in `%USERPROFILE%\.pilcrow` on Windows and `~/.pilcrow` on Linux: settings in `config.json`, theme customizations in `theme.json`, tab state in `session.json`, and unsaved content in `drafts/` or `recovery/`.

## Build on Windows

Use Node.js 22.12 or later in the Node 22 line, Rust stable with the MSVC target, Visual Studio C++ Build Tools with a Windows SDK, and WebView2.

```powershell
npm ci
npm run tauri -- build -- --locked
```

The app is `src-tauri/target/release/pilcrow.exe`. Its installer is in `src-tauri/target/release/bundle/nsis/`. Use `npm run tauri dev` for a development window.
