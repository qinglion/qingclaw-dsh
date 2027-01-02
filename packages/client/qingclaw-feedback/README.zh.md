---
description: "青狮微信联系方式、自动故障上报与会话反馈传输。"
kind: "package-reference"
---

# 青狮反馈

[English](README.md) | 中文

## 概述

点击侧栏底部的纸飞机可以查看创始人的微信二维码。桌面端还可以在二维码下方导出本机诊断记录。要向青狮反馈当前会话，请在输入框使用 `/feedback`。自动故障上报不含对话和附件。

## 目录

- [使用此包](#use-this-package)
  - [自动诊断](#automatic-diagnostics)
  - [手动反馈与本机导出](#manual-feedback)
  - [会话反馈](#session-archives)
- [传输与存储](#delivery-and-storage)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

[青狮组合包](../../bundle/qingclaw/cordis.patch.yml)同时加载此插件和上游[反馈弹窗](../ui-message-feedback/README.zh.md)。

<a id="automatic-diagnostics"></a>
### 自动诊断

自动诊断默认开启。登录后，应用会将新发生的故障分批发到 `https://qingclaw.com/auth-api/v0/dsh/feedback`，关联当前账号。每批最多 30 条，包含随机生成的提交 UUID、应用版本、系统平台和处理器架构。每条故障记录包含时间、类别、阶段和结果，还可能包含随机操作编号、版本、耗时、退出码和已知错误码。记录不含对话内容、文件、路径、凭证、原始错误文本或反馈草稿。

开启自动诊断时，[高频搜索](../../llm/llm-qingclaw-account/README.zh.md#web-retrieval)还可能触发单独的账号统计报告。报告包含计数和随机请求编号，省略搜索内容，独立于故障批次和手动反馈。

[桌面端](../../../apps/desktop/docs/diagnostics/README.zh.md#automatic-diagnostics)在用户数据目录的 `diagnostic-uploads-v1.json` 中最多保存 10 批待传记录，使用官网来源地址和账号 ID 的摘要区分账号。退出登录会取消发送。重启后，原账号登录时可以续传。桌面端在启动、写入或重试时会检查记录是否超过 7 天。

Web Host 在内存中暂存待上报的插件和网络故障。网页版和桌面端的渲染进程将离线和未处理异常的错误码交给 Host，Host 也只在内存中暂存这些记录。退出账号或停止 Host 会清空这些内存队列。重试时沿用原提交编号。

要关闭自动诊断，请设置 `QINGCLAW_AUTO_DIAGNOSTICS=0` 并重启桌面端或 Web Host。桌面端会清空本机待传文件。本地诊断历史、手动反馈、本机导出和已经上传的数据不受影响。

<a id="manual-feedback"></a>
### 手动反馈与本机导出

如需微信联系创始人，点击侧栏底部的“意见反馈”后用微信扫码。打开二维码不会发送反馈或会话数据。

要反馈当前会话，在输入框的 `/` 或 `+` 菜单选择“反馈”。可以选择分类、填写详情。关闭弹窗会丢弃草稿。即使未填写详情，点击“提交”也会附上当前对话日志。

在桌面端，点击二维码下方或应用菜单中的“导出客户端诊断”，选择一条近期故障记录，保存为本机 TXT 报告。手动分享前请检查报告内容。

<a id="session-archives"></a>
### 会话反馈

发送 `/feedback <文字>` 会直接提交，单独输入 `/feedback` 会打开弹窗。根据[上游反馈策略](../../session/session-telemetry-otel/README.zh.md)，提交或撤回单条回复的评价也会发送会话日志。

提交前请检查对话。日志可能包含消息正文、工具输入和结果、文件路径及运行环境信息。请确保有权分享这些内容。

首次提交会包含当前会话截至本次反馈的记录。同一活动会话中再次提交时补发新增记录。后续普通对话不会触发持续上传。

启动时设置 `DSH_TELEMETRY_MODE=DISABLED` 可让反馈仅保留在本机。自动故障上报有独立开关。

<a id="delivery-and-storage"></a>
## 传输与存储

Host 使用上游 `FEEDBACK_ONLY` 模式，通过青狮账号鉴权，将 gzip 压缩的 OTLP JSON 发到 `https://qingclaw.com/auth-api/v0/dsh/feedback/v1/logs`。Host 内部服务 `qingclawFeedbackExporter` 在发送时读取登录凭据。退出或切换账号后，旧批次无法再获取凭据。产品统计和向 DeepSeek 上传会话日志的功能保持关闭。

官网按账号和会话归集日志。每条记录包含批次编号和事件序号范围。同一批次以相同编号和内容重试只保留一份归档。

青狮将日志保存在私有 OSS，不设自动过期。获授权的管理员可以从会话归档页面下载各批次，下载会留下审计记录。

<a id="model-experience"></a>
## 模型体验

反馈事件仅写入日志，不会启动模型轮次或增加模型输入。

#### KV Cache effect

不改变模型请求前缀。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 客户端提示仅表示本地已记录反馈。未登录、登录过期或网络故障可能导致上传失败。
- 每个 OTLP 请求解压后最多为 4,000,000 字节。单条记录超出限制时无法上传。

<a id="dev-note"></a>
### 开发备注

插件将入口注册在 `sidebar.footer.action`，将弹窗注册在 `shell.overlay`，界面文案来自 `qingclaw.feedback` 字典。更换所有用户共用的微信二维码时，替换 `src/client/assets/feedback-qrcode.webp`。相对导入会将图片输出到 `lib/assets/`，供包的 `./assets/*` 导出使用。
