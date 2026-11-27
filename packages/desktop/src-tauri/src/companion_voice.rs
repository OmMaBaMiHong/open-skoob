use std::{
    ffi::{c_char, CStr, CString},
    sync::mpsc,
};
use tauri::{ipc::CapabilityBuilder, Manager};

pub const BRIDGE: &str = r#"
window.__skoobCompanionVoice = (action, id, value) =>
    window.__TAURI_INTERNALS__.invoke("companion_voice", { action, id, value });
"#;

pub fn allow(app: &tauri::AppHandle, port: u16) -> tauri::Result<()> {
    app.add_capability(
        CapabilityBuilder::new("skoob-companion-voice")
            .local(false)
            .remote(format!("http://127.0.0.1:{port}/**"))
            .webview("main")
            .permission("allow-companion-voice"),
    )
}

pub fn reset() {
    tauri::async_runtime::spawn(async {
        let _ = companion_voice("reset".to_owned(), String::new(), String::new()).await;
    });
}

type Reply = Result<String, String>;

extern "C" {
    fn skoob_companion_voice(
        action: *const c_char,
        id: *const c_char,
        value: *const c_char,
        context: usize,
        callback: unsafe extern "C" fn(usize, i32, *const c_char),
    );
}

unsafe extern "C" fn receive(context: usize, failed: i32, value: *const c_char) {
    // The Swift bridge calls exactly once and the C string is valid only during this callback.
    let responder = Box::from_raw(context as *mut mpsc::Sender<Reply>);
    let text = CStr::from_ptr(value).to_string_lossy().into_owned();
    let _ = responder.send(if failed == 0 { Ok(text) } else { Err(text) });
}

#[tauri::command]
pub async fn companion_voice(action: String, id: String, value: String) -> Reply {
    let c_string = |text| CString::new(text).map_err(|_| "无法处理包含空字符的语音内容".to_owned());
    let (action, id, value) = (c_string(action)?, c_string(id)?, c_string(value)?);
    let (sender, receiver) = mpsc::channel();
    let context = Box::into_raw(Box::new(sender)) as usize;
    unsafe {
        skoob_companion_voice(action.as_ptr(), id.as_ptr(), value.as_ptr(), context, receive);
    }
    tauri::async_runtime::spawn_blocking(move || receiver.recv())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|_| "语音服务已关闭".to_owned())?
}
