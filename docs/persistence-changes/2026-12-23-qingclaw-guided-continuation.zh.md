---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-qingclaw-guided-continuation

[English](2026-12-23-qingclaw-guided-continuation.md) | 中文

## 概述

新增 qingclaw-lean-continuation 和 qingclaw-brief-delivery 两种来源，分别表示用户确认续做和额度受限时要求简短回答。两者都使用已有的 instructions 形式保存文本。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-qingclaw-guided-continuation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "5c299a803c02e8afdb22c754c06c2f4703404c9834361e2716da3bb7220d1582"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "67bd28bf369cdf5b514cb7469030c216f9b7d235930b0fa571493a8ca8727800"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "0ca47585671d5ec9e80156a82627955d43a038bc794ba6a9e7e2807c8bdd75c9"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "334fbbfe3cc9ceb9c800760e0c5416d4ca98a29d751a2796232ba9c516ba47b2"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

原有 V4 记录的来源和内容保持不变。旧版 V4 读取器会保留不认识的来源类型，仍可读取指令文本，但不提供新的续做界面。两种来源都不改变事件信封，也不授予工具权限。重开会话不会授权续做，青狮集成包会移除缺少本次有效提交的待处理续做指令。

<a id="verification"></a>
## 验证

原生来源与开发者消息读取、青狮模型提供商、账号额度和暂停卡片共 201 个测试通过。6 个浏览器回放覆盖重新加载、用户确认续做和额度查询。

<a id="dev-note"></a>
## 开发备注

无。
