---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-qingclaw-output-continuation

[English](2026-12-18-qingclaw-output-continuation.md) | 中文

## 概述

新增 qingclaw-output-continuation 指令来源。青狮主对话的回复触及输出上限后，最多自动续写一次文字。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-qingclaw-output-continuation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "b921f1d578eae8e816f8da2dd110dd2b647aa810632c63d4cac7ec8a13a39147"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "b0d81b1bd3ab413b81ee55ce1db5a89318841558b5f998e123e99e7bc4eadd69"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "efe3ca920766ae5aa3fe87faaa2db3c90dde3f266fd09cf79d0dbd9f2f03c0c8"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "115f40e85003fde7c21e22aac5b5409c271a4d22eec58d71ec08f24a14dfe186"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

沿用 V4 的 instructions 和普通文本，旧版读取器能保留这种格式的未知来源。加载旧会话时保留原来的消息来源，不触发新请求。只有当前会话正在等待的消息编号和选中的模型均匹配时，才允许自动续写。Word 渲染仍单独传递 qingclaw-followup 指令。

<a id="verification"></a>
## 验证

todo-review 和 word-layout-review 共通过 50 项测试，覆盖取消、切换模型、恢复输入和拦截工具。原生消息来源及开发者消息校验通过 68 项测试。

<a id="dev-note"></a>
## 开发备注

无。
