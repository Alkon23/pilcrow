# pilcrow

## Build and verification

- From the repo root, use `npm ci`, then `npm run tauri dev` for the desktop app. The dev server is fixed to `127.0.0.1:1420`. `npm run dev` alone serves the UI but needs mocked Tauri IPC for browser-only tests.
- `npm run build` runs the frontend typecheck and bundle. There is no npm test or lint script; smoke-test desktop behavior in the Windows app. Rust formatting: `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`.
- Package with `npm run tauri -- build -- --locked` using Node 22, Rust stable with the x64 MSVC target, Visual Studio C++ Build Tools, a Windows SDK, and WebView2. The installer lands in `src-tauri/target/release/bundle/nsis/`. If Pilcrow is running from the build directory, use a separate `CARGO_TARGET_DIR` rather than stopping the user's session.
- On the existing Windows dev machine, if Cargo or MSVC is missing from `PATH`, check for `%LOCALAPPDATA%\Temp\opencode\pilcrow-build\build.ps1`. This local helper configures the temporary toolchain; run it from the repo root if present. It is not part of the checkout.

## Changelog

Update [CHANGELOG.md](CHANGELOG.md) with every change. Keep `## Upcoming changes` first, even when empty.

1. Before recording new work, compare `version` in `package.json` with the first version heading below `## Upcoming changes`.
2. If they differ, rename the existing `## Upcoming changes` heading to `## <version>` using the version from `package.json`. Keep its entries under that heading and insert a fresh `## Upcoming changes` above it.
3. Whether or not the version changed, record the new work under `## Upcoming changes`. Use concise bullets under `### Added`, `### Changed`, `### Fixed`, or `### Removed` as needed. Combine related changes and avoid duplicates.

Keep releases newest first. Use version numbers only, without dates or a `v` prefix. Never guess the next version. Keep all earlier history through `1.0.0` together under `## 1.0.0`.

## Change boundaries

- `src/main.ts` reuses one CodeMirror view, swapping in each tab's editor state from `src/features/workspace/workspace.ts`. Add keyboard commands through `src/features/customization/shortcuts.ts` so users can remap them; test Ctrl+Alt changes with left Alt and AltGr on Windows.
- `src/features/workspace/workspace.ts` coordinates save, autosave, and recovery; `src-tauri/src/files.rs` implements the disk operations and loads workspace JSON. State is under `%USERPROFILE%\.pilcrow`, including `shortcuts.json`. For native smoke tests, launch with an isolated `USERPROFILE` and no other Pilcrow process so single-instance forwarding cannot reach the user's session.
- Explorer's **Show more options → Open with Pilcrow** comes from `src-tauri/windows/explorer-hooks.nsh`. Test installer and uninstaller changes using the NSIS bundle, not the standalone executable. Preserve file defaults; Tauri's NSIS `fileAssociations` writes extension defaults. Cold launch and already-running launches both use `src-tauri/src/main.rs`.
- `.github/workflows/release.yml` bumps project versions on manual dispatch and generates `src-tauri/tauri.release.json` for signed builds. Tag pushes still require the checked-in version to match. Keep updater endpoints out of the base config; see `README.md` for release setup and recovery.

## Code readability and maintainability

- Prioritize human readability over brevity and token efficiency.
- Always use curly braces for control flow statements, even when the body contains a single statement.
- Use meaningful, descriptive variable and function names.
- Avoid single-letter identifiers and unnecessary abbreviations.
- Separate logical blocks with blank lines.
- Write one statement per line.
- Avoid dense one-liners and nested ternary expressions.
- Use consistent whitespace around operators and expressions.
- Prefer explicit, straightforward control flow.
- Never sacrifice readability to reduce the number of lines.
- Review generated code for readability before finishing.
