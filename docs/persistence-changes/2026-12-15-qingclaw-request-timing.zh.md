---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-qingclaw-request-timing

[English](2026-12-15-qingclaw-request-timing.md) | 中文

## 概述

在助手流终止分片中增加可选的 requestTiming，记录每次模型请求的阶段耗时。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-qingclaw-request-timing
baseline: false
changes:
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "2375c32a5ef295967bab32a27a65178a4511525a702b13af86ac9fb521437c20"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "0e4698aeffab101e2e4c14cdf4b4e47b735fea1ff575720101455ea37f01a660"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧日志没有该字段，新版仍可读取。旧版识别原有的终止分片，读取结束原因和回放状态，忽略新增的诊断信息。事件类型、模型消息和回放行为保持不变。

<a id="verification"></a>
## 验证

提供方和会话日志导出测试共 80 项通过，覆盖成功与失败计时、缺失阶段、消息组装和导出的 JSONL 流。

<a id="dev-note"></a>
## 开发备注

无。
