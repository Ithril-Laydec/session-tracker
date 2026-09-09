use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::Duration,
};

use rusqlite::{params, Connection};

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let number = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-main-exit-{}-{number}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn child(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.path).unwrap();
    }
}

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_session-reconciler"))
}

fn wait_for_exit(mut child: Child) -> Option<Output> {
    for _ in 0..20 {
        if let Some(status) = child.try_wait().unwrap() {
            return Some(Output {
                status,
                stdout: Vec::new(),
                stderr: Vec::new(),
            });
        }
        thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    None
}

fn create_legacy_source(path: &Path) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE session_status(
                session_id TEXT PRIMARY KEY, project TEXT, title TEXT, status TEXT, cost,
                priority INTEGER, terminal_open INTEGER, kitty_pid INTEGER, i3_mark TEXT,
                workspace_i3 INTEGER, cwd TEXT, branch TEXT, profile TEXT, last_idle_at TEXT,
                created_at TEXT NOT NULL
            );",
        )
        .unwrap();
    database
        .execute(
            "INSERT INTO session_status VALUES (
                'ses-legacy', '/legacy', 'Legacy', 'open', 1.5, 4, 1, 10, 'old-mark',
                13, '/legacy', 'main', 'personal', 'legacy-live-fact', '2024-01-01T00:00:00Z'
            )",
            [],
        )
        .unwrap();
}

fn create_opencode_source(path: &Path) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE migration(id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage', 1);
             CREATE TABLE session(
                id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                title TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
                time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
             );",
        )
        .unwrap();
    database
        .execute(
            "INSERT INTO session VALUES ('ses-history', NULL, '/history', 'History', 2.5, ?1, ?2)",
            params![1_704_067_200_000_i64, 1_704_067_201_000_i64],
        )
        .unwrap();
}

fn import_command(temp: &TempDir, legacy: &Path, opencode: &Path, destination: &Path) -> Command {
    let mut command = binary();
    command
        .arg("import")
        .env_clear()
        .env("SESSION_RECONCILER_RUNTIME_DIR", temp.child("runtime"))
        .env("SESSION_RECONCILER_DATA_PATH", destination)
        .env("SESSION_RECONCILER_LEGACY_DATA_PATH", legacy)
        .env("SESSION_RECONCILER_OPENCODE_DATA_PATH", opencode);
    command
}

#[test]
fn binary_exits_nonzero_when_required_runtime_configuration_is_missing() {
    let output = binary().arg("daemon").env_clear().output().unwrap();

    assert!(!output.status.success());
    assert!(String::from_utf8(output.stderr)
        .unwrap()
        .contains("session-reconciler configuration error: MissingRuntimeDirectory"));
}

#[test]
fn binary_exits_nonzero_when_daemon_startup_cannot_create_its_data_parent() {
    let temporary = TempDir::new();
    let blocker = temporary.path().join("not-a-directory");
    fs::write(&blocker, "blocker").unwrap();
    let output = binary()
        .arg("daemon")
        .env(
            "SESSION_RECONCILER_RUNTIME_DIR",
            temporary.path().join("runtime"),
        )
        .env(
            "SESSION_RECONCILER_DATA_PATH",
            blocker.join("session-reconciler.db"),
        )
        .output()
        .unwrap();

    assert!(!output.status.success());
    assert!(String::from_utf8(output.stderr)
        .unwrap()
        .contains("session-reconciler stopped:"));
}

#[test]
fn help_and_invalid_commands_are_side_effect_free_and_daemon_is_the_only_foreground_command() {
    let temporary = TempDir::new();
    let runtime = temporary.child("runtime");
    let data = temporary.child("data/session-reconciler.db");
    let blocker = temporary.child("not-a-directory");
    fs::write(&blocker, "blocker").unwrap();

    for argument in ["--help", "help"] {
        let output = binary().arg(argument).env_clear().output().unwrap();
        assert!(output.status.success(), "{argument} must exit successfully");
        assert!(String::from_utf8(output.stdout)
            .unwrap()
            .contains("Usage: session-reconciler <daemon|import|help|artifact-info>"));
    }
    assert!(!runtime.exists());
    assert!(!data.exists());

    for arguments in [vec![], vec!["unknown"]] {
        let output = binary()
            .args(arguments)
            .env_clear()
            .env("SESSION_RECONCILER_RUNTIME_DIR", &runtime)
            .env(
                "SESSION_RECONCILER_DATA_PATH",
                blocker.join("session-reconciler.db"),
            )
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8(output.stderr)
            .unwrap()
            .contains("Usage: session-reconciler <daemon|import|help|artifact-info>"));
    }
    assert!(!runtime.exists());
    assert!(!data.exists());

    for directory in [
        "home", "config", "cache", "state", "data", "runtime", "bin", "tmp",
    ] {
        fs::create_dir(temporary.child(directory)).unwrap();
    }
    let bin = temporary.child("bin");
    let environment = [
        ("HOME", temporary.child("home")),
        ("XDG_CONFIG_HOME", temporary.child("config")),
        ("XDG_CACHE_HOME", temporary.child("cache")),
        ("XDG_STATE_HOME", temporary.child("state")),
        ("XDG_DATA_HOME", temporary.child("data")),
        ("XDG_RUNTIME_DIR", runtime.clone()),
        ("SESSION_RECONCILER_RUNTIME_DIR", runtime.clone()),
        ("SESSION_RECONCILER_DATA_PATH", data.clone()),
        (
            "SESSION_RECONCILER_OPENCODE_DATA_PATH",
            temporary.child("data/opencode.db"),
        ),
        (
            "SESSION_RECONCILER_LEGACY_DATA_PATH",
            temporary.child("data/legacy.db"),
        ),
        ("PATH", bin.clone()),
        ("TMPDIR", temporary.child("tmp")),
    ];
    let mut command = binary();
    command.env_clear();
    // get_envs() omits inheritance; check env_clear before adding temporary paths.
    assert!(format!("{command:?}").starts_with("env -i "));
    command
        .arg("daemon")
        .envs(environment.iter().map(|(name, path)| (*name, path)))
        .current_dir(temporary.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    assert!(Path::new(command.get_program()).is_absolute());
    assert_eq!(command.get_current_dir(), Some(temporary.path()));
    assert_eq!(command.get_envs().count(), environment.len());
    let root = temporary.path().canonicalize().unwrap();
    for (name, path) in &environment {
        assert!(command
            .get_envs()
            .any(|(key, value)| key == *name && value == Some(path.as_os_str())));
        assert!(path.is_absolute() && path.starts_with(temporary.path()));
        let directory = if name.ends_with("_DATA_PATH") {
            path.parent().unwrap()
        } else {
            path.as_path()
        };
        assert!(directory.canonicalize().unwrap().starts_with(&root));
    }
    assert_eq!(
        std::env::split_paths(&bin).collect::<Vec<_>>(),
        vec![bin.clone()]
    );
    assert!(fs::read_dir(&bin).unwrap().next().is_none());
    let child = command.spawn().unwrap();
    assert!(
        wait_for_exit(child).is_none(),
        "daemon must remain foreground"
    );
}

