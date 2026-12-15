mod init;

use std::env;
use std::path::PathBuf;
use std::process;

const TOP_USAGE: &str = "Usage:
  ridealong-desktop init [--registry-sock <path>] [--stop-timeout-ms <ms>] -- <cmd> [args...]
  ridealong-desktop --help";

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
    Serve(Vec<String>),
    Keeper(Vec<String>),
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
        Ok(ParsedAction::Run(Subcommand::Serve(args))) => {
            eprintln!(
                "ridealong-desktop: subcommand 'serve' is not implemented in Phase 0 ({} args)",
                args.len()
            );
            process::exit(2);
        }
        Ok(ParsedAction::Run(Subcommand::Keeper(args))) => {
            eprintln!(
                "ridealong-desktop: subcommand 'keeper' is not implemented in Phase 0 ({} args)",
                args.len()
            );
            process::exit(2);
        }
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
        "serve" => Ok(ParsedAction::Run(Subcommand::Serve(args[1..].to_vec()))),
        "keeper" => Ok(ParsedAction::Run(Subcommand::Keeper(args[1..].to_vec()))),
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
