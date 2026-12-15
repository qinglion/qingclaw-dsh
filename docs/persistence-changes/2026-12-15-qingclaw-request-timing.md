---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-qingclaw-request-timing

English | [中文](2026-12-15-qingclaw-request-timing.zh.md)

## Summary

Adds optional requestTiming diagnostics to the terminal assistant stream chunk for each provider attempt.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing logs omit the field and remain readable. Earlier readers already recognize the finish chunk and consume its reason and replay state. They can ignore the additional diagnostic facts. No event kind, model message or replay behavior changes.

<a id="verification"></a>
## Verification

The provider and session log export suites passed 80 tests. They covered timing on success and failure, omitted milestones, message assembly and the exported JSONL stream.

<a id="dev-note"></a>
## Dev Note

None.
