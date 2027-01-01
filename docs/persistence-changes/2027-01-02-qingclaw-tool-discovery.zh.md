---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2027-01-02-qingclaw-tool-discovery

[English](2027-01-02-qingclaw-tool-discovery.md) | 中文

## 概述

新增 qingclaw-tool-discovery 消息来源，用于在工具调用或查找失败后，提醒模型重新核对可用工具。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2027-01-02-qingclaw-tool-discovery
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-28-qingclaw-image-and-response-metadata"
    after: "b65b5594b71420f6f9e6363b30714f3059ce2bac02e4e0267a9a62d041cfcce1"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-28-qingclaw-image-and-response-metadata"
    after: "3a50da6d8d26b058822ffc915208fc400df3e0d84eb1f132decc192c2d271877"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-28-qingclaw-image-and-response-metadata"
    after: "062ee6e93339f1249e5218da4f4fa7a01271060612e5ce1c778b859961437c0a"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-28-qingclaw-image-and-response-metadata"
    after: "dd32df5ed4baa85fac0599dab54e19a83e6699065cae286a32df5ea195332bf1"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

消息沿用 V4 的 user 角色、instructions 形式和文本块。旧版 V4 读取器会保留陌生的来源类型，并将文本交给模型。新版读取器按原义读取已有消息。该来源不授予权限，回放时不会触发操作。只有实时工具结果可以触发新的提醒。

<a id="verification"></a>
## 验证

工具发现的 24 个用例和 6 个青狮会话回放全部通过。Agent、会话恢复和轨迹展示测试通过 67 个用例。V3 到 V4 的消息来源、归属和开发者消息测试通过 97 个用例。

<a id="dev-note"></a>
## 开发备注

无。
