---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-qingclaw-todo-review

English | [中文](2026-12-03-qingclaw-todo-review.zh.md)

## Summary

QingClaw identifies a turn-end checklist review with the message source qingclaw-todo-review and the instructions form.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-qingclaw-todo-review
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-session-auto-resume-source"
    after: "30f8212c1e3a55dcbc90b4a525c549913d834a1aaab875d986cc14f2b2c8580b"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "208770b6125c970664b5c383f91c436da2207f72ee1005849190010db919fba5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-session-auto-resume-source"
    after: "fd54b83a0e1667de9fd91b210c5a75163a9afd99f708cb339e474029423aa5a1"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "e19fc09511272d1a8ae03cf080549a2d8c5f689639cd77faff92b895bdc6dee8"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing V4 sources keep their meaning. The V4 message reader preserves extension source kinds and the existing instructions form. Only the QingClaw runtime starts a review. Reading a saved message preserves the original instruction and checklist.

<a id="verification"></a>
## Verification

The baseline V4 snapshotSessionEvent preserved the source and text of a review message. Keyless headless replay passed for the QingClaw review and the existing todo-write session.

<a id="dev-note"></a>
## Dev Note

None.
