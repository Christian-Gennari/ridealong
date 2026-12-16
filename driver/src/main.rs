mod atspi;
mod audio;
mod capture;
mod evdev;
mod init;
mod input;
mod keeper;
pub mod macos;
mod overlay;
mod panic;
mod rpc;
mod session;
mod uinput;
mod wayland;
pub mod windows;
mod x11;

use std::env;
use std::path::PathBuf;
use std::process;

const TOP_USAGE: &str = "Usage:
  ridealong-desktop init [--registry-sock <path>] [--stop-timeout-ms <ms>] -- <cmd> [args...]
  ridealong-desktop serve [--socket <path>] [--display <display>] [--backend auto|x11|wayland|macos|windows] [--host-mode] [--evdev-monitor]
  ridealong-desktop keeper --slice <unit> --watch-sock <path> [--cgroup-path <path>] [--grace-ms <ms>] [--systemctl-bin <path>]
  ridealong-desktop --help";

const SERVE_USAGE: &str = "Usage:
  ridealong-desktop serve [--socket <path>] [--display <display>] [--backend auto|x11|wayland|macos|windows] [--host-mode] [--evdev-monitor]

Options:
  --socket <path>     Unix socket path (default $RIDEALONG_DESKTOP_SOCK, else /tmp/ridealong/desktop.sock).
  --display <display> X11 display (default $DISPLAY or :99).
  --backend <name>    Backend selection: auto, x11, wayland, macos or windows (default auto).
  --host-mode         Enable host takeover mode defaults and physical input monitoring.
  --evdev-monitor     Monitor physical /dev/input/event* devices for human activity.
  --help              Show this help text.";

const KEEPER_USAGE: &str = "Usage:
  ridealong-desktop keeper --slice <unit> --watch-sock <path> [--cgroup-path <path>] [--grace-ms <ms>] [--systemctl-bin <path>]

Options:
  --slice <unit>          Session systemd slice/unit to stop on abnormal exit (e.g. ridealong-<session>.slice).
  --watch-sock <path>     Unix socket connected to the host daemon's watch endpoint.
  --cgroup-path <path>    Optional cgroup v2 directory; writes 1 to cgroup.kill as backstop.
  --grace-ms <ms>         Delay before stop after abrupt socket close (default 100).
  --systemctl-bin <path>  systemctl binary path (default systemctl).
  --help                  Show this help text.";

const INIT_USAGE: &str = "Usage:
  ridealong-desktop init [--registry-sock <path>] [--stop-timeout-ms <ms>] -- <cmd> [args...]

Options:
  --registry-sock <path>    Listen on a Unix socket for session process-group commands.
  --stop-timeout-ms <ms>    Grace period before SIGKILL on shutdown (default 12000).
  --help                    Show this help text.";

