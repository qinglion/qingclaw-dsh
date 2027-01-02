---
description: "QingClaw WeChat contact, automatic error reports and session feedback delivery."
kind: "package-reference"
---

# QingClaw feedback

English | [中文](README.zh.md)

## Summary

The paper plane in the sidebar opens the founder’s WeChat QR code. Desktop also offers local diagnostics export below the code. Use `/feedback` in the composer to send feedback about the current session to QingClaw. Automatic error reports contain no conversations or attachments.

## Table of Contents

- [Use this package](#use-this-package)
  - [Automatic diagnostics](#automatic-diagnostics)
  - [Manual feedback and local export](#manual-feedback)
  - [Session feedback](#session-archives)
- [Delivery and storage](#delivery-and-storage)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

The [QingClaw bundle](../../bundle/qingclaw/cordis.patch.yml) includes this plugin alongside the upstream [feedback dialog](../ui-message-feedback/README.md).

<a id="automatic-diagnostics"></a>
### Automatic diagnostics

Automatic diagnostics are on by default. While signed in, the app sends batches of up to 30 new failures to `https://qingclaw.com/auth-api/v0/dsh/feedback` under your account. Each batch has a random submission UUID, app version, platform and processor architecture. Entries include the time, category, phase and outcome. They can include a random operation ID, versions, duration, exit code and a known error code. They exclude conversation content, files, paths, credentials, raw exception text and feedback drafts.

With automatic diagnostics enabled, [frequent searches](../../llm/llm-qingclaw-account/README.md#web-retrieval) can also produce a separate account-bound summary. It contains counters and a random request ID. It omits search text and stays out of failure batches and manual feedback.

[Desktop](../../../apps/desktop/docs/diagnostics/README.md#automatic-diagnostics) retains up to ten pending batches in `diagnostic-uploads-v1.json` in its user data directory. A digest of the website origin and account ID separates account queues. Sign-out cancels delivery. Pending batches can resume with the same account after a restart. Desktop checks the seven-day age limit on launch, write and retry.

The Web Host keeps pending plugin and network failures in memory. On both Web and Desktop, the renderer forwards offline and unhandled error codes to the Host, which queues them in memory. Signing out or stopping the Host clears these queues. Delivery retries reuse the original submission ID.

To turn off automatic diagnostics, set `QINGCLAW_AUTO_DIAGNOSTICS=0` and restart Desktop or the Web Host. Desktop clears its pending upload file. This leaves local diagnostic history, manual feedback, local export and previously uploaded data intact.

<a id="manual-feedback"></a>
### Manual feedback and local export

To contact the founder, open **Feedback** in the sidebar and scan the code with WeChat. Opening the code sends no feedback or session data.

For session feedback, open the composer’s `/` or `+` menu and choose **Feedback**. Select a category or add details if you wish. Closing the dialog discards the draft. Submitting includes the current conversation log, even if the description is empty.

On Desktop, choose **Export app diagnostics** below the QR code or in the application menu. Select a recent failure and save its report as a local TXT file. Review the report before sharing it manually.

<a id="session-archives"></a>
### Session feedback

Sending `/feedback <text>` submits immediately. A bare `/feedback` opens the dialog. Submitting a rating on a reply or retracting it also releases session logs under the [upstream feedback policy](../../session/session-telemetry-otel/README.md).

Review the conversation before submitting. Logs may contain messages, tool inputs and results, file paths and environment information. Share only material you have permission to send.

The first submission includes the current session through the feedback event. Later submissions in the same live session send newly recorded events. Ordinary turns do not trigger further uploads.

Use `DSH_TELEMETRY_MODE=DISABLED` at startup to keep feedback local. Automatic error reports have a separate switch.

<a id="delivery-and-storage"></a>
## Delivery and storage

The Host uses the upstream `FEEDBACK_ONLY` exporter to send gzip-compressed OTLP JSON to `https://qingclaw.com/auth-api/v0/dsh/feedback/v1/logs`. The internal Host service `qingclawFeedbackExporter` reads the QingClaw credential at send time. Signing out or switching accounts invalidates the previous exporter's credential callback. Product analytics and DeepSeek session uploads stay disabled.

The collector groups records by account and session. Each record has a batch ID and a sequence range. Repeating a batch with the same ID and contents leaves one archive.

QingClaw stores logs in private OSS without automatic expiry. Authorized administrators can download individual batches through the audited archive page.

<a id="model-experience"></a>
## Model Experience

None, as feedback events start no model turn and add no model input.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The acknowledgement confirms local recording. It does not confirm delivery. A missing login, an expired credential or a network failure can prevent upload.
- Each uncompressed OTLP request is limited to 4,000,000 bytes. A single record exceeding the limit cannot be sent.

<a id="dev-note"></a>
### Dev Note

The plugin registers the button in `sidebar.footer.action` and the dialog in `shell.overlay`. The `qingclaw.feedback` dictionary supplies the labels. To update the shared WeChat QR code, replace `src/client/assets/feedback-qrcode.webp`. The relative import emits it under `lib/assets/` for the package's `./assets/*` export.
