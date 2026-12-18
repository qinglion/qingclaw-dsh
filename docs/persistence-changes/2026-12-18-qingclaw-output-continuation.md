---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-qingclaw-output-continuation

English | [中文](2026-12-18-qingclaw-output-continuation.zh.md)

## Summary

Adds the qingclaw-output-continuation instruction source for one text-only follow-up after a primary QingClaw answer reaches its output limit.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-qingclaw-output-continuation
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "b921f1d578eae8e816f8da2dd110dd2b647aa810632c63d4cac7ec8a13a39147"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "b0d81b1bd3ab413b81ee55ce1db5a89318841558b5f998e123e99e7bc4eadd69"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "efe3ca920766ae5aa3fe87faaa2db3c90dde3f266fd09cf79d0dbd9f2f03c0c8"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-18-qingclaw-word-preview"
    after: "115f40e85003fde7c21e22aac5b5409c271a4d22eec58d71ec08f24a14dfe186"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The V4 instructions form still carries ordinary text. Older readers accept an unfamiliar source kind with this form. Existing sessions keep their original sources and do not schedule new requests on load. Only the current session's pending message ID and selected model can admit an automatic continuation. The Word renderer still delivers its own qingclaw-followup instructions.

<a id="verification"></a>
## Verification

The todo-review and word-layout-review suites passed 50 tests, including cancellation, model changes, restored input and blocked tools. Native source and developer admission passed 68 tests.

<a id="dev-note"></a>
## Dev Note

None.
