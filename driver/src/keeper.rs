#![allow(dead_code)]

use std::fs;
use std::io::{self, Read};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const DEFAULT_GRACE_MS: u64 = 100;

static KEEPER_SIGNALED: AtomicBool = AtomicBool::new(false);

extern "C" fn keeper_signal_handler(_signal: libc::c_int) {
    KEEPER_SIGNALED.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() -> io::Result<()> {
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = keeper_signal_handler as *const () as usize;
        libc::sigemptyset(&mut action.sa_mask);
        action.sa_flags = 0;
        for signal in [libc::SIGTERM, libc::SIGINT] {
            if libc::sigaction(signal, &action, std::ptr::null_mut()) == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        if libc::signal(libc::SIGPIPE, libc::SIG_IGN) == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct KeeperOptions {
    pub slice: String,
    pub watch_sock: PathBuf,
    pub cgroup_path: Option<PathBuf>,
    pub grace_ms: u64,
    pub systemctl_bin: PathBuf,
}

pub enum KeeperAction {
    Help,
    Run(KeeperOptions),
}

pub fn parse_args(args: &[String]) -> Result<KeeperAction, String> {
    let mut slice: Option<String> = None;
    let mut watch_sock: Option<PathBuf> = None;
    let mut cgroup_path: Option<PathBuf> = None;
    let mut grace_ms: u64 = DEFAULT_GRACE_MS;
    let mut systemctl_bin = PathBuf::from("systemctl");
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-h" || arg == "--help" {
            return Ok(KeeperAction::Help);
        }
        let mut take_value = |option: &str| -> Result<String, String> {
            if let Some(value) = arg.strip_prefix(&format!("{option}=")) {
                if value.is_empty() {
                    return Err(format!("{option} requires a non-empty value"));
                }
                return Ok(value.to_string());
            }
            i += 1;
            args.get(i)
                .cloned()
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("{option} requires a value"))
        };
        if arg == "--slice" || arg.starts_with("--slice=") {
            slice = Some(take_value("--slice")?);
        } else if arg == "--watch-sock" || arg.starts_with("--watch-sock=") {
            watch_sock = Some(PathBuf::from(take_value("--watch-sock")?));
        } else if arg == "--cgroup-path" || arg.starts_with("--cgroup-path=") {
            cgroup_path = Some(PathBuf::from(take_value("--cgroup-path")?));
        } else if arg == "--grace-ms" || arg.starts_with("--grace-ms=") {
            let value = take_value("--grace-ms")?;
            grace_ms = value
                .parse::<u64>()
                .map_err(|_| format!("invalid --grace-ms value '{value}'"))?;
        } else if arg == "--systemctl-bin" || arg.starts_with("--systemctl-bin=") {
            systemctl_bin = PathBuf::from(take_value("--systemctl-bin")?);
        } else {
            return Err(format!("unknown option '{arg}' for keeper"));
        }
        i += 1;
    }
    let slice = slice.ok_or_else(|| "keeper requires --slice <unit>".to_string())?;
    let watch_sock =
        watch_sock.ok_or_else(|| "keeper requires --watch-sock <path>".to_string())?;
    Ok(KeeperAction::Run(KeeperOptions {
        slice,
        watch_sock,
        cgroup_path,
        grace_ms,
        systemctl_bin,
    }))
}

fn is_disarm_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(value) => value.get("op").and_then(serde_json::Value::as_str) == Some("disarm"),
        Err(_) => false,
    }
}

fn wait_grace(grace_ms: u64) {
    let deadline = std::time::Instant::now() + Duration::from_millis(grace_ms);
    while std::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let step = remaining.min(Duration::from_millis(10));
        std::thread::sleep(step);
    }
}

fn stop_slice(options: &KeeperOptions) {
    let result = Command::new(&options.systemctl_bin)
        .arg("--user")
        .arg("stop")
        .arg(&options.slice)
        .status();
    match result {
        Ok(status) if !status.success() => {
            eprintln!(
                "ridealong-desktop keeper: systemctl --user stop {} exited with {status}",
                options.slice
            );
        }
        Err(error) => {
            eprintln!(
                "ridealong-desktop keeper: failed to run {} --user stop {}: {error}",
                options.systemctl_bin.display(),
                options.slice
            );
        }
        Ok(_) => {}
    }
    if let Some(cgroup_path) = &options.cgroup_path {
        let kill_path = cgroup_path.join("cgroup.kill");
        if kill_path.exists() {
            if let Err(error) = fs::write(&kill_path, "1") {
                eprintln!(
                    "ridealong-desktop keeper: failed to write {}: {error}",
                    kill_path.display()
                );
            }
        }
    }
}

pub fn run(options: KeeperOptions) -> Result<i32, String> {
    KEEPER_SIGNALED.store(false, Ordering::SeqCst);
    install_signal_handlers()
        .map_err(|error| format!("failed to install keeper signal handlers: {error}"))?;

    let mut stream = loop {
        if KEEPER_SIGNALED.load(Ordering::SeqCst) {
            // Signal before any clean disarm: treat as abnormal termination and
            // bound-stop the slice.
            stop_slice(&options);
            return Ok(0);
        }
        match UnixStream::connect(&options.watch_sock) {
            Ok(stream) => break stream,
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    || error.kind() == io::ErrorKind::ConnectionRefused =>
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                return Err(format!(
                    "failed to connect to watch socket {}: {error}",
                    options.watch_sock.display()
                ))
            }
        }
    };

    stream
        .set_nonblocking(true)
        .map_err(|error| format!("failed to set watch socket nonblocking: {error}"))?;

    let mut in_buf: Vec<u8> = Vec::new();
    let abnormal_eof: bool;
    let mut read_buf = [0u8; 1024];

    loop {
        if KEEPER_SIGNALED.load(Ordering::SeqCst) {
            abnormal_eof = true;
            break;
        }
        let mut pollfd = libc::pollfd {
            fd: stream.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut pollfd, 1, 100) };
        if ready < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(format!("watch socket poll failed: {error}"));
        }
        if ready == 0 {
            continue;
        }
        if pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) == 0 {
            continue;
        }

        let mut closed = false;
        loop {
            match stream.read(&mut read_buf) {
                Ok(0) => {
                    closed = true;
                    break;
                }
                Ok(count) => {
                    in_buf.extend_from_slice(&read_buf[..count]);
                    while let Some(position) = in_buf.iter().position(|&byte| byte == b'\n') {
                        let line_bytes: Vec<u8> = in_buf.drain(..=position).collect();
                        let line = String::from_utf8_lossy(&line_bytes[..line_bytes.len() - 1]);
                        if is_disarm_line(&line) {
                            return Ok(0);
                        }
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    closed = true;
                    break;
                }
            }
        }
        if closed {
            if !in_buf.is_empty() {
                let remaining = String::from_utf8_lossy(&in_buf);
                if is_disarm_line(&remaining) {
                    return Ok(0);
                }
            }
            abnormal_eof = true;
            break;
        }
    }

    if abnormal_eof {
        if options.grace_ms > 0 {
            wait_grace(options.grace_ms);
        }
        stop_slice(&options);
    }
    Ok(0)
}
