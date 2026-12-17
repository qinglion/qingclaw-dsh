---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-qingclaw-word-preview

[English](2026-12-18-qingclaw-word-preview.md) | 中文

## 概述

青狮用 `qingclaw-word-preview` 标记 Word 预览和核对进度通知的消息来源。会话格式保持 V4。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-qingclaw-word-preview
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "dcbbe5f445350a96db165ca188cce79b7b70ba2ce7bbda2498890d670d91e927"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "553548a59fbe70c4ab8a4792161f23363b1d957375c8dedd265b83408a036165"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "03a46e02cc415b9e39677b244046152cd5a40396e421e1fe942b755633e19897"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "4b407ecf286427fff734ad4bebdd51b002296d6185cc0806c23e761f1944fc41"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

通知沿用 `notice` 形式，包含单行摘要和普通文本。旧版 V4 读取器无需加载生成通知的插件，就能保留未知来源的标识、元数据和消息内容。新版读取器仍能读取没有 Word 通知的历史记录。开发者消息和标题请求也引用了这一组消息类型。两者的校验规则保持不变，标题请求仍须引用用户亲自输入的消息。

<a id="verification"></a>
## 验证

类型比对确认 4 类事件共用的消息来源只新增 1 种。`word-documents.spec.ts`、`native-source-admission.spec.ts` 和 `native-developer-admission.spec.ts` 中的 88 个测试全部通过。另有 16 项检查在未加载青狮插件时通过。V4 读取器分别以只读和可写模式打开未压缩和经 Zstandard 压缩的 JSONL 文件。对于 `user/message` 和 `agent/inbox/spliced` 中的既有阅读提醒和 Word 通知，事件数据和文件字节均保持不变。

<a id="dev-note"></a>
## 开发备注

无。
