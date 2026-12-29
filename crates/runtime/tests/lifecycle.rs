//! Real Worker processes with a controlled Git executable; no production test hooks.
use serde_json::{Value, json};
use std::{
    error::Error,
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

include!("../../../tests/support/defaults.rs");

struct Worker(Child);
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn request(
    port: u16,
    route: &str,
    identity: char,
    body: &Value,
) -> Result<String, Box<dyn Error + Send + Sync>> {
    let mut socket = TcpStream::connect(("127.0.0.1", port))?;
    socket.set_read_timeout(Some(Duration::from_secs(8)))?;
    let body = body.to_string();
    write!(
        socket,
        "POST /internal/v1/{route} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nx-devdoc-request-id: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        "b".repeat(64),
        identity.to_string().repeat(32),
        body.len()
    )?;
    let mut response = String::new();
    socket.read_to_string(&mut response)?;
    Ok(response)
}

fn reached(marker: &Path) -> Result<(), Box<dyn Error + Send + Sync>> {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !marker.exists() {
        if Instant::now() > deadline {
            return Err("Git did not reach its barrier".into());
        }
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

fn wait_exit(worker: &mut Worker) -> Result<(), Box<dyn Error + Send + Sync>> {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(status) = worker.0.try_wait()? {
            assert!(status.success());
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err("Worker did not finish cleanup".into());
        }
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn slow_git_is_isolated_cancelled_and_reaped_on_shutdown()
-> Result<(), Box<dyn Error + Send + Sync>> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let tools = root.join("tools");
    fs::create_dir(&tools)?;
    let source = tools.join("controlled_git.rs");
    fs::write(
        &source,
        r#"
use std::{fs, thread, time::Duration};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::env::current_dir()?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(windows)] {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let _held = options.open(root.join("git-running"))?;
    fs::write(root.join("git-reached"), "ready")?;
    while !root.join("git-release").exists() { thread::sleep(Duration::from_millis(5)); }
    Ok(())
}
"#,
    )?;
    let binary = tools.join(if cfg!(windows) { "git.exe" } else { "git" });
    assert!(
        Command::new("rustc")
            .args(["--edition=2024"])
            .arg(&source)
            .arg("-o")
            .arg(&binary)
            .status()?
            .success()
    );
    let a = root.join("a");
    let b = root.join("b");
    fs::create_dir_all(a.join(".git"))?;
    fs::create_dir_all(b.join("docs/guide"))?;
    fs::write(b.join("docs/guide/test.md"), "original")?;
    let path = std::env::join_paths(std::iter::once(tools).chain(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    )))?;
    let mut worker = Worker(
        Command::new(env!("CARGO_BIN_EXE_dev-doc-worker"))
            .env("PATH", path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let sample: serde_json::Value = packaged_defaults()?;
    let message = serde_json::to_vec(
        &json!({ "type": "start", "openVikingWorker": sample["openVikingWorker"], "version": dev_doc_protocol::VERSION,
        "instance": "a".repeat(32), "secret": "b".repeat(64), "database": root.join("state.sqlite3") }),
    )?;
    let stdin = worker.0.stdin.as_mut().ok_or("stdin missing")?;
    stdin.write_all(&u32::try_from(message.len())?.to_be_bytes())?;
    stdin.write_all(&message)?;
    stdin.flush()?;
    let stdout = worker.0.stdout.as_mut().ok_or("stdout missing")?;
    let mut length = [0; 4];
    stdout.read_exact(&mut length)?;
    let mut payload = vec![0; u32::from_be_bytes(length) as usize];
    stdout.read_exact(&mut payload)?;
    let ready: Value = serde_json::from_slice(&payload)?;
    let port = u16::try_from(ready["port"].as_u64().ok_or("port missing")?)?;
    let marker = a.join("git-reached");
    let command = json!({ "operation": "creationContext", "id": "a", "workspace": a });
    let slow = thread::spawn(move || request(port, "workspace", 'a', &command));
    reached(&marker)?;
    let read = request(
        port,
        "workspace",
        'c',
        &json!({ "operation": "readFile", "id": "b", "workspace": b,
        "directory": "guide", "path": "test.md", "expectedProjectPath": "docs" }),
    )?;
    assert!(read.starts_with("HTTP/1.1 200"), "{read}");
    assert!(read.contains("original"));
    assert!(!a.join("git-release").exists());
    assert!(request(port, "cancel", 'a', &json!({}))?.starts_with("HTTP/1.1 204"));
    let cancelled = slow.join().map_err(|_| "request thread failed")??;
    assert!(cancelled.contains("OPERATION_CANCELLED"), "{cancelled}");
    #[cfg(windows)]
    assert!(
        fs::OpenOptions::new()
            .write(true)
            .open(a.join("git-running"))
            .is_ok()
    );

    // Cancel-before-admit is retained so a late HTTP request cannot start a write.
    assert!(request(port, "cancel", 'd', &json!({}))?.starts_with("HTTP/1.1 204"));
    let cancelled = request(
        port,
        "workspace",
        'd',
        &json!({ "operation": "setProjectPath", "id": "b",
        "workspace": b, "projectPath": "notes" }),
    )?;
    assert!(cancelled.contains("OPERATION_CANCELLED"));

    fs::remove_file(&marker)?;
    let command = json!({ "operation": "creationContext", "id": "a", "workspace": a });
    let slow = thread::spawn(move || request(port, "workspace", 'e', &command));
    reached(&marker)?;
    drop(worker.0.stdin.take());
    wait_exit(&mut worker)?;
    let _ = slow.join().map_err(|_| "request thread failed")?;
    #[cfg(windows)]
    assert!(
        fs::OpenOptions::new()
            .write(true)
            .open(a.join("git-running"))
            .is_ok()
    );
    Ok(())
}
