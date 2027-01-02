#!/usr/bin/env bash
# [INPUT]: 公开发布的 appimagetool 1.9.1、Type 2 runtime 20251108 及各自的 SHA-256（支持 x86_64 与 aarch64）。
# [OUTPUT]: AppImage 封装前补入 NeuTTS 库与许可。 GitHub Actions 的 NSH_APPIMAGETOOL 指向使用固定 runtime 的包装器。
# [POS]: Linux 无发布候选任务与 ARM64 打包任务在 NSH 打包前执行。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail

arch="$(uname -m)"
case "$arch" in
  x86_64)
    tool_name="appimagetool-x86_64.AppImage"
    tool_sha="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"
    runtime_name="runtime-x86_64"
    runtime_sha="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d"
    ;;
  aarch64|arm64)
    tool_name="appimagetool-aarch64.AppImage"
    tool_sha="f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158"
    runtime_name="runtime-aarch64"
    runtime_sha="00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444"
    ;;
  *)
    echo "Unsupported Linux architecture for AppImage tooling: $arch" >&2
    exit 1
    ;;
esac

tools="$(mktemp -d "${RUNNER_TEMP:?}/sip-appimage-tools.XXXXXX")"
cp scripts/neutts.py "$tools/neu-stage.py"
cp scripts/mili_tts.py "$tools/mili_tts.py"
cp ext/subcast-core/src/local_tts_models.json "$tools/local_tts_models.json"
cd "$tools"

# 公共摘要：https://github.com/AppImage/appimagetool/releases/expanded_assets/1.9.1
curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 120 \
  "https://github.com/AppImage/appimagetool/releases/download/1.9.1/$tool_name" \
  -o appimagetool.AppImage
# 公共摘要：https://github.com/AppImage/type2-runtime/releases/expanded_assets/20251108
curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 120 \
  "https://github.com/AppImage/type2-runtime/releases/download/20251108/$runtime_name" \
  -o "$runtime_name"
sha256sum -c - <<SUMS
$tool_sha  appimagetool.AppImage
$runtime_sha  $runtime_name
SUMS

# 1.9.1 接受 --runtime-file。NSH 只传自身的参数，用包装器固定 runtime。
cat > appimagetool <<WRAPPER
#!/bin/sh
set -eu
tool_dir="\$(dirname "\$0")"
for arg in "\$@"; do
  if [ -d "\$arg" ]; then
    python3 -B "\$tool_dir/neu-stage.py" --inject "\$arg"
    python3 -B "\$tool_dir/mili_tts.py" --manifest "\$tool_dir/local_tts_models.json" --inject "\$arg"
    break
  fi
done
exec "\$tool_dir/appimagetool.AppImage" --appimage-extract-and-run \\
  --runtime-file "\$tool_dir/$runtime_name" "\$@"
WRAPPER
chmod 755 appimagetool appimagetool.AppImage
printf 'NSH_APPIMAGETOOL=%s/appimagetool\n' "$tools" >> "${GITHUB_ENV:?}"
