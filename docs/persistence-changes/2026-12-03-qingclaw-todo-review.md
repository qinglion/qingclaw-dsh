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
    previous: "2026-11-19-cua-input-notices"
    after: "b77c3df4b9cd0e5da919ec25ab6b91983a92af32468efa4bc1cf6b7ea107579d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "d7c9dfaa84c73ea2ba32b716d945d7bbe0e236c14b9091dec84094c5d1d0ca4d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "96becebc4e97ec57a8f22c4cf9ba0cc1db77410d8dc8bf03fe711566d28b5605"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "a2a7724bffeea273ab810b7b423c2dcfbc17c8bea08176c37c4a941de2c531c8"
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
