---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-qingclaw-word-preview

English | [中文](2026-12-18-qingclaw-word-preview.zh.md)

## Summary

QingClaw identifies Word preview and review progress notices with the `qingclaw-word-preview` message source. The Session format remains V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-qingclaw-word-preview
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "dcbbe5f445350a96db165ca188cce79b7b70ba2ce7bbda2498890d670d91e927"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "553548a59fbe70c4ab8a4792161f23363b1d957375c8dedd265b83408a036165"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "03a46e02cc415b9e39677b244046152cd5a40396e421e1fe942b755633e19897"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "4b407ecf286427fff734ad4bebdd51b002296d6185cc0806c23e761f1944fc41"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The producer uses the existing `notice` form with a one-line summary and ordinary text. Older V4 readers preserve an unfamiliar source kind, its metadata and the message content without loading the producer. New readers still accept logs that contain no Word notices. The shared message types also affect developer messages and title requests. Their validation rules and the requirement that title requests cite human input stay unchanged.

<a id="verification"></a>
## Verification

The schema review found one added source kind across four event types. All 88 tests in `word-documents.spec.ts`, `native-source-admission.spec.ts` and `native-developer-admission.spec.ts` passed. In 16 additional checks without the QingClaw producer, V4 readers opened plain and Zstandard-compressed JSONL files in read and write modes. Both existing reading reminders and Word notices retained their event data and file bytes in `user/message` and `agent/inbox/spliced`.

<a id="dev-note"></a>
## Dev Note

None.
