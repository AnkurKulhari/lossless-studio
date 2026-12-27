use std::ffi::{CStr, CString, c_char};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();

unsafe extern "C" {
    fn studio_audio_command(notify: extern "C" fn(*const c_char), request: *const c_char);
    fn studio_audio_shutdown();
    fn studio_media_update(
        send: extern "C" fn(i32, f64),
        title: *const c_char,
        artist: *const c_char,
        album: *const c_char,
        cover: *const c_char,
        duration: f64,
        position: f64,
        playing: bool,
        comparing: bool,
    );
}

extern "C" fn audio_event(json: *const c_char) {
    // Only the native JSON serializer constructs this payload, valid for this call.
    let detail = unsafe { CStr::from_ptr(json) }.to_string_lossy();
    if let Some(window) = APP
        .get()
        .and_then(|app| app.get_webview_window(super::MAIN_WINDOW))
    {
        let script =
            format!("window.dispatchEvent(new CustomEvent('studio-audio',{{detail:{detail}}}))");
        if let Err(error) = window.eval(script) {
            eprintln!("Could not deliver playback status: {error}");
        }
    }
}

#[tauri::command]
pub fn audio_command(app: AppHandle, request: String) -> Result<(), String> {
    APP.get_or_init(|| app);
    let json = CString::new(request).map_err(|e| e.to_string())?;
    // The bridge copies the request before dispatching it to the decoder.
    unsafe { studio_audio_command(audio_event, json.as_ptr()) };
    Ok(())
}

pub fn shutdown_audio() {
    unsafe { studio_audio_shutdown() }
}

extern "C" fn remote_command(index: i32, position: f64) {
    let actions = ["play", "pause", "toggle", "next", "previous", "seek"];
    let Some(action) = actions.get(index as usize) else {
        return;
    };
    let Some(window) = APP
        .get()
        .and_then(|app| app.get_webview_window(super::MAIN_WINDOW))
    else {
        return;
    };
    if !position.is_finite() {
        return;
    }
    let script = format!(
        "window.dispatchEvent(new CustomEvent('studio-media',{{detail:{{action:'{action}',position:{position}}}}}))"
    );
    if let Err(error) = window.eval(script) {
        eprintln!("Could not deliver media command: {error}");
    }
}

#[tauri::command]
pub fn update_media(
    app: AppHandle,
    title: String,
    artist: String,
    album: String,
    album_id: Option<u64>,
    version: Option<String>,
    duration: f64,
    position: f64,
    playing: bool,
    comparing: bool,
) -> Result<(), String> {
    APP.get_or_init(|| app);
    let mut cover = String::new();
    if let Some(id) = album_id {
        cover = format!(
            "http://127.0.0.1:{}/api/albums/{id}/cover?thumbnail=true",
            super::BACKEND_PORT
        );
        if let Some(hash) = version.filter(|v| v.chars().all(|c| c.is_ascii_hexdigit())) {
            cover.push_str("&v=");
            cover.push_str(&hash);
        }
    }
    let string = |s: String| CString::new(s).map_err(|e| e.to_string());
    let (title, artist, album, cover) = (
        string(title)?,
        string(artist)?,
        string(album)?,
        string(cover)?,
    );
    // The Objective-C bridge copies each UTF-8 string before queuing the update.
    unsafe {
        studio_media_update(
            remote_command,
            title.as_ptr(),
            artist.as_ptr(),
            album.as_ptr(),
            cover.as_ptr(),
            duration,
            position,
            playing,
            comparing,
        );
    }
    Ok(())
}
