"""
[INPUT]: 刚完成签名的 Sip.app、同目录的 CLI 启动器和应用短版本。
[OUTPUT]: 核对两个可执行文件的架构。用真实符号链接验证无窗口分派。
[POS]: macos_sign.py 只在新构建签名后调用。Intel 验收只运行已验签的应用。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import json
from pathlib import Path
import platform
import plistlib
import subprocess
import sys
import tempfile
import wave

from release_api import require


def architectures(app):
    commands = app / "Contents/MacOS"

    def slices(name):
        return set(subprocess.check_output(["lipo", "-archs", commands / name], text=True).split())

    native = slices("Sip")
    require(native and native == slices("sip-cli"), "sip-cli 架构与 Sip 不同")
    return native


def verify_cli(app):
    app = app.resolve()
    target = architectures(app)
    if platform.machine() not in target:
        print("交叉构建，仅核对 sip-cli 与主程序的架构和签名", sorted(target))
        return
    version = plistlib.loads((app / "Contents/Info.plist").read_bytes())["CFBundleShortVersionString"]
    with tempfile.TemporaryDirectory(prefix="sip-cli-") as tmp:
        home = Path(tmp).resolve()
        link = home / "sip"
        link.symlink_to(app / "Contents/MacOS/sip-cli")
        data = home / "默认书库"
        library = home / "Test 书库"
        env = {
            "HOME": str(home), "TMPDIR": str(home), "PATH": "/usr/bin:/bin",
            "SIP_DATA_DIR": str(data), "SIP_USE_KEYCHAIN": "false",
            "SUBCAST_DATA_DIR": str(home / "media"), "SUBCAST_TEST_AGENT_DIR": str(home / "agents"),
        }

        def run(*args, stdin="", code=0):
            result = subprocess.run([link, *args], cwd=home, env=env, input=stdin, timeout=30,
                                    capture_output=True, text=True)
            require(result.returncode == code,
                    f"sip {args[0]} 退出码 {result.returncode}，预期 {code}。{result.stderr[-512:]}")
            return result

        require(run("--version").stdout == f"sip {version}\n", "签名后 CLI 版本与应用不符")
        bad = run("--invalid-option", code=2)
        require(not bad.stdout and bad.stderr, "用法错误须写入标准错误")
        require(not data.exists(), "快速命令不应打开数据库")
        result = run("--data-dir", library, "--json", "doctor")
        report = json.loads(result.stdout)
        require(report.get("headless") is True and report.get("dataDir") == str(library),
                "CLI 诊断未使用指定的独立书库")
        ping = run("mcp", stdin='{"jsonrpc":"2.0","id":42,"method":"ping"}\n')
        require(json.loads(ping.stdout) == {"jsonrpc": "2.0", "id": 42, "result": {}},
                "MCP 标准输入输出回执异常")
        # 验证转写子进程的正常解码路径。不调用模型、麦克风或第三方服务。
        source, output = home / "静音 样本.wav", home / "解码.wav"
        with wave.open(str(source), "wb") as audio:
            audio.setparams((1, 2, 16000, 0, "NONE", ""))
            audio.writeframes(bytes(16000))
        run("--asr-worker", "--decode", source, output)
        with wave.open(str(output), "rb") as audio:
            require(audio.getnchannels() == 1 and audio.getframerate() == 16000 and audio.getnframes() > 0,
                    "音频子进程未返回单声道采样")
        print(f"sip {version} 启动器通过版本、退出码、独立书库、MCP 与解码检查")


if __name__ == "__main__":
    app = Path(sys.argv[1])
    require(platform.machine() == "x86_64" and architectures(app) == {"x86_64"}, "Intel 验收须在原生架构执行")
    verify_cli(app)
