---
description: "QingClaw automatic failure reports, manual feedback, local diagnostic export and authorization for full session ZIP uploads."
kind: "package-reference"
---

# QingClaw feedback

English | [中文](README.zh.md)

## Summary

QingClaw reports structured failures automatically by default while you are signed in. These reports exclude conversations and attachments. Full session ZIP uploads are off by default and require separate authorization for the selected session. Open **Feedback** from the paper plane in the sidebar footer to manage sharing, send a description, export a local report on Desktop or contact the founder on WeChat.

## Table of Contents

- [Use this package](#use-this-package)
  - [Automatic diagnostics](#automatic-diagnostics)
  - [Manual feedback and local export](#manual-feedback)
  - [Full session logs](#session-archives)
- [Delivery and storage](#delivery-and-storage)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

The [QingClaw bundle](../../bundle/qingclaw/cordis.patch.yml) includes this plugin. Failure reporting, manual feedback and full session sharing operate independently.

<a id="automatic-diagnostics"></a>
### Automatic diagnostics

Automatic diagnostics are on by default. While signed in, the app sends batches of up to 30 new failures to `https://qingclaw.com/auth-api/v0/dsh/feedback` under your account. Each batch has a random submission UUID, app version, platform and processor architecture. Entries include the time, category, phase and outcome. They can include a random operation ID, versions, duration, exit code and a known error code. They exclude conversation content, files, paths, credentials, raw exception text and feedback drafts.

With automatic diagnostics enabled, [frequent searches](../../llm/llm-qingclaw-account/README.md#web-retrieval) can also produce a separate account-bound summary. It contains counters and a random request ID. It omits search text and stays out of failure batches and manual feedback.

[Desktop](../../../apps/desktop/docs/diagnostics/README.md#automatic-diagnostics) retains up to ten pending batches in `diagnostic-uploads-v1.json` in its user data directory. A digest of the website origin and account ID separates account queues. Sign-out cancels delivery. Pending batches can resume with the same account after a restart. Desktop checks the seven-day age limit on launch, write and retry.

The Web Host keeps pending plugin and network failures in memory. On both Web and Desktop, the renderer forwards offline and unhandled error codes to the Host, which queues them in memory. Signing out or stopping the Host clears these queues. Delivery retries reuse the original submission ID.

To turn off automatic diagnostics, set `QINGCLAW_AUTO_DIAGNOSTICS=0` and restart Desktop or the Web Host. Desktop clears its pending upload file. This leaves local diagnostic history, manual feedback, local export and previously uploaded data intact. Full session sharing has its own control.

<a id="manual-feedback"></a>
### Manual feedback and local export

Choose a category and enter up to 2,000 characters. Leave out confidential details. **Send feedback** sends the description and category to the same feedback endpoint under your current account. Keep the random feedback ID for support. If the receipt is unconfirmed, retry without editing to reuse the ID. Closing the dialog discards the draft.

**Include diagnostic logs** is off by default. Select it to attach a local snapshot of the environment and up to 30 diagnostic events from the past seven days. Failures take priority. Remaining space can include the last five live reply attempts in this window, with separate records for complete transport and the end of the answer entering the viewport. A random operation ID links the records. These observations contain no reply text, clear on account change and only accompany feedback when selected. Missing records leave delivery unknown. Expand the preview before submitting. Clearing the checkbox discards the snapshot. If the snapshot is unavailable, you can still send the description alone.

**Export app diagnostics** on Desktop saves a local TXT report. The feedback plugin receives neither the saved file nor its path. Review the report before sharing it manually on WeChat.

<a id="session-archives"></a>
### Full session logs

Full ZIP sharing is off by default. Select the conversation, open **Feedback** and review **Full session logs**. Confirm that you have permission to share the session and its files, then select **Start automatic upload for this session**. Upload starts immediately, even if you never submit the feedback form.

**The ZIP can contain sensitive material.** The [DSH session export](../../session-query/session-log-export/README.md) includes the existing conversation history and subagent logs. It can contain session identifiers, tool inputs and results, paths, model usage, images and referenced files. The exporter lists unavailable attachments in `attachments-missing.txt`. Review what the conversation and its files contain before authorizing future uploads.

After each turn in the selected session, the Host schedules a fresh full export. Several turns can share one update. Closing the dialog or switching conversations leaves sharing active for the original session. Each Host can share one session at a time.

Open **Feedback** and select **Stop automatic upload** to end sharing. Signing out, session expiry or stopping the Host also ends authorization. A later launch requires fresh authorization. Stopping cancels pending work and leaves previously uploaded versions in storage.

<a id="delivery-and-storage"></a>
## Delivery and storage

The instance owner controls feedback through `/api/qingclaw-feedback` and session sharing through `/api/qingclaw-session-archive`. The Host calls `/api/session.export?sessionId=<id>&includeDescendants=true` internally and posts the resulting ZIP to `https://qingclaw.com/auth-api/v0/dsh/session-archives`. The Host keeps the pending ZIP in memory and handles account authentication. The feedback renderer receives status and receipt information without the ZIP or login token.

The Host generates a random UUID for each authorization and another for each ZIP submission. All versions under one authorization share the same reference. A retry after a lost receipt uses the same ZIP bytes and submission ID. The reference does not anonymize the contents.

The website queues structured diagnostics for archival and acknowledges each ZIP after storage. The archive configuration requires a private Alibaba Cloud Object Storage Service (OSS) bucket with no automatic expiry. Treat uploaded versions as permanent. The website restricts ZIP downloads to its administration interface.

<a id="model-experience"></a>
## Model Experience

None, as reporting failures, submitting feedback and sharing or exporting logs neither call a model nor append Session events.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A ZIP over 128 MiB is rejected in full. The Host never truncates the upload. If the status is unclear, refresh it before starting another share.
- Browsers and desktop versions without native diagnostics can preview only the current Host and renderer observations.

<a id="dev-note"></a>
### Dev Note

The plugin registers the button in `sidebar.footer.action` and the dialog in `shell.overlay`. The `qingclaw.feedback` dictionary supplies the labels. To update the shared WeChat QR code, replace `src/client/assets/feedback-qrcode.webp`. The relative import emits it under `lib/assets/` for the package's `./assets/*` export.
