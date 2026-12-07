# pilcrow

pilcrow is a minimal, tabbed text editor. Releases include an installer for Windows 11 x64 and an AppImage for Linux x64. On Linux, make the downloaded AppImage executable before opening it.

## Build on Windows

Use Node.js 22.12 or later in the Node 22 line, Rust stable with the MSVC target, Visual Studio C++ Build Tools with a Windows SDK, and WebView2.

```powershell
npm ci
npm run tauri -- build -- --locked
```

The app is `src-tauri/target/release/pilcrow.exe`. Its installer is in `src-tauri/target/release/bundle/nsis/`. Use `npm run tauri dev` for a development window.

## Files and recovery

Window and syntax colors can be edited in **Settings → Edit theme**. The language selector defaults to **Auto** and remembers per-tab overrides. Switch to Markdown to enable the preview.

pilcrow keeps its own data in `%USERPROFILE%\.pilcrow` on Windows and `~/.pilcrow` on Linux: settings in `config.json`, theme customizations in `theme.json`, tab state in `session.json`, and unsaved content in `drafts/` or `recovery/`. The first `Ctrl+S` on a draft asks where to save it. Named files remain in their chosen locations. With Auto-save off, recovery copies protect pending edits without writing them to the named file.

## Publish a release

The [release workflow](.github/workflows/release.yml) expects a public GitHub release feed and a Tauri update signing key. Put the public key in the `TAURI_UPDATER_PUBLIC_KEY` repository variable and the private key and password in the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets.

Open **Actions → Release → Run workflow**, select the release branch, and enter an unused version such as `v0.2.0`. The workflow updates the project versions and lockfiles, builds both signed bundles, then pushes the version commit and tag together. The workflow needs permission to push to the selected branch and create the tag; a rejected push leaves both unchanged.

Review and publish the draft release with the Windows installer, Linux AppImage, their signatures, and `latest.json`. If the tag was pushed but draft creation or upload failed, download the `pilcrow-vX.Y.Z-release-assets` workflow artifact and attach its contents to a draft for that existing tag. Do not dispatch the same version again.

Pushing a tag is still supported; in that case, the version in the tagged commit must already match the tag. Local builds omit the update feed.
