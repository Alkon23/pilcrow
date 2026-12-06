# pilcrow

pilcrow is a minimal, tabbed text editor for Windows 11 x64. Open the installer from a release, or build it locally.

## Build on Windows

Use Node.js 22.12 or later in the Node 22 line, Rust stable with the MSVC target, Visual Studio C++ Build Tools with a Windows SDK, and WebView2.

```powershell
npm ci
npm run tauri -- build -- --locked
```

The app is `src-tauri/target/release/pilcrow.exe`. Its installer is in `src-tauri/target/release/bundle/nsis/`. Use `npm run tauri dev` for a development window.

## Files and recovery

Window and syntax colors can be edited in **Settings → Edit theme**. The language selector defaults to **Auto** and remembers per-tab overrides. Switch to Markdown to enable the preview.

pilcrow keeps its own data in `%USERPROFILE%\.pilcrow`: settings in `config.json`, theme customizations in `theme.json`, tab state in `session.json`, and unsaved content in `drafts/` or `recovery/`. The first `Ctrl+S` on a draft asks where to save it. Named files remain in their chosen locations. With Auto-save off, recovery copies protect pending edits without writing them to the named file.

## Publish a release

The [Windows release workflow](.github/workflows/release.yml) expects a public GitHub release feed and a Tauri update signing key. Put the public key in the `TAURI_UPDATER_PUBLIC_KEY` repository variable and the private key and password in the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets.

Update the version in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`, regenerate the lockfiles, then push a matching `vX.Y.Z` tag. The workflow prepares a draft release with the installer, signature, and `latest.json`. Publish the reviewed draft to enable update discovery. Local builds omit the feed.
