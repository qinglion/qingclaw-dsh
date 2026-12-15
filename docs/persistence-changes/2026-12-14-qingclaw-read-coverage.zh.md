---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-qingclaw-read-coverage

[English](2026-12-14-qingclaw-read-coverage.md) | 中文

## 概述

青狮使用已有的 notice 形式和 qingclaw-read-coverage 消息来源记录通读时的行号缺口提示。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-qingclaw-read-coverage
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "b19ecc8949e22db7367db85b5aeebe309c06257b37ce55f72831e33c35fff82c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "8963a1235beb7e55263023cb5582f5b112c0865d094bde6803a51f342b8b58a4"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "d83b97d2b6b8bb1f8665dccb864c778b3a3d2a4cef4fa3838377e6d05c4b6ae5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "8c2a15806f78f2223ddc78e268fa6ea8f1fe585b8de7a8a57aa2ebe475efab38"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

V4 读取器保留带有摘要和普通文本的扩展消息来源。旧客户端可按已有提示形式回放，无需识别新的来源。新客户端仍能读取不含提示的旧会话。提示仅描述本轮读取情况，不增加会话必填字段。

<a id="verification"></a>
## 验证

packages/bundle/qingclaw/tests/read-coverage.spec.ts 的 16 个用例全部通过，覆盖读取不完整、完整读取、重叠范围、重复请求和轮次切换。

<a id="dev-note"></a>
## 开发备注

无。
