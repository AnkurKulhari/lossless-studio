//! Lossless Studio desktop shell.
//!
//! Opens the React UI in a native window and runs the local FastAPI backend for it, so the app
//! needs no terminal windows:
//!
//! * On startup it starts the backend on `127.0.0.1:8000` (unless one already answers there) and
//!   opens the window (`"create": false` in `tauri.conf.json`) only once `GET /api/tracks`
//!   responds, so the page never requests the library from a backend that is still importing
//!   numpy and scipy.
//! * Debug builds run `../.venv/bin/python -m backend.api.app` from the repository root. Release
//!   builds look for a PyInstaller sidecar named `lossless-backend` next to the executable (what
//!   `bundle.externalBin` installs, see `tauri.sidecar.conf.json`), and fall back to the
//!   repository's virtualenv when it is missing, so a local `tauri build` still works.
//! * When the main window is destroyed, or the app exits any other way, the backend this app
//!   started is sent SIGTERM so uvicorn can shut down cleanly (SIGKILL after a grace period). A
//!   backend that was already running is left alone.

#[cfg(target_os = "macos")]
mod media;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};

const BACKEND_PORT: u16 = 8000;
/// Light enough to poll (one row), and it needs the database, so a 2xx means the API is really up.
const HEALTH_PATH: &str = "/api/tracks?limit=1";
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(150);
const STOP_GRACE: Duration = Duration::from_secs(5);
const SIDECAR_NAME: &str = "lossless-backend";
const MAIN_WINDOW: &str = "main";

/// The backend process this app started. `None` when a backend was already running or none could
/// be started.
struct Backend(Mutex<Option<Child>>);

fn log(message: &str) {
    eprintln!("[lossless-studio] {message}");
}

/// True when `GET /api/tracks` answers with a 2xx status. Plain `std` sockets, so the shell needs
/// no HTTP client crate.
fn backend_responds() -> bool {
    responds_2xx(SocketAddr::from(([127, 0, 0, 1], BACKEND_PORT)))
}

fn responds_2xx(addr: SocketAddr) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let timeout = Some(Duration::from_secs(2));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let request = format!(
        "GET {HEALTH_PATH} HTTP/1.0\r\nHost: {addr}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    // The start of the status line is enough: "HTTP/1.1 200".
    let mut head = [0u8; 12];
    stream.read_exact(&mut head).is_ok() && head.starts_with(b"HTTP/1.") && head[9] == b'2'
}

/// The command that starts the backend, or why there is none.
fn backend_command() -> Result<Command, String> {
    // frontend/src-tauri -> repository root.
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir.join("../..").canonicalize().unwrap_or_else(|_| manifest_dir.join("../.."));

    let from_venv = || {
        let python = repo_root.join(".venv/bin/python");
        python.is_file().then(|| {
            let mut cmd = Command::new(python);
            cmd.args(["-m", "backend.api.app"]).current_dir(&repo_root);
            cmd
        })
    };
    let from_sidecar = || {
        let path = std::env::current_exe().ok()?.parent()?.join(SIDECAR_NAME);
        path.is_file().then(|| Command::new(path))
    };

    let found = if cfg!(debug_assertions) {
        from_venv().or_else(from_sidecar)
    } else {
        from_sidecar().or_else(from_venv)
    };
    found.ok_or_else(|| {
        format!(
            "no backend to start: expected {} or a `{SIDECAR_NAME}` binary next to the app",
            repo_root.join(".venv/bin/python").display()
        )
    })
}

fn start_backend() -> Option<Child> {
    let mut cmd = match backend_command() {
        Ok(cmd) => cmd,
        Err(why) => {
            log(&why);
            return None;
        }
    };
    cmd.env("PYTHONUNBUFFERED", "1").stdin(Stdio::null());
    if cfg!(debug_assertions) {
        // Show the backend's log in the `tauri dev` terminal.
        cmd.stdout(Stdio::inherit()).stderr(Stdio::inherit());
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }
    match cmd.spawn() {
        Ok(child) => {
            log(&format!("started the backend (pid {})", child.id()));
            Some(child)
        }
        Err(err) => {
            log(&format!("could not start the backend: {err}"));
            None
        }
    }
}

/// True once the backend process we started has exited.
fn backend_exited(app: &AppHandle) -> bool {
    let state = app.state::<Backend>();
    let Ok(mut guard) = state.0.lock() else { return false };
    guard.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))))
}

/// Block until the API answers, the backend we started dies, or the timeout passes.
fn wait_for_backend(app: &AppHandle) {
    let started = Instant::now();
    loop {
        if backend_responds() {
            log(&format!("backend ready after {:.1} s", started.elapsed().as_secs_f32()));
            return;
        }
        if backend_exited(app) {
            log("the backend exited before it became ready; opening the window anyway");
            return;
        }
        if started.elapsed() >= READY_TIMEOUT {
            log("timed out waiting for the backend; opening the window anyway");
            return;
        }
        thread::sleep(POLL_INTERVAL);
    }
}

/// Create the main window from its `tauri.conf.json` entry and bring it to the front.
fn open_main_window(app: &AppHandle) {
    let Some(config) = app.config().app.windows.iter().find(|w| w.label == MAIN_WINDOW).cloned() else {
        log("tauri.conf.json has no window labelled `main`");
        return;
    };
    match WebviewWindowBuilder::from_config(app, &config).and_then(|builder| builder.build()) {
        Ok(window) => {
            let _ = window.set_focus();
        }
        Err(err) => log(&format!("could not open the window: {err}")),
    }
}

