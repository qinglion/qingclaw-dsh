---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-qingclaw-read-coverage

English | [中文](2026-12-14-qingclaw-read-coverage.zh.md)

## Summary

QingClaw identifies a reading gap reminder with the qingclaw-read-coverage message source and the existing notice form.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-qingclaw-read-coverage
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "b19ecc8949e22db7367db85b5aeebe309c06257b37ce55f72831e33c35fff82c"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "8963a1235beb7e55263023cb5582f5b112c0865d094bde6803a51f342b8b58a4"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "d83b97d2b6b8bb1f8665dccb864c778b3a3d2a4cef4fa3838377e6d05c4b6ae5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-03-qingclaw-todo-review"
    after: "8c2a15806f78f2223ddc78e268fa6ea8f1fe585b8de7a8a57aa2ebe475efab38"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

V4 readers preserve an extension source with a notice summary and ordinary text content. Older clients can replay this as a notice without interpreting the new source. New readers still accept histories with no coverage notices. The reminder describes a single turn and adds no required session field.

<a id="verification"></a>
## Verification

All 16 cases in packages/bundle/qingclaw/tests/read-coverage.spec.ts passed. These cover incomplete and complete reads, overlapping ranges, repeated requests and turn boundaries.

<a id="dev-note"></a>
## Dev Note

None.
