---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-qingclaw-followup

[English](2026-12-15-qingclaw-followup.md) | 中文

## 概述

青狮使用 qingclaw-followup 来源和现有的 instructions 形式标记用户在任务中途插话后追加的提醒。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-qingclaw-followup
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "96cfcf48fc0cf49c5fa28ef60c5b6070e661e6174a35eb5bb8c4812e62f644fe"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "873b9c414d9365a467c0bb78d4191b8ce74c1c79b391f33cb3fb6cb0999bd639"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "ac62a85f002c073ce58c364cbb78862d19d99b2751b887d26f079a71aa850c9c"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "a57fb7f1dc109dc2fa84f15be7c674d3164b6c36d3255a2f4a55ba2b8ba5eda8"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

提醒沿用 user/message 事件与普通文本。V4 客户端可以按 instructions 形式回放，无需识别新的来源。旧会话无需补充字段。提醒随当前步骤发送，不单独发起模型请求。

<a id="verification"></a>
## 验证

packages/bundle/qingclaw/tests/todo-review.spec.ts 中八项测试全部通过，覆盖同一步接收多条插话、排队消息留到下一轮，以及清单复核时有无用户插话的两种情况。

<a id="dev-note"></a>
## 开发备注

无。
