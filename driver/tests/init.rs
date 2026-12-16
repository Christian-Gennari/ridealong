use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

const BIN: &str = env!("CARGO_BIN_EXE_ridealong-desktop");
static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let counter = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = env::temp_dir().join(format!(
            "ridealong-init-test-{}-{}-{}",
            std::process::id(),
            label,
            counter
        ));
        fs::create_dir_all(&path).expect("create test directory");
        Self { path }
    }

    fn join(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn id(&self) -> u32 {
        self.child.as_ref().expect("child is present").id()
    }

    fn try_wait(&mut self) -> Option<ExitStatus> {
        let child = self.child.as_mut()?;
        match child.try_wait() {
            Ok(Some(status)) => {
                self.child = None;
                Some(status)
            }
            Ok(None) => None,
            Err(_) => None,
        }
    }

    fn wait_timeout(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.try_wait() {
                return Some(status);
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

struct ProcessGroupGuard {
    pgid: i32,
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-self.pgid, libc::SIGKILL);
        }
    }
}

fn connect_socket(path: &Path, timeout: Duration) -> UnixStream {
    let deadline = Instant::now() + timeout;
    loop {
        match UnixStream::connect(path) {
            Ok(stream) => return stream,
            Err(error) => {
                if Instant::now() >= deadline {
                    panic!("could not connect to {}: {error}", path.display());
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

fn send_command(path: &Path, command: &str) -> Value {
    let mut stream = connect_socket(path, Duration::from_secs(3));
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("set read timeout");
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .expect("set write timeout");
    stream
        .write_all(format!("{command}\n").as_bytes())
        .expect("write command to init socket");
    stream.flush().ok();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).expect("read response from init");
    assert!(!line.trim().is_empty(), "empty response from init");
    serde_json::from_str(line.trim())
        .unwrap_or_else(|error| panic!("invalid JSON response {:?}: {error}", line))
}

fn wait_for_pid_file(path: &Path) -> i32 {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Ok(contents) = fs::read_to_string(path) {
            if let Ok(pid) = contents.trim().parse::<i32>() {
                if pid > 0 {
                    return pid;
                }
            }
        }
        if Instant::now() >= deadline {
            panic!("pid file {} was not written", path.display());
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn pid_is_gone(pid: i32) -> bool {
    let result = unsafe { libc::kill(pid, 0) };
    if result == 0 {
        return false;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

fn reap_pid(pid: i32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let mut status: libc::c_int = 0;
        let result = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        if result == pid {
            return true;
        }
        if result == -1 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if error.raw_os_error() == Some(libc::ECHILD) && pid_is_gone(pid) {
                return true;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn double_forked_orphan_is_reaped_and_exit_code_preserved() {
    let dir = TestDir::new("orphan");
    let sock = dir.join("init.sock");
    let orphan_pid_file = dir.join("orphan.pid");
    let release_file = dir.join("release");

    let script = r#"
( sh -c 'echo $$ > "$ORPHAN_PIDFILE"; sleep 0.2' & ) &
while [ ! -f "$RELEASE_FILE" ]; do sleep 0.05; done
exit 7
"#;

    let child = Command::new(BIN)
        .arg("init")
        .arg("--registry-sock")
        .arg(&sock)
        .arg("--")
        .arg("/bin/sh")
        .arg("-c")
        .arg(script)
        .env("ORPHAN_PIDFILE", &orphan_pid_file)
        .env("RELEASE_FILE", &release_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop init");
    let mut init = ChildGuard::new(child);

    let orphan_pid = wait_for_pid_file(&orphan_pid_file);
    let deadline = Instant::now() + Duration::from_secs(3);
    let reaped = loop {
        let status = send_command(&sock, r#"{"op":"status"}"#);
        assert_eq!(
            status["ok"].as_bool(),
            Some(true),
            "status response: {status}"
        );
        let reaped = status["reaped"].as_u64().unwrap_or(0);
        if reaped >= 1 {
            break reaped;
        }
        if Instant::now() >= deadline {
            panic!("orphan was not reaped in time; last status: {status}");
        }
        thread::sleep(Duration::from_millis(20));
    };
    assert!(reaped >= 1, "expected reaped count >= 1, got {reaped}");

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if pid_is_gone(orphan_pid) {
            break;
        }
        if Instant::now() >= deadline {
            panic!("orphan process {orphan_pid} still exists");
        }
        thread::sleep(Duration::from_millis(10));
    }

    fs::write(&release_file, b"go").expect("write release file");
    let status = init
        .wait_timeout(Duration::from_secs(3))
        .expect("init should exit after primary child exits");
    assert_eq!(
        status.code(),
        Some(7),
        "init must preserve primary child's exit code"
    );
    assert!(
        !sock.exists(),
        "registry socket must be removed on shutdown"
    );
}

#[test]
fn kill_session_escalates_and_kills_process_group() {
    let subreaper_result = unsafe {
        libc::prctl(
            libc::PR_SET_CHILD_SUBREAPER,
            1 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        )
    };
    assert_eq!(
        subreaper_result,
        0,
        "prctl(PR_SET_CHILD_SUBREAPER) failed: {}",
        std::io::Error::last_os_error()
    );

    let dir = TestDir::new("kill");
    let sock = dir.join("init.sock");
    let grandchild_pid_file = dir.join("grandchild.pid");

    let child = Command::new(BIN)
        .arg("init")
        .arg("--registry-sock")
        .arg(&sock)
        .arg("--")
        .arg("/bin/sleep")
        .arg("30")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop init");
    let mut init = ChildGuard::new(child);

    let script = r#"
trap '' TERM
sleep 60 &
echo $! > "$GRANDCHILD_PIDFILE"
while :; do sleep 1; done
"#;
    let mut trap_command = Command::new("/bin/sh");
    trap_command
        .arg("-c")
        .arg(script)
        .env("GRANDCHILD_PIDFILE", &grandchild_pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        trap_command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let trap_child = trap_command.spawn().expect("spawn trap process group");
    let leader_pid = trap_child.id() as i32;
    let _trap_child = trap_child;
    let _group_guard = ProcessGroupGuard { pgid: leader_pid };

    let grandchild_pid = wait_for_pid_file(&grandchild_pid_file);

    let register = send_command(
        &sock,
        &format!(r#"{{"op":"register","session":"sess-kill","pgid":{leader_pid}}}"#),
    );
    assert_eq!(
        register["ok"].as_bool(),
        Some(true),
        "register response: {register}"
    );

    let start = Instant::now();
    let response = send_command(
        &sock,
        r#"{"op":"kill_session","session":"sess-kill","term_ms":300}"#,
    );
    let elapsed = start.elapsed();
    assert_eq!(
        response["ok"].as_bool(),
        Some(true),
        "kill_session response: {response}"
    );
    assert_eq!(
        response["escalated"].as_bool(),
        Some(true),
        "expected SIGKILL escalation: {response}"
    );
    assert_eq!(
        response["remaining"].as_u64(),
        Some(0),
        "expected no remaining processes: {response}"
    );
    assert!(
        elapsed >= Duration::from_millis(250),
        "kill_session did not wait term_ms before escalating: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "kill_session took too long: {elapsed:?}"
    );

    assert!(
        reap_pid(leader_pid, Duration::from_secs(2)),
        "failed to reap trap leader {leader_pid}"
    );
    assert!(
        reap_pid(grandchild_pid, Duration::from_secs(2)),
        "failed to reap grandchild {grandchild_pid}"
    );
    assert!(pid_is_gone(leader_pid), "trap leader {leader_pid} still exists");
    assert!(
        pid_is_gone(grandchild_pid),
        "grandchild {grandchild_pid} still exists"
    );

    let init_pid = init.id() as i32;
    let kill_result = unsafe { libc::kill(init_pid, libc::SIGTERM) };
    assert_eq!(
        kill_result,
        0,
        "failed to signal init: {}",
        std::io::Error::last_os_error()
    );
    let status = init
        .wait_timeout(Duration::from_secs(3))
        .expect("init should exit after SIGTERM");
    assert!(
        status.success(),
        "init signaled shutdown should exit cleanly, got {status:?}"
    );
}

#[test]
fn sigterm_shutdown_escalates_to_sigkill_within_timeout() {
    let dir = TestDir::new("shutdown");
    let leader_pid_file = dir.join("leader.pid");
    let grandchild_pid_file = dir.join("grandchild.pid");

    let script = r#"
trap '' TERM
echo $$ > "$LEADER_PIDFILE"
sleep 60 &
echo $! > "$GRANDCHILD_PIDFILE"
while :; do sleep 1; done
"#;

    let child = Command::new(BIN)
        .arg("init")
        .arg("--stop-timeout-ms")
        .arg("400")
        .arg("--")
        .arg("/bin/sh")
        .arg("-c")
        .arg(script)
        .env("LEADER_PIDFILE", &leader_pid_file)
        .env("GRANDCHILD_PIDFILE", &grandchild_pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn ridealong-desktop init");
    let mut init = ChildGuard::new(child);

    let leader_pid = wait_for_pid_file(&leader_pid_file);
    let grandchild_pid = wait_for_pid_file(&grandchild_pid_file);
    let init_pid = init.id() as i32;

    let start = Instant::now();
    let kill_result = unsafe { libc::kill(init_pid, libc::SIGTERM) };
    assert_eq!(
        kill_result,
        0,
        "failed to signal init: {}",
        std::io::Error::last_os_error()
    );

    let status = init
        .wait_timeout(Duration::from_millis(1500))
        .expect("init did not exit within 1.5s after SIGTERM");
    let elapsed = start.elapsed();
    assert!(
        status.success(),
        "init should exit cleanly on signal shutdown, got {status:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(300),
        "init escalated before stop timeout elapsed: {elapsed:?}"
    );

    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        if pid_is_gone(leader_pid) && pid_is_gone(grandchild_pid) {
            break;
        }
        if Instant::now() >= deadline {
            panic!(
                "processes remained after init exit: leader gone={}, grandchild gone={}",
                pid_is_gone(leader_pid),
                pid_is_gone(grandchild_pid)
            );
        }
        thread::sleep(Duration::from_millis(10));
    }
}
