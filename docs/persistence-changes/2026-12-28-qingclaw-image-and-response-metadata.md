---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-qingclaw-image-and-response-metadata

English | [中文](2026-12-28-qingclaw-image-and-response-metadata.zh.md)

## Summary

Image references can record logical dimensions in `coordinateSpace`. Responses can carry `requestId` and `traceId`, failures can carry `traceId`, and a finish reason can report a lowered `maxTokens` limit. These additions preserve the Session format.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-qingclaw-image-and-response-metadata
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-23-qingclaw-guided-continuation"
    after: "35d96bbf5348e0af731611e256782dcf53551cd3d82323c9105ac563c5b2e389"
    decision: same-version
  - root: "event:assistant/attempt"
    previous: "2026-12-15-qingclaw-request-timing"
    after: "0e61202bd1e56adf33c4fb2f1a57c1a5b8f09a323e195bc03e735ad386e1aef3"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-12-15-qingclaw-request-timing"
    after: "fa24af522c783e58d06172be182de8530c352ebb9c42cebad82b6862cee65e10"
    decision: same-version
  - root: "event:compaction/summary"
    previous: "2026-12-13-compaction-summary-request-omissions"
    after: "f151c803f717d852766ce71c23ad0b9ecf42c752ac529d240f31d36998055674"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-23-qingclaw-guided-continuation"
    after: "3f440073bf060efea78edd1ddc8e21369a1be7d5b3eb48aaaf4ff3ac93c2aeb5"
    decision: same-version
  - root: "event:llm/retry"
    previous: "2026-09-14-image-offload"
    after: "1855eaeee43a00e9b1a410e91a535e7ec29109ff18326a790afb60054effdfb1"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-23-qingclaw-guided-continuation"
    after: "f7b97cf6264d6b86ef4124fe87418240f28b32cf6db10679373ba90c3405e6a6"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-10-21-system-section-admissions"
    after: "59f8cd636e82054bd420ffc7c763a3e2211c57eed9cc2c5b45131fc4a15462fc"
    decision: same-version
  - root: "event:team/message/queued"
    previous: "2026-09-16-session-format-v4"
    after: "9119de827b0684d4d6bbc0ca7fcd1f5410fde211b9ddb28bb245694d21729e14"
    decision: same-version
  - root: "event:tool/ptc-dispatch"
    previous: "2026-10-05-ptc-operation-metadata"
    after: "ea9f50a8b7fc4f004c0c0146e62cd3a22a4200664712a41d6f9617af3afc1ec2"
    decision: same-version
  - root: "event:tool/result"
    previous: "2026-09-16-session-format-v4"
    after: "17192b50dbce4e099357665050a752401e2e8a24524215e39349bab8ac9b5d05"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-09-16-session-format-v4"
    after: "ef3b6ebfc589a99b177cb7f396e4c71ebcb7387afb773699f65301713507e191"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-23-qingclaw-guided-continuation"
    after: "d1c4d48872eea799765aae6a72a75fcd20c107c7d61c5e8bc663601548030066"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

All four fields are optional. Without logical dimensions, readers display the existing image and omit the coordinate conversion. A missing identifier or lowered limit means the log supplies no such value. Older readers can ignore these fields without changing the message, retry decision or replay state. The previous QingClaw message sources and request timing remain valid. Readers of earlier logs need neither new identifiers nor new image data to recover a conversation.

<a id="verification"></a>
## Verification

The persistence check classified all 23 differences across 13 roots as optional property additions. The LLM content, assistant stream and adapter failure tests passed, including conversion of preview coordinates and preservation of response identifiers in durable stream records.

<a id="dev-note"></a>
## Dev Note

None.
