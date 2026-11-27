//! 焚诀客户端外壳：拉起随包的本地后端（Node + PGlite + 本地对象存储 + Neo4j），
//! 就绪后把窗口指到本机地址。创作、推演、剧场、图谱都在本机跑；
//! 会员、扫榜、评测、模板、脑洞等平台数据由本地后端转到云端。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    time::Duration,
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "macos")]
mod companion_voice;

/// 云端（官网）地址：平台数据、授权登录都走这里。构建时可用 SKOOB_CLOUD_ORIGIN 覆盖。
const CLOUD_ORIGIN: &str = match option_env!("SKOOB_CLOUD_ORIGIN") {
    Some(v) => v,
    None => "https://skoob.cc",
};
const GATEWAY_ORIGIN: &str = match option_env!("SKOOB_SUB2API_URL") {
    Some(v) => v,
    None => "https://gaotk.com",
};

#[derive(Default)]
struct Backend(Mutex<Option<Child>>, AtomicBool);
impl Backend {
    /// 先发 stop 让后端优雅退出（PGlite 落盘、图谱进程关闭），等不到再强杀。
    fn stop(&self) {
        self.1.store(true, Ordering::SeqCst);
        if let Some(mut child) = self.0.lock().unwrap().take() {
            if let Some(mut input) = child.stdin.take() {
                let _ = input.write_all(b"stop\n");
                let _ = input.flush();
            }
            for _ in 0..250 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
impl Drop for Backend {
    fn drop(&mut self) {
        self.stop();
    }
}

fn start(app: &tauri::AppHandle) -> Result<u16, Box<dyn std::error::Error>> {
    let data = app.path().app_data_dir()?;
    fs::create_dir_all(&data)?;
    let resources = app.path().resource_dir()?.join("resources");
    let root = resources.join("app");
    let node = std::env::current_exe()?
        .parent()
        .ok_or("Missing application directory")?
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    // 端口尽量沿用上次的：浏览器里的登录态、缓存按来源（含端口）存
    let preferred = fs::read_to_string(data.join("local-port"))
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(0);
    let listener = TcpListener::bind(("127.0.0.1", preferred))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))?;
    let port = listener.local_addr()?.port();
    drop(listener);

    let mut command = Command::new(node);
    command
        .arg(root.join("packages/studio/dist/api/index.js"))
        .current_dir(&root)
        .env_clear();
    for key in [
        "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATH", "LANG",
        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "ALL_PROXY", "all_proxy",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    // 从访达启动没有 LANG：随包 Java（图谱）要靠它按 UTF-8 处理中文路径
    if std::env::var_os("LANG").is_none() {
        command.env("LANG", "en_US.UTF-8");
    }
    command
        .env("NODE_ENV", "production")
        .env("NODE_USE_ENV_PROXY", "1")
        .env("SKOOB_RUNTIME", "local")
        .env("SKOOB_DESKTOP_SHELL", "1")
        .env("SKOOB_SERVE_WEB", "1")
        .env("SKOOB_STUDIO_PORT", port.to_string())
        // 项目根要可写（改设置会写项目配置），安装包内部只读，所以放应用数据目录；
        // 首次启动由后端从 resources/app/skoob.json 复制一份默认配置过去
        .env("SKOOB_PROJECT_ROOT", &data)
        .env("SKOOB_DATA_DIR", data.join("workspace"))
        .env("SKOOB_CONTENT_DIR", root.join("official-content"))
        .env("SKOOB_LOCAL_RESOURCES", &resources)
        .env("SKOOB_CLOUD_ORIGIN", CLOUD_ORIGIN)
        .env("SKOOB_SUB2API_URL", GATEWAY_ORIGIN);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(fs::File::create(data.join("backend.log"))?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn()?;
    let stdout = child.stdout.take().ok_or("Backend stdout missing")?;
    {
        let backend = app.state::<Backend>();
        let mut slot = backend.0.lock().unwrap();
        if backend.1.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Application is closing".into());
        }
        *slot = Some(child);
    }
    let (sender, receiver) = mpsc::channel();
    let log_path = data.join("backend.out.log");
    std::thread::spawn(move || {
        // 一直读到后端退出：不读的话管道写满，后端会卡在打日志上
        let mut log = fs::File::create(log_path).ok();
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(file) = log.as_mut() {
                let _ = writeln!(file, "{line}");
            }
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
                if value["event"] == "ready" {
                    let _ = sender.send(value["port"].as_u64().unwrap_or(0));
                }
            }
        }
    });
    // 首次启动要建库、跑迁移、初始化图谱，给足时间
    if receiver.recv_timeout(Duration::from_secs(180))? != u64::from(port) {
        return Err("Unexpected backend port".into());
    }
    fs::write(data.join("local-port"), port.to_string())?;
    Ok(port)
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.invoke_handler(tauri::generate_handler![companion_voice::companion_voice]);
    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .manage(Backend::default())
        .setup(|app| {
            use tauri_plugin_deep_link::DeepLinkExt;
            // 浏览器「回到客户端」按钮经 skoob:// 深链唤起：主窗口前置聚焦
            app.deep_link().on_open_url({
                let handle = app.handle().clone();
                move |_| {
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                }
            });
            let handle = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()));
            #[cfg(target_os = "macos")]
            let window = window.initialization_script(companion_voice::BRIDGE)
                .on_page_load(|_, payload| {
                    if payload.event() == tauri::webview::PageLoadEvent::Started {
                        companion_voice::reset();
                    }
                });
            let window = window
                .title("焚诀 · Skoob")
                .inner_size(1440.0, 900.0)
                .min_inner_size(1000.0, 680.0)
                // 页面来自本机地址，显式标记客户端运行环境（共享前端据此选客户端布局）
                .initialization_script("window.isTauri = true;")
                .on_new_window(move |url, _| {
                    if matches!(url.scheme(), "https" | "http") {
                        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            let handle = app.handle().clone();
            std::thread::spawn(move || match start(&handle) {
                Ok(port) => {
                    #[cfg(target_os = "macos")]
                    if let Err(error) = companion_voice::allow(&handle, port) {
                        eprintln!("Unable to authorize Companion Voice: {error}");
                    }
                    let _ = window.navigate(format!("http://127.0.0.1:{port}/create").parse().unwrap());
                }
                Err(_) => {
                    handle.state::<Backend>().stop();
                    let _ = window.eval("document.getElementById('status').textContent='本地服务未能启动。请关闭客户端后重试；如仍失败，请查看应用数据目录中的 backend.log。'");
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Unable to initialize Skoob");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            handle.state::<Backend>().stop();
        }
        if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Destroyed, .. } = event {
            handle.exit(0);
        }
    });
}
