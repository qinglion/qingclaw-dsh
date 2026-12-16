---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-25-latest-reminder-source

[English](2026-11-25-latest-reminder-source.md) | 中文

## 概述

记录聊天模式在用户输入之后追加的日期、星期、平台和语言一行。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-25-latest-reminder-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "3e73149056a7cbb3f01134bf1399bfcd4757729e2a29b5d5285f5dd13ae05e7b"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "bf989f74b9e2c96b99fac1ba22c52548bb475fc6f1efcd634a55f89dbef7877d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "0da5731612392f1438b3c16e112cc1c84ec33836d3fd54884ec5ba93f9c5efba"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "7b4df1edec10770055e33294d668b114c619ea2e0ccba37bc976039f8761e122"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

latest-reminder 来源新增一个判别变体，不改变已有消息载荷。已发布的 V4 读取方保留未知生产方的来源元数据和消息内容；当前读取方继续接受已有来源。这一行是建议性的 user 角色上下文，使用 time-context 已在使用的快照形式，不是新的控制事件，因此 Session 格式版本保持不变。

<a id="verification"></a>
## 验证

latest-reminder 的单元测试和 headless Loader 测试覆盖所记录的来源与文本：14 个单元测试和 1 个组合测试通过。chat-preset Web 快照重放了一个含有该记录的 Session：3 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
