# Changelog

## Upcoming changes

### Added

- Split a tab to the right or below to move it into a new, resizable editor group. Each group has its own temporary tab, and the layout restores on startup.
- Drag tabs to reorder them, move them between groups, or preview a new split. Closing a group closes all its tabs and prompts before discarding unsaved changes.
- Single-click a file to preview it. Double-click the file or its temporary tab to keep it open, including files opened from the Git sidebar.
- Jump to a file by name or to a symbol in the current file, and navigate back and forward through recent locations.
- Locate search matches using markers.
- Reload an open file from disk.
- Drag files between the Staged, Unstaged, and Ignored groups in the Git sidebar.
- Toggle bold (Ctrl+B), italic (Ctrl+I), or strikethrough (Ctrl+T) on Markdown selections.
- Wrap selected text by typing an opening bracket, parenthesis, brace, angle bracket, quote, or backtick.

### Changed

- The tab bar starts after the workspace sidebar in both single and split layouts.
- Switch between source, split, and full preview with floating controls that stay clear of each panel’s minimap.

### Removed

- Removed the Select parent syntax shortcut to free Ctrl+I for Markdown italic.

## 1.5.2

### Changed

- The release workflow now publishes releases automatically.

### Fixed

- Fixed pasting from the clipboard into the terminal.

## 1.5.1

### Fixed

- The Ignored group in the Git sidebar now starts collapsed.

## 1.5.0

### Added

- Preview images, including SVG files, in the editor.
- Fetch Git updates automatically.

### Fixed

- Git now uses a normal pull when there are no local changes.

## 1.4.0

### Added

- Set Git changes aside in a separate Ignored group.

### Changed

- Expanded branch management in the Git sidebar.
- Split Settings and Tools into separate menus.

## 1.3.0

### Added

- Fold and unfold sections of code.
- Open the current Git repository in a browser from the Git sidebar.

## 1.2.0

### Added

- See Git changes directly in the editor and minimap.
- Identify files by their icons in the workspace.

## 1.1.0

### Added

- Added code completion and improved syntax highlighting.
- Scroll the minimap with the mouse wheel and preview `MARK` comments.

### Fixed

- Scrolling either the Markdown source or the preview now keeps the other view in sync.
- Folders now start collapsed when Pilcrow opens.

## 1.0.0

### Added

- Edit files in tabs, reopen recent documents, and recover unsaved drafts and edits across sessions.
- Enable auto-save and detect changes made to files outside Pilcrow.
- Browse folders in the sidebar, rename files, and reveal them in File Explorer.
- Navigate with the minimap, preview Markdown, and edit CSV files as tables.
- Customize fonts, themes, and keyboard shortcuts. Use automatic language detection or choose a language per tab.
- Run commands in the integrated terminal and work with Git repositories inside Pilcrow.
- Install Pilcrow on Windows or run the Linux AppImage.

### Fixed

- Removed the black bar that appeared when resizing the terminal.
- System notifications now dismiss automatically.
