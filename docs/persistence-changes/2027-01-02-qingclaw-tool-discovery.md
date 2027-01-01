---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2027-01-02-qingclaw-tool-discovery

English | [中文](2027-01-02-qingclaw-tool-discovery.zh.md)

## Summary

Adds qingclaw-tool-discovery as the source of a text instruction that asks the model to recheck available tools after a failed call or lookup.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The message uses the existing V4 user role, instructions form and text block. Older V4 readers retain unfamiliar source kinds and present the text to the model. New readers accept prior messages unchanged. The source grants no permission and triggers no action on replay. Only live tool results can schedule a reminder.

<a id="verification"></a>
## Verification

All 24 discovery tests and six QingClaw session replays passed. Agent, resume and trajectory tests passed 67 cases. V3 to V4 source, attribution and developer message tests passed 97 cases.

<a id="dev-note"></a>
## Dev Note

None.
