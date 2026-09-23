# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Native metadata tracker v2**: An isolated TUI plugin and responsive `st` CLI
  under `v2/`, with lifecycle migration, priorities, terminal recovery intent,
  archive/stash commands and event-driven Polybar and window navigation.
- **Daemon-only contract coverage**: Package and runtime-graph tests reject retired
  tracker writers while verifying packed RPC CLI and publisher entrypoints.
- **Row highlight**: Subtle full-width background highlight on the selected row for better visual tracking
- **Search functionality**: Press `/` to search sessions by title or project (case-insensitive)
- **Comprehensive test suite**: 59 tests covering core logic, UI, and database operations
- **Modular architecture**: Split CLI into `core`, `ui`, and `db` modules for maintainability
- **Architecture documentation**: Added `ARCHITECTURE.md` with detailed technical docs
- **Contributing guide**: Added `CONTRIBUTING.md` for contributors
- **TypeScript types**: Full type safety with explicit types throughout

### Changed
- **Rust reconciler ownership**: The OpenCode plugin is now a bounded observation
  publisher and `sessions-track`/`st` are daemon RPC consumers. The Rust daemon
  exclusively owns session state, SQLite writes, historical backfill, and snapshot
  projection.
- **Source-authoritative titles**: Title-bearing queries now resolve titles from
  OpenCode at query time, fixing historical `(untitled)` rows when their source
  row exists. Missing or deleted source rows remain `(untitled)`; unavailable,
  busy, corrupt, or incompatible sources fail explicitly. Paged snapshots retain
  their initial resolved titles, while the local title column remains rollback-only.
- **Historical safety**: Read-only legacy/OpenCode backfill preserves durable intent
  and historical metadata without promoting imported rows to live state.
- **Installation remains explicit**: This package does not automatically install,
  enable, start, or cut over the daemon.
- **Default filter is now the current directory**: The CLI shows only the current directory's sessions by default (interactive and `--list`). Use the new `--all`/`-a` flag to show all projects; press `a` in interactive mode to toggle. `--current`/`-c` is kept as a backward-compatible alias of the default.
- **Refactored CLI**: Separated business logic, UI, and database concerns into modules
- **Improved separator calculation**: Separators now recalculate correctly after search
- **Better state management**: Introduced `ViewState` type for cleaner state handling

### Fixed
- **OpenCode session commands**: Restored `/archive-session` and
  `/stash-session` through reconciler RPC, preserving daemon-only state ownership.
- **Question tool waiting state**: Sessions where the agent uses OpenCode's native `question` tool now surface as waiting-for-user (same as permission prompts — waiting state with priority) instead of staying busy. Hooks the `question.asked` / `question.v2.asked` events and routes them through the same fact-writer as `permission.asked`.
- **Search filter bug**: Fixed issue where clearing search query didn't show results
- **Separator indexing**: Fixed separators appearing at wrong positions in filtered views

### Removed
- **Legacy tracker ownership**: Removed the TypeScript tracker database wrapper,
  schema/view, SQLite fact writers, Polybar trigger, and their obsolete tests.

## [0.1.0] - 2026-07-06

### Added
- Initial release
- OpenCode plugin for automatic session tracking
- Interactive CLI with vim-style keybindings
- Status cycling: open → stash → closed → reopen
- Project filtering
- Custom commands: `/archive-session`, `/stash-session`
- SQLite database for session persistence
- Scroll indicators for long session lists
- Confirmation prompts for opening sessions
- Alternate screen buffer for clean terminal UX

[Unreleased]: https://github.com/Ithril-Laydec/opencode-session-tracker/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Ithril-Laydec/opencode-session-tracker/releases/tag/v0.1.0
