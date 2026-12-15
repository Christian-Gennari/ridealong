use std::collections::{BTreeMap, BTreeSet};
use std::ffi::c_void;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;

pub const DEFAULT_STOP_TIMEOUT_MS: u64 = 12_000;
const DEFAULT_TERM_MS: u64 = 2_000;
const KILL_WAIT_MS: u64 = 1_500;
const POLL_TIMEOUT_MS: i32 = 1_000;
const POLL_STEP_MS: u64 = 10;

static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);
static SIGNAL_PIPE_WRITE_FD: AtomicI32 = AtomicI32::new(-1);

pub struct InitOptions {
    pub registry_sock: Option<PathBuf>,
    pub stop_timeout_ms: u64,
    pub command: Vec<String>,
}

#[derive(Clone, Copy)]
enum PrimaryExit {
    Code(i32),
    Signal(i32),
}

impl PrimaryExit {
    fn exit_code(self) -> i32 {
        match self {
            PrimaryExit::Code(code) => code,
            PrimaryExit::Signal(signal) => 128 + signal,
        }
    }
}

struct State {
    primary_pid: i32,
    primary_exit: Option<PrimaryExit>,
    reaped: u64,
    sessions: BTreeMap<String, BTreeSet<i32>>,
}

#[derive(Clone, Copy)]
struct ProcStat {
    state: char,
    ppid: i32,
    pgrp: i32,
}

impl ProcStat {
    fn alive(self) -> bool {
        !matches!(self.state, 'Z' | 'X' | 'x')
    }
}

#[derive(Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    session: Option<String>,
    #[serde(default)]
    pgid: Option<i32>,
    #[serde(default)]
    term_ms: Option<u64>,
}

struct SocketCleanup {
    path: PathBuf,
}

impl Drop for SocketCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

struct SignalPipe {
    read_fd: i32,
    write_fd: i32,
}

impl SignalPipe {
    fn new() -> io::Result<Self> {
        let mut fds = [0i32; 2];
        let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            read_fd: fds[0],
            write_fd: fds[1],
        })
    }

    fn install_handlers(&self) -> io::Result<()> {
        SIGNAL_PIPE_WRITE_FD.store(self.write_fd, Ordering::SeqCst);
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = signal_handler as *const () as usize;
            libc::sigemptyset(&mut action.sa_mask);
            action.sa_flags = 0;
            for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGCHLD] {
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

    fn drain(&self) {
        let mut buffer = [0u8; 256];
        loop {
            let count = unsafe {
                libc::read(
                    self.read_fd,
                    buffer.as_mut_ptr() as *mut c_void,
                    buffer.len(),
                )
            };
            if count > 0 {
                continue;
            }
            if count == 0 {
                break;
            }
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
    }
}

impl Drop for SignalPipe {
    fn drop(&mut self) {
        SIGNAL_PIPE_WRITE_FD.store(-1, Ordering::SeqCst);
        unsafe {
            libc::close(self.read_fd);
            libc::close(self.write_fd);
        }
    }
}

extern "C" fn signal_handler(signal: libc::c_int) {
    if signal != libc::SIGCHLD {
        SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
    }
    let write_fd = SIGNAL_PIPE_WRITE_FD.load(Ordering::SeqCst);
    if write_fd >= 0 {
        let byte: u8 = 1;
        unsafe {
            libc::write(
                write_fd,
                &byte as *const u8 as *const c_void,
                1,
            );
        }
    }
}

struct Client {
    stream: UnixStream,
    in_buf: Vec<u8>,
    out_buf: Vec<u8>,
    read_closed: bool,
}

impl Client {
    fn new(stream: UnixStream) -> Self {
        let _ = stream.set_nonblocking(true);
        Self {
            stream,
            in_buf: Vec::new(),
            out_buf: Vec::new(),
            read_closed: false,
        }
    }

    fn should_close(&self) -> bool {
        self.read_closed && self.out_buf.is_empty()
    }

    fn flush_output(&mut self) {
        while !self.out_buf.is_empty() {
            match self.stream.write(&self.out_buf) {
                Ok(0) => {
                    self.out_buf.clear();
                    self.read_closed = true;
                    break;
                }
                Ok(count) => {
                    self.out_buf.drain(..count);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    self.out_buf.clear();
                    self.read_closed = true;
                    break;
                }
            }
        }
    }

    fn read_available(&mut self, state: &mut State, pipe: &SignalPipe) {
        let mut buffer = [0u8; 4096];
        loop {
            match self.stream.read(&mut buffer) {
                Ok(0) => {
                    self.read_closed = true;
                    break;
                }
                Ok(count) => self.in_buf.extend_from_slice(&buffer[..count]),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    self.read_closed = true;
                    break;
                }
            }
        }

        loop {
            let Some(position) = self.in_buf.iter().position(|&byte| byte == b'\n') else {
                break;
            };
            let line_bytes: Vec<u8> = self.in_buf.drain(..=position).collect();
            let line = String::from_utf8_lossy(&line_bytes[..line_bytes.len() - 1]);
            let line = line.trim();
            if !line.is_empty() {
                let response = handle_command(state, pipe, line);
                self.out_buf.extend_from_slice(response.as_bytes());
                self.out_buf.push(b'\n');
            }
        }

        if self.read_closed && !self.in_buf.is_empty() {
            let line = String::from_utf8_lossy(&self.in_buf).trim().to_string();
            self.in_buf.clear();
            if !line.is_empty() {
                let response = handle_command(state, pipe, &line);
                self.out_buf.extend_from_slice(response.as_bytes());
                self.out_buf.push(b'\n');
            }
        }

        self.flush_output();
    }
}

