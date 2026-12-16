---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-qingclaw-migration-notices

English | [中文](2026-12-16-qingclaw-migration-notices.zh.md)

## Summary

QingClaw adds the qingclaw-migration source for import guidance and the qingclaw-script-outcome source for reminders to verify script results.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Both use existing text content. The guidance uses the instructions form. The reminder uses the notice form and a one-line summary. Earlier v4 readers preserve these messages without dispatching on their source kinds. Neither message grants approval. Current readers accept older logs without either source. The writer version stays at 4.

<a id="verification"></a>
## Verification

Tested the updated client against the JSONL backend used in `dsh-v0.2.3-alpha.4.1` in both directions. Each read the other's synthetic v4 session, preserved the messages and appended a turn that the original writer could read. The QingClaw migration and script outcome tests also passed.

<a id="dev-note"></a>
## Dev Note

None.
