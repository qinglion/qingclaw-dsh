---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-qingclaw-followup

English | [中文](2026-12-15-qingclaw-followup.zh.md)

## Summary

QingClaw marks a reminder after mid-turn user input with the qingclaw-followup source and the existing instructions form.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-qingclaw-followup
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "96cfcf48fc0cf49c5fa28ef60c5b6070e661e6174a35eb5bb8c4812e62f644fe"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "873b9c414d9365a467c0bb78d4191b8ce74c1c79b391f33cb3fb6cb0999bd639"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "ac62a85f002c073ce58c364cbb78862d19d99b2751b887d26f079a71aa850c9c"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-14-qingclaw-read-coverage"
    after: "a57fb7f1dc109dc2fa84f15be7c674d3164b6c36d3255a2f4a55ba2b8ba5eda8"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The reminder uses a user/message event with ordinary text content. V4 clients can replay the instructions form without interpreting the new source. Older sessions need no new fields. A reminder joins an existing step and does not start another model request.

<a id="verification"></a>
## Verification

All eight tests in packages/bundle/qingclaw/tests/todo-review.spec.ts passed. They cover multiple messages admitted in one step, queued input in the next turn and checklist reviews with and without user input.

<a id="dev-note"></a>
## Dev Note

None.
