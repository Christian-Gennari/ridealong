use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use super::X11Backend;
use crate::session::DriverError;

fn read_all<R: Read + Send + 'static>(reader: Option<R>) -> Vec<u8> {
    let mut output = Vec::new();
    if let Some(mut reader) = reader {
        let _ = reader.read_to_end(&mut output);
    }
    output
}

fn wait_with_timeout(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn xclip_get(display: &str) -> Option<String> {
    let mut child = match Command::new("xclip")
        .args(["-o", "-selection", "clipboard"])
        .env("DISPLAY", display)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return None,
    };
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();
    let stdout_thread = thread::spawn(move || read_all(stdout_handle));
    let stderr_thread = thread::spawn(move || read_all(stderr_handle));
    let status = wait_with_timeout(&mut child, Duration::from_secs(2));
    let stdout = stdout_thread.join().unwrap_or_default();
    let _stderr = stderr_thread.join().unwrap_or_default();
    match status {
        Some(status) if status.success() => Some(String::from_utf8_lossy(&stdout).to_string()),
        _ => Some(String::new()),
    }
}

fn xclip_set(display: &str, text: &str) -> Option<bool> {
    let mut child = match Command::new("xclip")
        .args(["-i", "-selection", "clipboard"])
        .env("DISPLAY", display)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return None,
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
        let _ = stdin.flush();
    }
    let status = wait_with_timeout(&mut child, Duration::from_secs(2));
    Some(matches!(status, Some(status) if status.success()))
}

impl X11Backend {
    pub fn clipboard_get(&mut self) -> String {
        match xclip_get(&self.display) {
            Some(text) => text,
            None => self.fallback_clipboard.clone(),
        }
    }

    pub fn clipboard_set(&mut self, text: &str) -> Result<String, DriverError> {
        let previous = self.clipboard_get();
        match xclip_set(&self.display, text) {
            Some(true) => Ok(previous),
            Some(false) => Err(DriverError::Internal(
                "xclip failed to set the clipboard".to_string(),
            )),
            None => {
                self.fallback_clipboard = text.to_string();
                Ok(previous)
            }
        }
    }

    pub fn clipboard_restore(
        &mut self,
        expected_current: &str,
        restore_text: &str,
    ) -> Result<bool, DriverError> {
        let current = self.clipboard_get();
        if current != expected_current {
            return Ok(false);
        }
        self.clipboard_set(restore_text)?;
        Ok(true)
    }
}
