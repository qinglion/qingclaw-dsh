---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-qingclaw-migration-notices

[English](2026-12-16-qingclaw-migration-notices.md) | 中文

## 概述

青狮使用 qingclaw-migration 标记导入指引，使用 qingclaw-script-outcome 标记脚本结果核验提醒。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-qingclaw-migration-notices
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-15-qingclaw-followup"
    after: "d3f81b321d45e6b6b6b5cb35cdaa799497224edfaaf8753270f42221b1a22c2e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-15-qingclaw-followup"
    after: "5830d3df1767dee2275ef2829667c917172fa94c0782223ac77a3de6950f78f3"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-15-qingclaw-followup"
    after: "1b7bf47aa474dbdd65dba490a54a3bc4246d9a89e7e85d7538fa3a0626bf98eb"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-15-qingclaw-followup"
    after: "3f5a13b879a817655941ae39f75f7f4bdcd5283c4135c9ba32cf7462b9ee87a3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两类消息都沿用文本内容。导入指引使用 instructions 形式，核验提醒使用带单行摘要的 notice 形式。旧版 v4 读取器无需按这两个来源分派即可保留消息。两类消息均不授予执行权限。新版读取器兼容没有这两类来源的旧记录。写入版本保持为 4。

<a id="verification"></a>
## 验证

使用 `dsh-v0.2.3-alpha.4.1` 版本的 JSONL 后端与本次客户端双向验证。双方都能读取对方写入的模拟 v4 会话，保留原消息并追加一轮，再由原写入方回读。青狮迁移和脚本结果核验测试也已通过。

<a id="dev-note"></a>
## 开发备注

无。
