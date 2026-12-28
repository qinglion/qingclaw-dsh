---
description: "青狮自动故障上报、手动反馈、本机诊断导出和完整会话 ZIP 上传授权。"
kind: "package-reference"
---

# 青狮反馈

[English](README.md) | 中文

## 概述

登录青狮账号后，应用默认自动上报结构化故障摘要。摘要不含对话或附件。完整会话 ZIP 上传默认关闭，需要单独授权选中的会话。点击侧边栏底部的纸飞机打开“意见反馈”，可以管理会话共享、提交文字说明、在桌面端导出本机报告，或通过微信联系创始人。

## 目录

- [使用此包](#use-this-package)
  - [自动诊断](#automatic-diagnostics)
  - [手动反馈与本机导出](#manual-feedback)
  - [完整会话日志](#session-archives)
- [传输与存储](#delivery-and-storage)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

[青狮组合包](../../bundle/qingclaw/cordis.patch.yml)已包含此插件。自动故障上报、手动反馈和完整会话共享可以独立使用。

<a id="automatic-diagnostics"></a>
### 自动诊断

自动诊断默认开启。登录后，应用会将新发生的故障分批发到 `https://qingclaw.com/auth-api/v0/dsh/feedback`，关联当前账号。每批最多 30 条，包含随机生成的提交 UUID、应用版本、系统平台和处理器架构。每条故障记录包含时间、类别、阶段和结果，还可能包含随机操作编号、版本、耗时、退出码和已知错误码。记录不含对话内容、文件、路径、凭证、原始错误文本或反馈草稿。

开启自动诊断时，[高频搜索](../../llm/llm-qingclaw-account/README.zh.md#web-retrieval)还可能触发单独的账号统计报告。报告包含计数和随机请求编号，省略搜索内容，独立于故障批次和手动反馈。

[桌面端](../../../apps/desktop/docs/diagnostics/README.zh.md#automatic-diagnostics)在用户数据目录的 `diagnostic-uploads-v1.json` 中最多保存 10 批待传记录，使用官网来源地址和账号 ID 的摘要区分账号。退出登录会取消发送。重启后，原账号登录时可以续传。桌面端在启动、写入或重试时会检查记录是否超过 7 天。

Web Host 在内存中暂存待上报的插件和网络故障。网页版和桌面端的渲染进程将离线和未处理异常的错误码交给 Host，Host 也只在内存中暂存这些记录。退出账号或停止 Host 会清空这些内存队列。重试时沿用原提交编号。

要关闭自动诊断，请设置 `QINGCLAW_AUTO_DIAGNOSTICS=0` 并重启桌面端或 Web Host。桌面端会清空本机待传文件。本地诊断历史、手动反馈、本机导出和已经上传的数据不受影响。完整会话共享有独立开关。

<a id="manual-feedback"></a>
### 手动反馈与本机导出

选择反馈类型，填写不超过 2,000 字的描述。请勿填写敏感信息。点击“提交反馈”后，应用会将描述和分类发到同一反馈接口，关联当前账号。请保留随机生成的反馈编号，方便客服查询。如果暂时无法确认是否收到，保持草稿不变直接重试即可沿用原编号。关闭弹窗会清空草稿。

“附上诊断日志”默认关闭。勾选后会附上本机环境信息和近 7 天内最多 30 条诊断记录的快照。优先保留故障记录，剩余空间可附上当前窗口最近 5 次实时回复的记录。完整接收与回答末尾进入可视区域分别记录，通过随机操作编号关联。记录不含回复正文，切换账号即清除，仅在勾选后随反馈提交。缺少记录时无法判断送达情况。提交前可展开预览。取消勾选会丢弃这份快照。如果快照不可用，仍可单独提交文字。

桌面端的“导出客户端诊断”会在本机保存一份 TXT 报告。反馈插件不会收到保存的文件或路径。通过微信手动分享前，请先检查报告内容。

<a id="session-archives"></a>
### 完整会话日志

完整 ZIP 共享默认关闭。先选中会话，打开“意见反馈”，阅读“完整会话日志”中的说明。确认有权分享会话及其文件，勾选同意后点击“开启本会话自动上传”。应用会立即开始上传，无需提交反馈表单。

**ZIP 可能包含敏感信息。** [DSH 会话导出](../../session-query/session-log-export/README.zh.md)包含已有的对话历史和子智能体会话日志，还可能包含会话标识、工具输入与结果、文件路径、模型用量、图片和引用文件。无法获取的附件会列入 `attachments-missing.txt`。授权后续上传前，请检查对话和文件中包含的内容。

选中会话的每轮对话结束后，Host 会安排重新导出完整 ZIP。短时间内的多轮对话可以合并为一次更新。关闭弹窗或切换会话后，原会话仍在共享。每个 Host 同时只能共享一条会话。

要结束共享，请打开“意见反馈”并点击“停止自动上传”。退出账号、登录失效或停止 Host 也会结束授权。下次启动后需重新授权。停止共享会取消待传任务，已经上传的版本仍会保留。

<a id="delivery-and-storage"></a>
## 传输与存储

当前实例的所有者通过 `/api/qingclaw-feedback` 操作反馈，通过 `/api/qingclaw-session-archive` 控制会话共享。Host 在内部调用 `/api/session.export?sessionId=<id>&includeDescendants=true`，将导出的 ZIP 直接发到 `https://qingclaw.com/auth-api/v0/dsh/session-archives`。待传 ZIP 只暂存在 Host 内存中，账号认证也由 Host 处理。反馈界面接收状态和回执信息，不接收 ZIP 或登录令牌。

Host 为每次授权和每次 ZIP 提交分别生成随机 UUID。同一次授权下的各个版本使用同一个共享编号。回执丢失后，重试使用相同的 ZIP 内容和提交编号。随机编号不会对 ZIP 内容做匿名化处理。

官网将结构化诊断数据加入归档队列，完整会话 ZIP 则在存储成功后返回回执。归档配置要求使用阿里云对象存储 OSS 的私有存储桶，且不设置自动过期。请按永久保存来判断是否上传。官网仅在管理后台提供 ZIP 下载。

<a id="model-experience"></a>
## 模型体验

没有影响，因为上报故障、提交反馈、共享或导出日志都不会调用模型，也不会写入会话事件。

#### KV Cache effect

不改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 超过 128 MiB 的 ZIP 整包拒绝上传，Host 不会截断文件。如果无法确认共享状态，请先刷新状态再决定是否重新开启。
- 浏览器和没有原生诊断接口的桌面版只能预览当前 Host 或渲染进程观测到的故障。

<a id="dev-note"></a>
### 开发备注

插件将入口注册在 `sidebar.footer.action`，将弹窗注册在 `shell.overlay`，界面文案来自 `qingclaw.feedback` 字典。更换所有用户共用的微信二维码时，替换 `src/client/assets/feedback-qrcode.webp`。相对导入会将图片输出到 `lib/assets/`，供包的 `./assets/*` 导出使用。
