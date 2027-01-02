# workflows/
> L2 | Parent: ../AGENTS.md

build-windows.yml: 计算摘要前加入 NeuTTS DLL 和许可。在冷启动与重启阶段通过 MCP 诊断核验 Windows 增量自动更新目录安全。 以合成进度验证原生更新操作。验证 320 点宽的桌面字幕和调色控件。校验 Windows NSH 发行包摘要与版本。核验四语 115% 剪藏栏与窄窗听写状态。恢复缓存后，从原生锁文件统一图标库和宿主的 nsh-core。截图核对会话草稿恢复、图标切换和解锁。在本机目标验证导读分句、原句反馈、对读证据和限时选读。核验两种卡片的同主题跳转、对读和返回。独立布局任务在 Windows 原生窗口检查 250 点剪藏栏、往返拖宽和三项点击。检查纯墨深色开关。核对百段长文跳转、Markdown 主动导读和限时选读、440 点助理完整选句、短答原段回跳、中断保留半段和原题重试、长划线核对与追问展开收起、四语重答与前后文、译文提示与答题和 480 点原文对照。截图分组上传。用模拟工具检查安装包首启和重启。验证盘符、网络共享路径和书架拖入回读。对解压的 Sip.exe 发送 480 条 MCP 请求。并行检查源码、测试翻译和构建 Windows ZIP。用 Node 验证中文路径、参数与更新判定。检查 Codex 与 dsh 启动和重启时的控制台。检查任务复验 NSH 编译记录。用 WebView2 打印三页合成文章并复核录制、字幕烧录和可开关字幕。样张、视频与发布包隔离。解压 ZIP 启动 Sip.exe，验证剪藏与书签握手。打包命中后跳过大缓存。两项通过后复验 SHA-256 与 ZIP 并上传。
build-linux.yml: 计算摘要前加入 NeuTTS 共享库和许可。 恢复缓存后，从原生锁文件统一图标库和宿主的 nsh-core。在本机目标验证导读分句、原声音轨与下载器探测。打包前检查 H.264、AAC 与 HLS 元件。分步安装 GTK、完整 GStreamer 编解码插件（libav/bad/ugly）和固定摘要的 NSH。分别记录耗时。无发布候选同次打包生成 AppImage。无 FUSE 启动并比对实际程序与压缩包后独立上传。验证书架拖入与回读。在独立 XDG 目录回收、核对并还原文章。运行本机 AI 离线测试。为 nsh check 恢复依赖缓存。原生程序按源码单独校验。构建 GTK 包并启动验证。仅有正式标签时上传到 Release。
build-linux-arm64.yml: 独立于八件发布门禁，在 `ubuntu-24.04-arm` 使用固定摘要的 `nsh-linux-arm64.tar.gz` 与便携 ARMv8-A 配置（`ggml-portable-arm64.cmake`）构建并无 FUSE 启动验收 `Sip-*-linux-aarch64.tar.gz` / `.AppImage`，稳定正式标签或手动指定标签时上传至对应 Release。

prepare-main.yml: 所有者推送 main 后按 Git 树判断是否备包。并行派发两个候选并回执准确任务编号。过时的自动候选按提交取消。
copy-release-assets.yml: intel 只读公开附件。intel-draft 只为下载草稿使用写权限。两者在原生 Intel Mac 核对镜像、签名、公证和命令行。检查任务来源和文件摘要。audit 只读。copy 只向指定草稿写入八个副本。预传锁定下个补丁和原主干。含同次 Linux 构建的 AppImage 与校验文件。

两端只为 runner 分配 16 个代码生成单元。保留优化等级与符号剥离。
恢复程序后核对摘要。NSH 校验编译输入后再决定是否复用。
留空 release_tag 时，两端仅生成 CI 产物。main 上的任务可保存缓存。自动候选按 source 校验实际提交，并与手动构建分开排队。
candidate 指定统一版本与构建号。候选任务不进入写入 Release 的作业。
release.sh 已捆绑两端安装包时，发布事件跳过重复构建。
check-build-cache.py 记录编译库数量和构建耗时。

[PROTOCOL]: Update this header on change, then check AGENTS.md