enum ParsedAction {
    Help(&'static str),
    Run(Subcommand),
}

enum Subcommand {
    Init(init::InitOptions),
    Serve(rpc::ServeOptions),
    Keeper(keeper::KeeperOptions),
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match parse_args(&args) {
        Ok(ParsedAction::Help(text)) => {
            println!("{text}");
        }
        Ok(ParsedAction::Run(Subcommand::Init(options))) => match init::run(options) {
            Ok(code) => process::exit(code),
            Err(err) => {
                eprintln!("ridealong-desktop init: {err}");
                process::exit(1);
            }
        },
        Ok(ParsedAction::Run(Subcommand::Serve(options))) => match rpc::run(options) {
            Ok(code) => process::exit(code),
            Err(err) => {
                eprintln!("ridealong-desktop serve: {err}");
                process::exit(1);
            }
        },
        Ok(ParsedAction::Run(Subcommand::Keeper(options))) => match keeper::run(options) {
            Ok(code) => process::exit(code),
            Err(err) => {
                eprintln!("ridealong-desktop keeper: {err}");
                process::exit(1);
            }
        },
        Err(err) => {
            eprintln!("ridealong-desktop: {err}\n\n{TOP_USAGE}");
            process::exit(2);
        }
    }
}

fn parse_args(args: &[String]) -> Result<ParsedAction, String> {
    let Some(first) = args.first() else {
        return Err("missing subcommand".to_string());
    };
    match first.as_str() {
        "-h" | "--help" | "help" => Ok(ParsedAction::Help(TOP_USAGE)),
        "init" => parse_init_args(&args[1..]),
        "serve" => parse_serve_args(&args[1..]),
        "keeper" => match keeper::parse_args(&args[1..])? {
            keeper::KeeperAction::Help => Ok(ParsedAction::Help(KEEPER_USAGE)),
            keeper::KeeperAction::Run(options) => Ok(ParsedAction::Run(Subcommand::Keeper(options))),
        },
        other => Err(format!("unknown subcommand '{other}'")),
    }
}

fn parse_init_args(args: &[String]) -> Result<ParsedAction, String> {
    let mut registry_sock: Option<PathBuf> = None;
    let mut stop_timeout_ms: u64 = init::DEFAULT_STOP_TIMEOUT_MS;
    let mut command: Vec<String> = Vec::new();
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            command.extend_from_slice(&args[i + 1..]);
            break;
        }
        if arg == "-h" || arg == "--help" {
            return Ok(ParsedAction::Help(INIT_USAGE));
        }
        if arg == "--registry-sock" {
            i += 1;
            let value = args
                .get(i)
                .ok_or_else(|| "--registry-sock requires a path".to_string())?;
            if value.is_empty() {
                return Err("--registry-sock requires a non-empty path".to_string());
            }
            registry_sock = Some(PathBuf::from(value));
        } else if let Some(value) = arg.strip_prefix("--registry-sock=") {
            if value.is_empty() {
                return Err("--registry-sock requires a non-empty path".to_string());
            }
            registry_sock = Some(PathBuf::from(value));
        } else if arg == "--stop-timeout-ms" {
            i += 1;
            let value = args
                .get(i)
                .ok_or_else(|| "--stop-timeout-ms requires a number".to_string())?;
            stop_timeout_ms = value
                .parse::<u64>()
                .map_err(|_| format!("invalid --stop-timeout-ms value '{value}'"))?;
        } else if let Some(value) = arg.strip_prefix("--stop-timeout-ms=") {
            stop_timeout_ms = value
                .parse::<u64>()
                .map_err(|_| format!("invalid --stop-timeout-ms value '{value}'"))?;
        } else if arg.starts_with('-') {
            return Err(format!("unknown option '{arg}' for init"));
        } else {
            return Err(format!(
                "unexpected argument '{arg}' before '--' (use '-- <cmd> [args...]')"
            ));
        }
        i += 1;
    }

    if command.is_empty() {
        return Err("init requires a command after '--'".to_string());
    }

    Ok(ParsedAction::Run(Subcommand::Init(init::InitOptions {
        registry_sock,
        stop_timeout_ms,
        command,
    })))
}

fn parse_serve_args(args: &[String]) -> Result<ParsedAction, String> {
    let mut socket = env::var("RIDEALONG_DESKTOP_SOCK")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp/ridealong/desktop.sock"));
    let mut display = env::var("DISPLAY").unwrap_or_else(|_| ":99".to_string());
    let mut backend = "auto".to_string();
    let mut host_mode = false;
    let mut evdev_monitor = false;
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];
        if arg == "-h" || arg == "--help" {
            return Ok(ParsedAction::Help(SERVE_USAGE));
        }
        if arg == "--socket" {
            i += 1;
            let value = args
                .get(i)
                .ok_or_else(|| "--socket requires a path".to_string())?;
            if value.is_empty() {
                return Err("--socket requires a non-empty path".to_string());
            }
            socket = PathBuf::from(value);
        } else if let Some(value) = arg.strip_prefix("--socket=") {
            if value.is_empty() {
                return Err("--socket requires a non-empty path".to_string());
            }
            socket = PathBuf::from(value);
        } else if arg == "--display" {
            i += 1;
            let value = args
                .get(i)
                .ok_or_else(|| "--display requires a value".to_string())?;
            if value.is_empty() {
                return Err("--display requires a non-empty value".to_string());
            }
            display = value.clone();
        } else if let Some(value) = arg.strip_prefix("--display=") {
            if value.is_empty() {
                return Err("--display requires a non-empty value".to_string());
            }
            display = value.to_string();
        } else if arg == "--backend" {
            i += 1;
            let value = args
                .get(i)
                .ok_or_else(|| "--backend requires a value".to_string())?;
            backend = value.clone();
        } else if let Some(value) = arg.strip_prefix("--backend=") {
            backend = value.to_string();
        } else if arg == "--host-mode" {
            host_mode = true;
        } else if arg == "--evdev-monitor" {
            evdev_monitor = true;
        } else {
            return Err(format!("unknown option '{arg}' for serve"));
        }
        i += 1;
    }

    if backend != "auto"
        && backend != "x11"
        && backend != "wayland"
        && backend != "macos"
        && backend != "windows"
    {
        return Err(format!(
            "invalid --backend value '{backend}' (expected auto, x11, wayland, macos or windows)"
        ));
    }

    Ok(ParsedAction::Run(Subcommand::Serve(rpc::ServeOptions {
        socket,
        display,
        backend,
        host_mode,
        evdev_monitor,
    })))
}
