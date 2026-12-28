# sync_v2/
> L2 | Parent: ../../AGENTS.md

books.rs - 仅接收不上传原书与书摘。书目、书内批注和按需下载。同一书籍按文件摘要关联。
subscriptions.rs - 订阅、分组和节目。按用户授权拆分订阅与媒体。
reading.rs - 阅读进度、划线与生词。播放进度需要额外授权。
content.rs - 仅接收不上传正文。双语字幕和剪藏正文。索引只引用对应目录的内容。
settings.rs - 阅读记忆、界面与模型偏好。共享键白名单隔离快捷提示词。
keys.rs - 密码按当前目录读取。独立口令加密的模型密钥迁移。用户主动备份或恢复。

[PROTOCOL]: Update this header on change, then check AGENTS.md