#[test]
fn artifact_info_reports_the_installed_cli_and_paging_contract_without_runtime_state() {
    let temporary = TempDir::new();
    let runtime = temporary.child("runtime");
    let data = temporary.child("data/session-reconciler.db");

    let output = binary()
        .arg("artifact-info")
        .env_clear()
        .env("SESSION_RECONCILER_RUNTIME_DIR", &runtime)
        .env("SESSION_RECONCILER_DATA_PATH", &data)
        .output()
        .unwrap();

    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        concat!(
            "session-reconciler version=0.1.0\n",
            "cli=daemon,import,help,artifact-info\n",
            "paging_v1.operations=list_page,match_prefix_page,list_priority_page,restore_candidates_page,active_kitty_targets_page\n",
            "paging_v1.default_limit=100\n",
            "paging_v1.max_limit=250\n",
            "paging_v1.max_reply_bytes=65536\n",
        )
    );
    assert!(output.stderr.is_empty());
    assert!(!runtime.exists());
    assert!(!data.exists());
}

#[test]
fn import_command_runs_the_fail_closed_idempotent_cutover_without_creating_a_socket() {
    let temporary = TempDir::new();
    let legacy = temporary.child("legacy.db");
    let opencode = temporary.child("opencode.db");
    let destination = temporary.child("data/session-reconciler.db");
    create_legacy_source(&legacy);
    create_opencode_source(&opencode);
    let legacy_before = fs::read(&legacy).unwrap();
    let opencode_before = fs::read(&opencode).unwrap();

    let output = wait_for_exit(
        import_command(&temporary, &legacy, &opencode, &destination)
            .spawn()
            .unwrap(),
    )
    .expect("import must exit instead of starting the foreground daemon");
    assert!(output.status.success());
    assert!(!temporary.child("runtime/reconciler.sock").exists());
    let database = Connection::open(&destination).unwrap();
    assert_eq!(
        database
            .query_row("SELECT COUNT(*) FROM intent_session", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        database
            .query_row(
                "SELECT COUNT(*) FROM import_source WHERE marker_name = 'cutover-backfill-v2'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        2
    );
    assert_eq!(
        database
            .query_row(
                "SELECT COUNT(*) FROM import_marker WHERE name = 'cutover-backfill-v2'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );
    drop(database);
    assert_eq!(fs::read(&legacy).unwrap(), legacy_before);
    assert_eq!(fs::read(&opencode).unwrap(), opencode_before);

    let replay = wait_for_exit(
        import_command(&temporary, &legacy, &opencode, &destination)
            .spawn()
            .unwrap(),
    )
    .expect("idempotent import must exit instead of starting the foreground daemon");
    assert!(replay.status.success());
    let database = Connection::open(&destination).unwrap();
    assert_eq!(
        database
            .query_row("SELECT COUNT(*) FROM intent_session", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn import_command_fails_closed_when_the_configured_persisted_source_is_unavailable() {
    let temporary = TempDir::new();
    let legacy = temporary.child("legacy.db");
    let missing_opencode = temporary.child("missing-opencode.db");
    let destination = temporary.child("data/session-reconciler.db");
    create_legacy_source(&legacy);
    let legacy_before = fs::read(&legacy).unwrap();

    let output = wait_for_exit(
        import_command(&temporary, &legacy, &missing_opencode, &destination)
            .spawn()
            .unwrap(),
    )
    .expect("import failure must exit instead of starting the foreground daemon");

    assert!(!output.status.success());
    assert!(!temporary.child("runtime/reconciler.sock").exists());
    assert_eq!(fs::read(&legacy).unwrap(), legacy_before);
    let database = Connection::open(&destination).unwrap();
    assert_eq!(
        database
            .query_row("SELECT COUNT(*) FROM intent_session", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        database
            .query_row(
                "SELECT COUNT(*) FROM import_marker WHERE name = 'cutover-backfill-v2'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );
}
