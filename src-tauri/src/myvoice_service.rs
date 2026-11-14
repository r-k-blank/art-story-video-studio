//! Start the optional shared voice service beside, never below, the Node tree.
//!
//! The fixed MyVoice helper validates DATA and the live service identity. Its
//! service intentionally outlives this application; Node enrolls only its own
//! client lease and never owns or kills an independently started service.
use std::{fs, io::Read, path::{Path, PathBuf}, process::{Command, Stdio}, thread, time::{Duration, Instant}};

fn settings_root(settings: &serde_json::Value, environment: Option<String>) -> Option<PathBuf> {
    let value = settings.get("myvoice_directory").and_then(serde_json::Value::as_str)
        .map(str::to_owned).or(environment).unwrap_or_else(|| "D:/MyVoice".to_owned());
    if value.is_empty() || value.len() > 1024 || value.contains('\0') { return None; }
    let path = PathBuf::from(value);
    if !path.is_absolute() { return None; }
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        let bytes = text.as_bytes();
        if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':'
            || !matches!(bytes[2], b'/' | b'\\') { return None; }
    }
    Some(path)
}

fn valid_uuid(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' }
        else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) }
    })
}

fn verified_reply(value: &serde_json::Value) -> bool {
    value.get("application").and_then(serde_json::Value::as_str) == Some("myvoice")
        && value.get("contract_version").and_then(serde_json::Value::as_u64) == Some(1)
        && value.get("instance_id").and_then(serde_json::Value::as_str).is_some_and(valid_uuid)
        && value.get("data_root_id").and_then(serde_json::Value::as_str).is_some_and(|hash|
            hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        && value.get("pid").and_then(serde_json::Value::as_u64).is_some_and(|pid| pid > 0 && pid <= u32::MAX as u64)
        && value.get("port").and_then(serde_json::Value::as_u64).is_some_and(|port| port > 0 && port <= u16::MAX as u64)
        && value.get("shutdown_policy").and_then(serde_json::Value::as_str) == Some("remain-idle")
}

pub fn ensure_from_settings(data_directory: &Path) -> Result<bool, String> {
    let settings_file = data_directory.join("settings.json");
    let settings: serde_json::Value = if settings_file.is_file() {
        if fs::metadata(&settings_file).map_err(|_| "Voice settings are unreadable.")?.len() > 65536 {
            return Err("Voice settings exceed their size limit.".into());
        }
        serde_json::from_slice(&fs::read(settings_file).map_err(|_| "Voice settings are unreadable.")?)
            .map_err(|_| "Voice settings are unreadable.")?
    } else { serde_json::json!({}) };
    let root = settings_root(&settings, std::env::var("ART_VIDEO_MYVOICE_DIR").ok())
        .ok_or("Choose an absolute local MyVoice installation folder.")?;
    if !root.is_dir() { return Ok(false); }
    let python = root.join(".venv-desktop").join(if cfg!(target_os = "windows") { "Scripts/python.exe" } else { "bin/python" });
    if !python.is_file() || !root.join("myvoice/managed_service.py").is_file() {
        return Err("The configured MyVoice installation needs its shared-service update.".into());
    }
    let mut command = Command::new(python);
    command.current_dir(&root).args(["-B", "-u", "-m", "myvoice.managed_service", "ensure", "--port", "0"])
        .env("PYTHONUTF8", "1").env("PYTHONDONTWRITEBYTECODE", "1")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    // This child belongs directly to Tauri, outside the Node kernel job. The
    // independent service is never enrolled in that job or killed on exit.
    let mut helper = command.spawn().map_err(|_| "MyVoice could not be started. Open the updated installation separately.")?;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match helper.try_wait() {
            Ok(Some(status)) => {
                if !status.success() { return Err("MyVoice did not confirm its shared service. Open or restart the updated installation.".into()); }
                let mut output = Vec::new();
                if let Some(stream) = helper.stdout.take() {
                    stream.take(16385).read_to_end(&mut output).map_err(|_| "MyVoice startup confirmation was unreadable.")?;
                }
                if output.len() > 16384 { return Err("MyVoice startup confirmation exceeded its limit.".into()); }
                let reply: serde_json::Value = serde_json::from_slice(&output).map_err(|_| "MyVoice startup confirmation was invalid.")?;
                if !verified_reply(&reply) { return Err("MyVoice startup identity was incompatible.".into()); }
                return Ok(true);
            }
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                // Terminate only the helper we spawned, never /T and never a
                // registry PID. Its independent service may be recovering jobs.
                let _ = helper.kill(); let _ = helper.wait();
                return Err("MyVoice startup is still unconfirmed. Check its connection in Studio.".into());
            }
            Err(_) => return Err("MyVoice startup could not be checked.".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_connection_fields_cannot_override_saved_voice_settings() {
        let selected = settings_root(&serde_json::json!({"myvoice_directory":"C:/Saved/MyVoice","url":"http://remote.invalid"}),
                                     Some("C:/Environment/MyVoice".to_owned()));
        #[cfg(target_os = "windows")]
        assert_eq!(selected, Some(PathBuf::from("C:/Saved/MyVoice")));
        assert!(settings_root(&serde_json::json!({"myvoice_directory":"relative/path"}), None).is_none());
        assert!(settings_root(&serde_json::json!({"myvoice_directory":"\\\\remote\\share"}), None).is_none());
    }
    #[test]
    fn helper_identity_must_be_versioned_and_complete_without_trusting_pids_for_shutdown() {
        let mut reply = serde_json::json!({"application":"myvoice","contract_version":1,
            "instance_id":"550e8400-e29b-41d4-a716-446655440000","data_root_id":"a".repeat(64),
            "pid":1234,"port":7860,"shutdown_policy":"remain-idle"});
        assert!(verified_reply(&reply));
        reply["contract_version"] = serde_json::json!(2); assert!(!verified_reply(&reply));
        reply["contract_version"] = serde_json::json!(1); reply["port"] = serde_json::json!(0); assert!(!verified_reply(&reply));
    }
}
