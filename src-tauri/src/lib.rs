use std::{
  net::{SocketAddr, TcpStream},
  process::Child,
  sync::Mutex,
  thread,
  time::Duration,
};

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
#[cfg(not(debug_assertions))]
use std::{fs, process::{Command, Stdio}};
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::process::CommandExt;

#[cfg(all(not(debug_assertions), target_os = "windows"))]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct BackendProcess(Mutex<Option<Child>>);

fn wait_for_backend() -> bool {
  let address: SocketAddr = "127.0.0.1:3000".parse().expect("valid backend address");
  for _ in 0..80 {
    if TcpStream::connect_timeout(&address, Duration::from_millis(150)).is_ok() {
      return true;
    }
    thread::sleep(Duration::from_millis(150));
  }
  false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let application = tauri::Builder::default()
    .plugin(
      tauri_plugin_log::Builder::default()
        .level(log::LevelFilter::Info)
        .build(),
    )
    .manage(BackendProcess(Mutex::new(None)))
    .setup(|app| {
      #[cfg(not(debug_assertions))]
      {
        let resource_dir = app.path().resource_dir()?;
        let data_dir = app.path().app_data_dir()?;
        fs::create_dir_all(&data_dir)?;
        let engine_path = resource_dir.join("engine").join("art-engine.exe");

        let executable_dir = std::env::current_exe()?
          .parent()
          .ok_or("Could not resolve the desktop executable directory.")?
          .to_path_buf();
        let node_path = executable_dir.join("node.exe");
        let stdout_log = fs::File::create(data_dir.join("backend-output.log"))?;
        let stderr_log = fs::File::create(data_dir.join("backend-error.log"))?;
        let mut backend_command = Command::new(node_path);
        backend_command
          .current_dir(&resource_dir)
          .arg("server/server.bundle.cjs")
          .env("ART_VIDEO_ROOT_DIR", &resource_dir)
          .env("ART_VIDEO_DATA_DIR", &data_dir)
          .env("ART_VIDEO_ENGINE_EXE", &engine_path)
          .env("HOST", "127.0.0.1")
          .env("PORT", "3000")
          .stdout(Stdio::from(stdout_log))
          .stderr(Stdio::from(stderr_log));
        #[cfg(target_os = "windows")]
        backend_command.creation_flags(CREATE_NO_WINDOW);
        let child = backend_command.spawn()?;

        app.state::<BackendProcess>()
          .0
          .lock()
          .expect("backend process lock")
          .replace(child);

      }

      if !wait_for_backend() {
        return Err("The local Art Story backend did not start on port 3000.".into());
      }

      let app_url = url::Url::parse("http://127.0.0.1:3000")?;
      WebviewWindowBuilder::new(app, "main", WebviewUrl::External(app_url))
        .title("Art Story Video Studio")
        .inner_size(1440.0, 960.0)
        .min_inner_size(1024.0, 720.0)
        .center()
        .build()?;
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building Art Story Video Studio");

  application.run(|app_handle, event| {
    if matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
      let child = app_handle
          .state::<BackendProcess>()
          .0
          .lock()
          .expect("backend process lock")
          .take();
      if let Some(mut child) = child {
        let _ = child.kill();
      }
    }
  });
}
