#!/usr/bin/env python3
"""
[INPUT]: 锁定的 WXT 依赖、Safari 原生工程和待签名的 Sip.app。
[OUTPUT]: 在隔离目录构建并校验双架构 Safari 扩展。只复制扩展本身。
[POS]: macos_sign.py 在签名前调用 embed。验签与公证缓存复用 inspect。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile

from release_api import require

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extensions/sip-extension"
PLUGIN = Path("Contents/PlugIns/Sip Extension Extension.appex")
IDENTIFIER = "ai.qiaomu.sip.browser.Extension"
ENTITLEMENTS = SOURCE / "scripts/sip-ext-appex.entitlements"


def inspect(app):
    plugin = app / PLUGIN
    require(plugin.is_dir() and not plugin.is_symlink(), "未找到内置 Safari 扩展")
    contents = plugin / "Contents"
    host = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    require(host.get("CFBundleIdentifier") == "ai.qiaomu.sip" and
            info.get("CFBundleIdentifier") == IDENTIFIER, "Safari 宿主或扩展标识不符")
    require(info["NSExtension"]["NSExtensionPointIdentifier"] == "com.apple.Safari.web-extension",
            "内置的组件不是 Safari 网页扩展")
    config = json.loads((SOURCE / "package.json").read_bytes())
    version = config["version"]
    build = 0
    for number in version.split("."):
        build = build * 100 + int(number)
    revision = config.get("safariBuildRevision", 0)
    expected = f"{build}.{revision}" if revision else str(build)
    manifest = json.loads((contents / "Resources/manifest.json").read_bytes())
    require(info["CFBundleVersion"] == expected and manifest["manifest_version"] == 2 and
            version == info["CFBundleShortVersionString"] == manifest["version"], "Safari 扩展版本不符")
    binary = contents / "MacOS" / info["CFBundleExecutable"]
    arches = subprocess.check_output(["lipo", "-archs", binary], text=True).split()
    require(set(arches) == {"x86_64", "arm64"}, f"Safari 架构不符 {arches}")
    return plugin


def embed(app):
    # 只复制构建所需输入。保留开发目录的依赖、Chrome 产物及独立版宿主。
    with tempfile.TemporaryDirectory(prefix="sip-safari-") as temp:
        folder = Path(temp) / "extensions/sip-extension"
        folder.mkdir(parents=True)
        for name in ("package.json", "package-lock.json", "tsconfig.json", "wxt.config.ts"):
            shutil.copy2(SOURCE / name, folder / name)
        for name in ("src", "public", "scripts", "tests", "safari-app/Sip Extension"):
            shutil.copytree(SOURCE / name, folder / name, ignore=shutil.ignore_patterns(
                ".DS_Store", "__pycache__", "xcuserdata"))
        assets = Path(temp) / "assets"
        assets.mkdir()
        shutil.copy2(ROOT / "assets/app-icon.icns", assets)
        env = {k: os.environ[k] for k in ("HOME", "USER", "PATH", "LANG", "TMPDIR", "DEVELOPER_DIR")
               if k in os.environ}
        subprocess.run(["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"],
                       cwd=folder, env=env, check=True)
        subprocess.run(["npm", "run", "package:safari", "--", "--build-only"],
                       cwd=folder, env=env, check=True)
        product = folder / "safari-app/build/Build/Products/Release/Sip Extension.app"
        dest = app / PLUGIN
        require(not dest.exists(), f"待签名应用已有 Safari 扩展，请重新打包：{dest}")
        shutil.copytree(product / PLUGIN, dest)
    return inspect(app)