pub fn run(options: InitOptions) -> Result<i32, String> {
    set_subreaper().map_err(|error| format!("failed to set child subreaper: {error}"))?;

    let pipe = SignalPipe::new().map_err(|error| format!("failed to create signal pipe: {error}"))?;
    pipe.install_handlers()
        .map_err(|error| format!("failed to install signal handlers: {error}"))?;

    let mut socket_cleanup: Option<SocketCleanup> = None;
    let listener = match &options.registry_sock {
        Some(path) => {
            let listener = setup_listener(path)
                .map_err(|error| format!("failed to bind registry socket {}: {error}", path.display()))?;
            socket_cleanup = Some(SocketCleanup { path: path.clone() });
            Some(listener)
        }
        None => None,
    };

    let primary_pid = spawn_primary(&options.command)
        .map_err(|error| format!("failed to spawn {:?}: {error}", options.command.first()))?;
    let primary_pgid = primary_pid;

    let mut state = State {
        primary_pid,
        primary_exit: None,
        reaped: 0,
        sessions: BTreeMap::new(),
    };
    let mut clients: Vec<Client> = Vec::new();

    loop {
        pipe.drain();
        reap_all_children(&mut state);
        if state.primary_exit.is_some() || SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
            break;
        }

        let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(2 + clients.len());
        pollfds.push(libc::pollfd {
            fd: pipe.read_fd,
            events: libc::POLLIN,
            revents: 0,
        });
        let listener_index = if let Some(listener) = listener.as_ref() {
            let index = pollfds.len();
            pollfds.push(libc::pollfd {
                fd: listener.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            });
            Some(index)
        } else {
            None
        };
        let client_start = pollfds.len();
        let existing_clients = clients.len();
        for client in &clients {
            let mut events = 0;
            if !client.read_closed {
                events |= libc::POLLIN;
            }
            if !client.out_buf.is_empty() {
                events |= libc::POLLOUT;
            }
            pollfds.push(libc::pollfd {
                fd: client.stream.as_raw_fd(),
                events,
                revents: 0,
            });
        }

        let ready = match poll_once(&mut pollfds, POLL_TIMEOUT_MS) {
            Ok(count) => count,
            Err(error) => {
                eprintln!("ridealong-desktop init: poll failed: {error}");
                break;
            }
        };
        if ready == 0 {
            continue;
        }

        if SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
            continue;
        }

        if pollfds[0].revents != 0 {
            pipe.drain();
            reap_all_children(&mut state);
            if state.primary_exit.is_some() || SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
                continue;
            }
        }

        if let Some(index) = listener_index {
            if pollfds[index].revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) != 0 {
                if let Some(listener) = listener.as_ref() {
                    accept_clients(listener, &mut clients);
                }
            }
        }

        for index in (0..existing_clients).rev() {
            let revents = pollfds[client_start + index].revents;
            if revents == 0 {
                continue;
            }
            let should_close = {
                let client = &mut clients[index];
                handle_client_events(client, revents, &mut state, &pipe);
                client.should_close()
            };
            if should_close {
                clients.remove(index);
            }
        }
    }

    let signal_initiated =
        SHUTDOWN_REQUESTED.load(Ordering::SeqCst) && state.primary_exit.is_none();
    let exit_code = if signal_initiated {
        0
    } else {
        state
            .primary_exit
            .map(PrimaryExit::exit_code)
            .unwrap_or(0)
    };

    drop(listener);
    clients.clear();
    shutdown(&mut state, &pipe, primary_pgid, options.stop_timeout_ms);
    drop(socket_cleanup);

    Ok(exit_code)
}

