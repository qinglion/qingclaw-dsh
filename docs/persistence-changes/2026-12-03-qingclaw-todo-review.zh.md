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
    previous: "2026-11-19-cua-input-notices"
    after: "b77c3df4b9cd0e5da919ec25ab6b91983a92af32468efa4bc1cf6b7ea107579d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "d7c9dfaa84c73ea2ba32b716d945d7bbe0e236c14b9091dec84094c5d1d0ca4d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "96becebc4e97ec57a8f22c4cf9ba0cc1db77410d8dc8bf03fe711566d28b5605"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "a2a7724bffeea273ab810b7b423c2dcfbc17c8bea08176c37c4a941de2c531c8"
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
