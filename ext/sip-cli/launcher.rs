//! Bundled macOS launcher. Build directly with rustc so it cannot link the backend.
//! Resolve the executable itself, even when invoked as ~/.local/bin/sip.
use std::{env, io, os::unix::process::CommandExt, process::Command};

fn main() -> io::Result<()> {
    let app = env::current_exe()?.canonicalize()?.with_file_name("Sip");
    let mut command = Command::new(app);
    let mut args = env::args_os().skip(1).peekable();
    // The existing worker protocol is handled directly by both executables.
    if !args.peek().is_some_and(|arg| arg == "--asr-worker") {
        command.arg("--sip-cli");
    }
    // Replace this process, preserving the caller's pipes, signals and exit status.
    Err(command.args(args).exec())
}
