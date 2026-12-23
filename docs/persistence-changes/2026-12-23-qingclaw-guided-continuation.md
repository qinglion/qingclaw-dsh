---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-qingclaw-guided-continuation

English | [中文](2026-12-23-qingclaw-guided-continuation.zh.md)

## Summary

Adds the qingclaw-lean-continuation source for a user-approved continuation and qingclaw-brief-delivery for a short answer on a reduced budget. Both carry text in the existing instructions form.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-qingclaw-guided-continuation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "5c299a803c02e8afdb22c754c06c2f4703404c9834361e2716da3bb7220d1582"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "67bd28bf369cdf5b514cb7469030c216f9b7d235930b0fa571493a8ca8727800"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "0ca47585671d5ec9e80156a82627955d43a038bc794ba6a9e7e2807c8bdd75c9"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-qingclaw-output-continuation"
    after: "334fbbfe3cc9ceb9c800760e0c5416d4ca98a29d751a2796232ba9c516ba47b2"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing V4 records keep their original attribution and content. Older V4 readers preserve unfamiliar source kinds and derive the instruction text without the new recovery UI. Neither source changes the event envelope or grants tool permissions. Reopening a conversation does not authorize a continuation. The bundle removes pending continuation instructions that lack a live submission.

<a id="verification"></a>
## Verification

The native source and developer admission suites, QingClaw provider tests, account quota store and pause card tests passed 201 cases. The six browser replays covered reloading, explicit continuation and credit checks.

<a id="dev-note"></a>
## Dev Note

None.
