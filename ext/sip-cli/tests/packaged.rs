//! Exercise the real launcher and NSH registration hook without opening a window.
//! The test executable doubles as the app so the Rust test harness must be off.
#[cfg(unix)]
fn main() {
    use std::{
        env, fs,
        io::Write,
        os::unix::fs::symlink,
        path::Path,
        process::{Command, Stdio},
    };

    // In the real app NSH opens the UI after registry() returns.
    const GUI_START: i32 = 77;
    if env::var_os("SIP_TEST_RUNNER").is_some() {
        sip_native::registry();
        std::process::exit(GUI_START);
    }

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let app = home.join("Moved Sip.app");
    let bin = app.join("Contents/MacOS");
    fs::create_dir_all(&bin).unwrap();
    symlink(env::current_exe().unwrap(), bin.join("Sip")).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let built = Command::new("bash")
        .arg("-ec")
        .arg(r#"ROOT_DIR="$PWD"; source scripts/release-macos.sh; sip_build_cli_launcher "$1""#)
        .arg("build-launcher")
        .arg(&app)
        .current_dir(root)
        .status()
        .unwrap();
    assert!(built.success());

    let link = home.join("sip");
    symlink(bin.join("sip-cli"), &link).unwrap();
    let data = home.join("isolated data");
    let isolated = |program: &Path| {
        let mut cmd = Command::new(program);
        cmd.env_clear()
            .env("HOME", home)
            .env("SIP_TEST_RUNNER", "1")
            .env("SIP_DATA_DIR", &data)
            .env("SUBCAST_DATA_DIR", home.join("media"))
            .current_dir(home);
        cmd
    };
    let command = || isolated(&link);

    let gui = isolated(&bin.join("Sip")).output().unwrap();
    assert_eq!(gui.status.code(), Some(GUI_START));

    let version = command().arg("--version").output().unwrap();
    assert!(version.status.success());
    assert_eq!(
        version.stdout,
        format!("sip {}\n", sip_native::APP_VERSION).as_bytes()
    );
    let invalid = command().arg("--invalid-option").output().unwrap();
    assert_eq!(invalid.status.code(), Some(2));
    assert!(invalid.stdout.is_empty() && !invalid.stderr.is_empty());
    let standalone = Path::new(env!("CARGO_BIN_EXE_sip-cli"));
    for args in [
        &["--help"][..],
        &["completions", "bash"],
        &["skill", "--format", "compact"],
    ] {
        let expected = isolated(standalone).args(args).output().unwrap();
        let actual = command().args(args).output().unwrap();
        assert!(expected.status.success());
        assert_eq!(actual, expected, "launcher changed {args:?}");
    }
    assert!(!data.exists(), "fast paths should not open the database");

    let library = home.join("Test 书库");
    let doctor = command()
        .arg("--data-dir")
        .arg(&library)
        .args(["--json", "doctor"])
        .output()
        .unwrap();
    assert!(doctor.status.success());
    let report: serde_json::Value = serde_json::from_slice(&doctor.stdout).unwrap();
    assert_eq!(report["headless"], true);
    assert_eq!(report["dataDir"], library.to_str().unwrap());

    let worker = command().arg("--asr-worker").output().unwrap();
    assert_eq!(worker.status.code(), Some(1));
    let error: serde_json::Value = serde_json::from_slice(&worker.stdout).unwrap();
    assert_eq!(error["type"], "error");

    let mut child = command()
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.take().unwrap(),
        "{}",
        serde_json::json!({"id": 42, "method": "ping"})
    )
    .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        reply,
        serde_json::json!({"id": 42, "jsonrpc": "2.0", "result": {}})
    );
}

#[cfg(not(unix))]
fn main() {}
