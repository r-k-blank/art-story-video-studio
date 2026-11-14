use std::{
  net::{SocketAddr, TcpStream},
  io::{Read, Write},
  sync::Mutex,
  thread,
  time::Duration,
};

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
mod myvoice_service;
mod owned_backend;
#[cfg(not(debug_assertions))]
use std::{fs, process::{Command, Stdio}};
struct BackendProcess(Mutex<Option<owned_backend::OwnedBackend>>);
struct BackendIdentity(Mutex<Option<(u16, String)>>);

fn release_voice_client(port: u16, instance: &str) {
  let address: SocketAddr = match format!("127.0.0.1:{port}").parse() { Ok(value) => value, Err(_) => return };
  if let Ok(mut connection) = TcpStream::connect_timeout(&address, Duration::from_millis(200)) {
    let _ = connection.set_read_timeout(Some(Duration::from_millis(1300)));
    let _ = connection.set_write_timeout(Some(Duration::from_millis(300)));
    let request = format!("POST /desktop-release-voice HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nX-Art-Instance: {instance}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
    if connection.write_all(request.as_bytes()).is_ok() {
      let mut response = String::new();
      let _ = connection.take(4096).read_to_string(&mut response);
    }
  }
  // A crashed backend cannot acknowledge release. Its private client lease
  // expires after 20 seconds; the shared service and other jobs stay alive.
}

fn wait_for_backend(port: u16, instance: &str) -> bool {
  let address: SocketAddr = format!("127.0.0.1:{port}").parse().expect("valid backend address");
  for _ in 0..80 {
    if let Ok(mut connection) = TcpStream::connect_timeout(&address, Duration::from_millis(150)) {
      let _ = connection.set_read_timeout(Some(Duration::from_millis(500)));
      let _ = connection.set_write_timeout(Some(Duration::from_millis(500)));
      let request = format!("GET /desktop-ready HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n");
      if connection.write_all(request.as_bytes()).is_ok() {
        let mut response = String::new();
        if connection.take(4096).read_to_string(&mut response).is_ok()
          && response.contains("200 OK") && response.contains(&format!("art-story-video-studio:{instance}")) {
          return true;
        }
      }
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
    .manage(BackendIdentity(Mutex::new(None)))
    .setup(|app| {
      #[cfg(debug_assertions)]
      let (backend_port, instance) = (3000u16, "development".to_string());
      #[cfg(not(debug_assertions))]
      let (backend_port, instance) = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
        (port, format!("{}-{nonce}", std::process::id()))
      };
      #[cfg(not(debug_assertions))]
      {
        let resource_dir = app.path().resource_dir()?;
        // Version 1.2 installs beside 1.1, but both desktop applications use
        // the established project store so existing artwork, voice takes, and
        // MyVoice settings remain available after the upgrade.
        let data_dir = std::env::var_os("ART_VIDEO_DATA_DIR")
          .map(std::path::PathBuf::from)
          .or_else(|| std::env::var_os("APPDATA").map(|root| std::path::PathBuf::from(root).join("studio.artstory.video")))
          .unwrap_or(app.path().app_data_dir()?);
        fs::create_dir_all(&data_dir)?;
        // Optional voice hosting belongs to this native process, beside Node.
        // A missing voice installation must not prevent ordinary video editing.
        match myvoice_service::ensure_from_settings(&data_dir) {
          Ok(true) => log::info!("The shared MyVoice service is available."),
          Ok(false) => log::info!("No configured MyVoice installation was found; local voice can be connected separately."),
          Err(message) => log::warn!("{}", message),
        }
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
          .env("ART_VIDEO_MEDIA_DIR", resource_dir.join("media"))
          .env("HOST", "127.0.0.1")
          .env("PORT", backend_port.to_string())
          .env("ART_VIDEO_INSTANCE_ID", &instance)
          .stdout(Stdio::from(stdout_log))
          .stderr(Stdio::from(stderr_log));
        let child = owned_backend::OwnedBackend::spawn(&mut backend_command)?;

        app.state::<BackendProcess>()
          .0
          .lock()
          .expect("backend process lock")
          .replace(child);

      }

      if !wait_for_backend(backend_port, &instance) {
        if let Some(mut child) = app.state::<BackendProcess>().0.lock().expect("backend process lock").take() {
          child.stop();
        }
        return Err("The local Art Story backend did not start. See backend-error.log in the application data folder.".into());
      }
      app.state::<BackendIdentity>().0.lock().expect("backend identity lock")
        .replace((backend_port, instance.clone()));

      let app_url = url::Url::parse(&format!("http://127.0.0.1:{backend_port}"))?;
      WebviewWindowBuilder::new(app, "main", WebviewUrl::External(app_url))
        .title("Art Story Video Studio 1.2")
        .inner_size(1440.0, 960.0)
        .min_inner_size(1024.0, 720.0)
        .center()
        .build()?;
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building Art Story Video Studio 1.2");

  application.run(|app_handle, event| {
    if matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
      let child = app_handle
          .state::<BackendProcess>()
          .0
          .lock()
          .expect("backend process lock")
          .take();
      if let Some(mut child) = child {
        if let Some((port, instance)) = app_handle.state::<BackendIdentity>().0.lock().expect("backend identity lock").take() {
          release_voice_client(port, &instance);
        }
        child.stop();
      }
    }
  });
}
