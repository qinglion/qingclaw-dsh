# Agent Note: Separate QingClaw failure reporting from full session sharing

Status: implemented

English | [中文](2026-12-21-qingclaw-session-archives.zh.md)

## Problem

A support report can identify a failed update or plugin operation from its phase, version and error code. Reproducing a tool failure can also require the conversation, subagent activity and attachments. A session export carries that context even if the user describes only a single error. The distinction matters because the website stores successive archives without an automatic expiry date.

## Decision

[QingClaw feedback](../../../../packages/client/qingclaw-feedback/README.md) reports allowlisted failures by default for signed-in accounts. Manual feedback can attach a reviewable snapshot of the same kinds of facts. Neither flow starts session sharing. The desktop queue persists projected failures for retry under the original account, so an application crash can still be reported after restart.

Full ZIP sharing is off by default. The owner confirms permission to share the selected conversation and its files, then starts uploads for that session. The Host uses the [DSH session exporter](../../../../packages/session-query/session-log-export/README.md) immediately and schedules a new export on the authorized session's `turn/end`. Keeping one authorization per Host prevents a change of selected conversation from silently extending its scope. Closing the dialog leaves this authorization active. Stopping, signing out or disposing the Host ends it.

The Host sends each ZIP directly to QingClaw and keeps pending bytes in memory. One random reference groups versions under a single authorization. A second random ID identifies each submission so that receipt loss can be retried with the same bytes. These IDs do not hide identifiers inside the session log.

## Alternatives considered

**Manual reports alone.** Failure patterns would depend on users noticing a problem, collecting a report and sending it. The structured report can capture repeated failures without sending the conversation.

**One upload setting for both payloads.** Enabling routine diagnostics would also authorize sharing past and future messages and files. A separate action makes that decision visible for each conversation.

**Persisting ZIPs with the diagnostic queue.** This permits retries across restarts but leaves an extra copy of confidential content on disk and extends the upload beyond the Host lifetime.

## Consequences

A stopped or crashed Host can lose an unsent ZIP. A complete version repeats earlier content and can exceed the 128 MiB limit. The Host rejects an oversized export instead of silently omitting files. Stopping future uploads leaves versions already accepted by the website available to its administrators.
