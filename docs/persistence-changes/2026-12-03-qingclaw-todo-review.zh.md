---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-03-qingclaw-todo-review

[English](2026-12-03-qingclaw-todo-review.md) | 中文

## 概述

青狮使用 qingclaw-todo-review 来源和 instructions 形式标记本轮收尾时的清单核对消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-qingclaw-todo-review
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-session-auto-resume-source"
    after: "30f8212c1e3a55dcbc90b4a525c549913d834a1aaab875d986cc14f2b2c8580b"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "208770b6125c970664b5c383f91c436da2207f72ee1005849190010db919fba5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-session-auto-resume-source"
    after: "fd54b83a0e1667de9fd91b210c5a75163a9afd99f708cb339e474029423aa5a1"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "e19fc09511272d1a8ae03cf080549a2d8c5f689639cd77faff92b895bdc6dee8"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 V4 消息来源的含义保持一致。V4 读取器保留扩展来源标记和已有的 instructions 形式。青狮运行时负责发起核对，已保存的消息保留原始指令和清单。

<a id="verification"></a>
## 验证

基线 V4 的 snapshotSessionEvent 保留了核对消息的来源和正文。青狮收尾核对和既有 todo-write 会话均通过无密钥回放。

<a id="dev-note"></a>
## 开发备注

无。