/// Ask the backend to exit (SIGTERM, so uvicorn closes the database and the scanner), and kill it
/// if it has not stopped after the grace period.
fn terminate(child: &mut Child, grace: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    // SAFETY: `kill` only sends a signal to a process id this app spawned and still owns.
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    #[cfg(not(unix))]
    let _ = child.kill();

    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            log("backend stopped");
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    log("backend did not stop in time; killing it");
    let _ = child.kill();
    let _ = child.wait();
}

/// Stop the backend this app started. Safe to call more than once.
fn stop_backend(app: &AppHandle) {
    let child = app.state::<Backend>().0.lock().ok().and_then(|mut guard| guard.take());
    if let Some(mut child) = child {
        terminate(&mut child, STOP_GRACE);
    }
}

// Restrict exports to new M3U8 files in Downloads. Never replace an existing playlist.
fn write_playlist(dir: &std::path::Path, name: &str, paths: &[String]) -> std::io::Result<PathBuf> {
    if paths.iter().any(|p| !p.starts_with('/') || p.contains(['\r', '\n', '\0'])) {
        return Err(std::io::Error::other("Expected absolute local music paths"));
    }
    let stem: String = name
        .chars()
        .filter(|c| !c.is_control() && !"/\\:".contains(*c))
        .take(60)
        .collect();
    let stem = stem.trim().trim_start_matches('.');
    let stem = if stem.is_empty() { "Playlist" } else { stem };
    for n in 1..=1000 {
        let suffix = if n == 1 { String::new() } else { format!(" ({n})") };
        let path = dir.join(format!("{stem}{suffix}.m3u8"));
        match std::fs::File::create_new(&path) {
            Ok(mut file) => {
                file.write_all(format!("#EXTM3U\n{}\n", paths.join("\n")).as_bytes())?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other("Choose another playlist name"))
}

#[tauri::command]
fn export_playlist(app: AppHandle, name: String, paths: Vec<String>) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    write_playlist(&dir, &name, &paths)
        .map(|file| file.display().to_string())
        .map_err(|e| e.to_string())
}

pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        export_playlist,
        media::audio_command,
        media::update_media
    ]);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.invoke_handler(tauri::generate_handler![export_playlist]);
    let app = builder
        .manage(Backend(Mutex::new(None)))
        .setup(|app| {
            if backend_responds() {
                log("a backend already answers on 127.0.0.1:8000; using it");
            } else if let Some(child) = start_backend() {
                if let Ok(mut guard) = app.state::<Backend>().0.lock() {
                    *guard = Some(child);
                }
            }
            // No window exists yet; open it when the API is up.
            let handle = app.handle().clone();
            thread::spawn(move || {
                wait_for_backend(&handle);
                open_main_window(&handle);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == MAIN_WINDOW && matches!(event, WindowEvent::Destroyed) {
                #[cfg(target_os = "macos")]
                media::shutdown_audio();
                stop_backend(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Lossless Studio");

    app.run(|app, event| {
        // Also covers Cmd+Q and any exit that does not go through the window.
        if matches!(event, RunEvent::Exit) {
            #[cfg(target_os = "macos")]
            media::shutdown_audio();
            stop_backend(app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn playlist_exports_are_local_and_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("studio-playlist-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let tracks = ["/Music/été.flac".to_owned()];
        let first = write_playlist(&dir, "../Mix", &tracks).unwrap();
        let second = write_playlist(&dir, "Mix", &[]).unwrap();
        assert_eq!(first, dir.join("Mix.m3u8"));
        assert_eq!(second, dir.join("Mix (2).m3u8"));
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "#EXTM3U\n/Music/été.flac\n");
        assert!(write_playlist(&dir, "Mix", &["/t\nhttp://example.org".to_owned()]).is_err());
        std::fs::remove_file(first).unwrap();
        std::fs::remove_file(second).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    /// Serve one canned HTTP response on a free port and return its address.
    fn serve_once(response: &'static str) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        addr
    }

    #[test]
    fn a_2xx_answer_means_the_backend_is_up() {
        assert!(responds_2xx(serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")));
    }

    #[test]
    fn an_error_status_or_a_closed_port_means_it_is_not() {
        assert!(!responds_2xx(serve_once("HTTP/1.1 404 Not Found\r\n\r\n")));
        assert!(!responds_2xx(serve_once("HTTP/1.1 500 Internal Server Error\r\n\r\n")));
        let closed = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap()
        };
        assert!(!responds_2xx(closed));
    }

    #[test]
    fn something_that_is_not_http_is_rejected() {
        assert!(!responds_2xx(serve_once("SSH-2.0-OpenSSH_9.9\r\n")));
    }

    #[cfg(unix)]
    #[test]
    fn terminate_stops_a_child_with_sigterm_well_inside_the_grace_period() {
        let mut child = Command::new("sleep").arg("60").spawn().unwrap();
        let started = Instant::now();
        terminate(&mut child, Duration::from_secs(5));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn terminate_kills_a_child_that_ignores_sigterm_after_the_grace_period() {
        let mut child = Command::new("sh").args(["-c", "trap '' TERM; while :; do sleep 1; done"]).spawn().unwrap();
        thread::sleep(Duration::from_millis(300)); // let the shell install its trap
        let started = Instant::now();
        terminate(&mut child, Duration::from_millis(700));
        assert!(started.elapsed() >= Duration::from_millis(700));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn terminate_is_a_no_op_for_a_child_that_already_exited() {
        let mut child = Command::new("true").spawn().unwrap();
        child.wait().unwrap();
        terminate(&mut child, Duration::from_millis(100));
    }
}