fn set_subreaper() -> io::Result<()> {
    let result = unsafe {
        libc::prctl(
            libc::PR_SET_CHILD_SUBREAPER,
            1 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        )
    };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn setup_listener(path: &Path) -> io::Result<UnixListener> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(path)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn spawn_primary(command_args: &[String]) -> io::Result<i32> {
    if command_args.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "missing command",
        ));
    }
    let mut command = Command::new(&command_args[0]);
    command.args(&command_args[1..]);
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn()?;
    Ok(child.id() as i32)
}

fn poll_once(pollfds: &mut [libc::pollfd], timeout_ms: i32) -> io::Result<usize> {
    let result = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, timeout_ms) };
    if result < 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::Interrupted {
            return Ok(0);
        }
        return Err(error);
    }
    Ok(result as usize)
}

fn wait_or_sleep(pipe: &SignalPipe, duration: Duration) {
    let timeout_ms = duration.as_millis().min(i32::MAX as u128) as i32;
    let mut pfd = libc::pollfd {
        fd: pipe.read_fd,
        events: libc::POLLIN,
        revents: 0,
    };
    unsafe {
        libc::poll(&mut pfd, 1, timeout_ms);
    }
    pipe.drain();
}

fn accept_clients(listener: &UnixListener, clients: &mut Vec<Client>) {
    loop {
        match listener.accept() {
            Ok((stream, _)) => clients.push(Client::new(stream)),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn handle_client_events(
    client: &mut Client,
    revents: i16,
    state: &mut State,
    pipe: &SignalPipe,
) {
    if revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 && !client.read_closed {
        client.read_available(state, pipe);
    }
    if revents & libc::POLLOUT != 0 || !client.out_buf.is_empty() {
        client.flush_output();
    }
}

fn reap_all_children(state: &mut State) {
    loop {
        let mut status: libc::c_int = 0;
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid > 0 {
            state.reaped += 1;
            if pid == state.primary_pid {
                if libc::WIFEXITED(status) {
                    state.primary_exit = Some(PrimaryExit::Code(libc::WEXITSTATUS(status)));
                } else if libc::WIFSIGNALED(status) {
                    state.primary_exit = Some(PrimaryExit::Signal(libc::WTERMSIG(status)));
                } else {
                    state.primary_exit = Some(PrimaryExit::Code(1));
                }
            }
        } else if pid == 0 {
            break;
        } else {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
    }
}

fn handle_command(state: &mut State, pipe: &SignalPipe, line: &str) -> String {
    let request: Request = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(error) => return json_error(format!("invalid request: {error}")),
    };

    match request.op.as_str() {
        "register" => {
            let (session, pgid) = match parse_session_pgid(&request) {
                Ok(values) => values,
                Err(error) => return json_error(error),
            };
            if pgid <= 1 || pgid == unsafe { libc::getpgrp() } {
                return json_error(format!("invalid pgid {pgid}"));
            }
            state
                .sessions
                .entry(session)
                .or_default()
                .insert(pgid);
            json!({"ok": true}).to_string()
        }
        "unregister" => {
            let (session, pgid) = match parse_session_pgid(&request) {
                Ok(values) => values,
                Err(error) => return json_error(error),
            };
            let mut remove_session = false;
            if let Some(pgids) = state.sessions.get_mut(&session) {
                pgids.remove(&pgid);
                remove_session = pgids.is_empty();
            }
            if remove_session {
                state.sessions.remove(&session);
            }
            json!({"ok": true}).to_string()
        }
        "kill_session" => {
            let session = match parse_session(&request) {
                Ok(session) => session,
                Err(error) => return json_error(error),
            };
            let term_ms = request.term_ms.unwrap_or(DEFAULT_TERM_MS);
            let (escalated, remaining) = kill_session(state, pipe, &session, term_ms);
            json!({
                "ok": true,
                "escalated": escalated,
                "remaining": remaining,
            })
            .to_string()
        }
        "status" => {
            let sessions = state.sessions.len();
            let pgids: usize = state.sessions.values().map(BTreeSet::len).sum();
            json!({
                "ok": true,
                "sessions": sessions,
                "pgids": pgids,
                "reaped": state.reaped,
            })
            .to_string()
        }
        other => json_error(format!("unknown op '{other}'")),
    }
}

fn json_error(message: String) -> String {
    json!({"ok": false, "error": message}).to_string()
}

fn parse_session(request: &Request) -> Result<String, String> {
    match request.session.as_deref() {
        Some(session) if !session.is_empty() => Ok(session.to_string()),
        _ => Err("missing or empty session".to_string()),
    }
}

fn parse_session_pgid(request: &Request) -> Result<(String, i32), String> {
    let session = parse_session(request)?;
    let pgid = match request.pgid {
        Some(pgid) if pgid > 0 => pgid,
        _ => return Err("missing or invalid pgid".to_string()),
    };
    Ok((session, pgid))
}

fn safe_target_pgid(pgid: i32) -> bool {
    pgid > 1 && pgid != unsafe { libc::getpgrp() }
}

fn kill_session(
    state: &mut State,
    pipe: &SignalPipe,
    session: &str,
    term_ms: u64,
) -> (bool, usize) {
    let pgids: Vec<i32> = state
        .sessions
        .get(session)
        .map(|set| {
            set.iter()
                .copied()
                .filter(|pgid| safe_target_pgid(*pgid))
                .collect()
        })
        .unwrap_or_default();

    for &pgid in &pgids {
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }

    let deadline = Instant::now() + Duration::from_millis(term_ms);
    loop {
        reap_all_children(state);
        let live = any_live_in_groups(&pgids) || !scan_env_session_pids(session).is_empty();
        if !live {
            break;
        }
        if SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let wait = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(POLL_STEP_MS))
            .max(Duration::from_millis(1));
        wait_or_sleep(pipe, wait);
    }

    reap_all_children(state);
    let surviving_groups: Vec<i32> = pgids
        .iter()
        .copied()
        .filter(|pgid| pgid_has_live(*pgid))
        .collect();
    let env_pids = scan_env_session_pids(session);
    let escalated = !surviving_groups.is_empty() || !env_pids.is_empty();

    if escalated {
        for &pgid in &pgids {
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
        for pid in &env_pids {
            unsafe {
                libc::kill(*pid, libc::SIGKILL);
            }
        }

        let kill_deadline = Instant::now() + Duration::from_millis(KILL_WAIT_MS);
        loop {
            reap_all_children(state);
            let group_live = any_live_in_groups(&pgids);
            let current_env_pids = scan_env_session_pids(session);
            if !group_live && current_env_pids.is_empty() {
                break;
            }
            if Instant::now() >= kill_deadline {
                break;
            }
            for &pgid in &pgids {
                unsafe {
                    libc::kill(-pgid, libc::SIGKILL);
                }
            }
            for pid in &current_env_pids {
                unsafe {
                    libc::kill(*pid, libc::SIGKILL);
                }
            }
            wait_or_sleep(pipe, Duration::from_millis(5));
        }
    }

    reap_all_children(state);
    let remaining = count_live_session_pids(&pgids, session);
    (escalated, remaining)
}

fn shutdown(
    state: &mut State,
    pipe: &SignalPipe,
    primary_pgid: i32,
    stop_timeout_ms: u64,
) {
    let mut groups = BTreeSet::new();
    if safe_target_pgid(primary_pgid) {
        groups.insert(primary_pgid);
    }
    for pgids in state.sessions.values() {
        for &pgid in pgids {
            if safe_target_pgid(pgid) {
                groups.insert(pgid);
            }
        }
    }
    let group_list: Vec<i32> = groups.iter().copied().collect();
    let sessions: Vec<String> = state.sessions.keys().cloned().collect();

    for &pgid in &group_list {
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
    }

    let deadline = Instant::now() + Duration::from_millis(stop_timeout_ms);
    loop {
        reap_all_children(state);
        if shutdown_groups_and_children_gone(&group_list) {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let wait = deadline
            .saturating_duration_since(now)
            .min(Duration::from_millis(20))
            .max(Duration::from_millis(1));
        wait_or_sleep(pipe, wait);
    }

    reap_all_children(state);
    let env_pids = scan_all_env_session_pids(&sessions);
    let need_escalation =
        any_live_in_groups(&group_list) || !live_children_of_self().is_empty() || !env_pids.is_empty();

    if need_escalation {
        let kill_deadline = Instant::now() + Duration::from_millis(KILL_WAIT_MS);
        loop {
            reap_all_children(state);
            let mut any_live = false;
            for &pgid in &group_list {
                if pgid_has_live(pgid) {
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                    any_live = true;
                }
            }
            for pid in live_children_of_self() {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
                any_live = true;
            }
            for pid in scan_all_env_session_pids(&sessions) {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
                any_live = true;
            }
            if !any_live {
                break;
            }
            if Instant::now() >= kill_deadline {
                break;
            }
            wait_or_sleep(pipe, Duration::from_millis(5));
        }
    }

    reap_all_children(state);
    let self_pid = unsafe { libc::getpid() };
    for pid in live_children_of(self_pid) {
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }

    let drain_deadline = Instant::now() + Duration::from_millis(200);
    loop {
        reap_all_children(state);
        if live_children_of(self_pid).is_empty() {
            break;
        }
        if Instant::now() >= drain_deadline {
            break;
        }
        wait_or_sleep(pipe, Duration::from_millis(5));
    }
    reap_all_children(state);
}

fn shutdown_groups_and_children_gone(groups: &[i32]) -> bool {
    if any_live_in_groups(groups) {
        return false;
    }
    live_children_of_self().is_empty()
}

fn proc_stat(pid: i32) -> Option<ProcStat> {
    let content = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let right_paren = content.rfind(')')?;
    let rest = content.get(right_paren + 1..)?.trim_start();
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse::<i32>().ok()?;
    let pgrp = fields.next()?.parse::<i32>().ok()?;
    Some(ProcStat { state, ppid, pgrp })
}

fn alive_proc_stats() -> Vec<(i32, ProcStat)> {
    let mut result = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return result;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = name.parse::<i32>() else {
            continue;
        };
        if let Some(stat) = proc_stat(pid) {
            if stat.alive() {
                result.push((pid, stat));
            }
        }
    }
    result
}

fn any_live_in_groups(pgids: &[i32]) -> bool {
    if pgids.is_empty() {
        return false;
    }
    let mut candidates = Vec::new();
    for &pgid in pgids {
        let result = unsafe { libc::kill(-pgid, 0) };
        if result == 0 {
            candidates.push(pgid);
        } else {
            let error = io::Error::last_os_error().raw_os_error();
            if error == Some(libc::EPERM) {
                candidates.push(pgid);
            }
        }
    }
    if candidates.is_empty() {
        return false;
    }
    let stats = alive_proc_stats();
    stats
        .iter()
        .any(|(_, stat)| candidates.contains(&stat.pgrp))
}

fn pgid_has_live(pgid: i32) -> bool {
    any_live_in_groups(&[pgid])
}

fn live_children_of(ppid: i32) -> Vec<i32> {
    let mut result = Vec::new();
    for (pid, stat) in alive_proc_stats() {
        if stat.ppid == ppid {
            result.push(pid);
        }
    }
    result
}

fn live_children_of_self() -> Vec<i32> {
    live_children_of(unsafe { libc::getpid() })
}

fn scan_env_session_pids(session: &str) -> Vec<i32> {
    let needle = format!("RIDEALONG_SESSION_ID={session}");
    let needle_bytes = needle.as_bytes();
    let self_pid = unsafe { libc::getpid() };
    let mut result = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return result;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Ok(pid) = name.parse::<i32>() else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        let Some(stat) = proc_stat(pid) else {
            continue;
        };
        if !stat.alive() {
            continue;
        }
        let Ok(environ) = fs::read(format!("/proc/{pid}/environ")) else {
            continue;
        };
        if environ
            .split(|&byte| byte == 0)
            .any(|entry| entry == needle_bytes)
        {
            result.push(pid);
        }
    }
    result
}

fn scan_all_env_session_pids(sessions: &[String]) -> Vec<i32> {
    let mut result = BTreeSet::new();
    for session in sessions {
        for pid in scan_env_session_pids(session) {
            result.insert(pid);
        }
    }
    result.into_iter().collect()
}

fn count_live_session_pids(pgids: &[i32], session: &str) -> usize {
    let mut pids = BTreeSet::new();
    if !pgids.is_empty() {
        for (pid, stat) in alive_proc_stats() {
            if pgids.contains(&stat.pgrp) {
                pids.insert(pid);
            }
        }
    }
    for pid in scan_env_session_pids(session) {
        pids.insert(pid);
    }
    pids.len()
}
