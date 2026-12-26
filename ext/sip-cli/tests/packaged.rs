//! [INPUT]: release-macos.sh 的启动器、独立 CLI 和真实的模块注册入口。
//! [OUTPUT]: 比对输出、错误码、代理脱敏、隔离书库、转写和 MCP。覆盖启动器自指。
//! [POS]: 用无测试框架的可执行文件模拟宿主。注册返回后用专用退出码表示进入图形界面。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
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
    // 帮助保留可设置的变量名。不得把代理值带入输出或错误信息。
    for flag in ["--help", "-h"] {
        let help = command()
            .env("SIP_PROXY", "http://example:sip-test-proxy@127.0.0.1:8080")
            .arg(flag)
            .output()
            .unwrap();
        assert!(help.status.success());
        let text = String::from_utf8(help.stdout).unwrap();
        assert!(text.contains("SIP_PROXY"));
        assert!(!text.contains("sip-test-proxy"));
        assert!(help.stderr.is_empty());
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

    // 在大小写敏感的测试磁盘上，也用同一 inode 覆盖手动复制成 sip 的情况。
    let moved = home.join("tools");
    fs::create_dir(&moved).unwrap();
    let single = moved.join("Sip");
    fs::copy(bin.join("sip-cli"), &single).unwrap();
    let bad = isolated(&single).arg("--version").output().unwrap();
    assert!(!bad.status.success() && bad.stdout.is_empty());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("cannot launch itself"));
}

#[cfg(not(unix))]
fn main() {}
