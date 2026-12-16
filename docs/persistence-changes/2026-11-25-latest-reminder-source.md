---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-25-latest-reminder-source

English | [中文](2026-11-25-latest-reminder-source.zh.md)

## Summary

Records the date, weekday, platform, and language line that the chat preset appends behind user input.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-25-latest-reminder-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "3e73149056a7cbb3f01134bf1399bfcd4757729e2a29b5d5285f5dd13ae05e7b"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "bf989f74b9e2c96b99fac1ba22c52548bb475fc6f1efcd634a55f89dbef7877d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "0da5731612392f1438b3c16e112cc1c84ec33836d3fd54884ec5ba93f9c5efba"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-qingclaw-migration-notices"
    after: "7b4df1edec10770055e33294d668b114c619ea2e0ccba37bc976039f8761e122"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The latest-reminder source adds a discriminator variant without changing existing message payloads. Released V4 readers preserve unknown producer source metadata and message content; current readers continue to accept existing sources. The line is advisory user-role context in the snapshot form that time-context already uses, not a new control event, so the Session format version remains unchanged.

<a id="verification"></a>
## Verification

The latest-reminder unit and headless Loader tests cover the recorded source and text: 14 unit tests and 1 composition test passed. The chat-preset Web snapshot replays a Session that holds one such record: 3 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
