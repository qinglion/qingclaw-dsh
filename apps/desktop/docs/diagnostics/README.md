---
description: "Use this reference when recovering Desktop failures or collecting reports; it explains report contents, operation history, and shutdown limits."
---

# Desktop recovery and diagnostics

English | [中文](README.zh.md)

## Summary

QingClaw automatically sends structured failure details for signed-in accounts. You can also share one sanitized TXT report with support. This reference covers both options, recovery, raw crash logs, recent plugin operations and shutdown limits.

## Table of Contents

- [Automatic failure reporting](#automatic-diagnostics)
- [Export a sanitized report](#export-diagnostics)
- [Recover from a failure](#recovery)
- [Raw crash log](#report-contents)
- [Recent operation records](#operation-records)
- [Collection and shutdown](#collection-and-shutdown)

<a id="automatic-diagnostics"></a>

## Automatic failure reporting

Desktop sends new failures to `https://qingclaw.com/auth-api/v0/dsh/feedback` in the background once the signed-in account is identified. QingClaw archives diagnostics in OSS without an automatic expiration date. Each batch includes the app version, OS platform, processor architecture and up to 30 failures. Each failure includes a random operation ID, time, category, phase, outcome, version and error code. Target version, duration and exit code appear when available. Conversations, attachments, paths, raw errors and credentials stay out of the report.

Desktop keeps up to ten pending batches in `diagnostic-uploads-v1.json` under the application user data directory. It checks for expired batches on launch, write and retry, discarding a batch once any entry exceeds seven days. Sign-out cancels pending requests. A batch can resume only with its original account. A local account ID digest also associates startup, crash and restart verification failures with the previous sign-in when the Host is unavailable. Failures without a known owner remain local.

Desktop attempts one batch per minute at most. Network failures, unconfirmed receipts, HTTP 429 and server errors delay retries by one minute, doubling up to 15 minutes. Retries preserve the submission ID and contents across restarts. HTTP 400, 409, 413, 415 and 422 discard the rejected batch. HTTP 401 and 403 pause delivery until the account credential changes. To recognize a rejected credential after restart, the queue keeps up to ten SHA-256 digests derived from the account and credential. It stores no login tokens.

Launch Desktop with `QINGCLAW_AUTO_DIAGNOSTICS=0` to disable automatic reporting and clear the pending queue. This leaves previously uploaded reports, local history, manual feedback and TXT export unchanged. Enabling reporting again does not upload local history.

<a id="export-diagnostics"></a>

## Export a sanitized report

Choose **Export app diagnostics** in Desktop feedback or the application menu. Check the time, category and version of the most recent failure. Use **Switch report** to review earlier failures. In an update failure or crash recovery dialog, **Export this report** opens only the current record.

Choose **Save report…** and select a new file name in the system dialog. The file manager reveals the saved UTF-8 TXT file. Review it and send it to support yourself. Desktop never uploads the report or overwrites an existing file. If saving fails, you can copy the report. If no record matches, you can copy the app version, platform and processor architecture.

A random identifier groups one operation’s versions, stages, outcomes, durations and known error codes on a UTC timeline. Windows signature checks include observed process launch, exit code, signal, timeout flag and verification result. A terminated process alone does not establish a timeout. If an update record shows a pending restart, the next launch compares the target and running versions.

Desktop records updates, startup, crashes, plugin changes, OCR and network failures in `client-diagnostics/history-v1.jsonl` under the application logs directory. It validates allowed fields and values on both read and write, excluding conversations, attachments, paths, credentials, command output and raw errors. History covers up to seven days and 5 MiB, dropping the oldest entries first. If writing fails, reports remain available in memory but may be incomplete after restart.

The separate [QingClaw feedback form](../../../../packages/client/qingclaw-feedback/README.md) can attach a preview of up to 30 recent failures when you opt in. The main process returns only structured facts to the application window. The TXT file and raw crash log stay on the device.

**Show raw crash log** reveals a separate [raw crash log](#report-contents) that can include paths and plugin output. Review it before sharing it if support needs those details.

<a id="recovery"></a>

## Recover from a failure

Fatal main-window creation, main-document loading, preload, renderer, Web initialization, or backend failures open one native recovery dialog per application process. It shows a bounded tail of the first error, notes any truncation, and offers “Exit”, “Restart”, “Disable third-party plugins, back up profile patch, and restart”, and “Show raw crash log” while report writing is pending or after it succeeds. Startup failures retain the Web loading page and spinner; runtime failures retain the current page. Expected shutdowns, cancelled navigation, and ordinary requests do not trigger recovery. The shared Web plugin manager reports package-operation errors; Host startup failures after plugin changes enter native recovery. There is no startup timeout heuristic. A listener failure containing `listen EADDRINUSE` replaces the diagnostics and reinstall advice with guidance to quit other running DSH instances, and offers “Exit”, “Restart”, and “Show raw crash log” while report writing is pending or after it succeeds.

Recovery uses the last confirmed Desktop language from the local cache before Host settings are available; an absent or invalid cache falls back to system languages.

Recovery waits for Host shutdown before changing plugin activation. The native recovery action calls the shared app-boot recovery function under the profile transaction lock. It disables third-party bundles and renames the profile’s `cordis.patch.yml` to `cordis.patch.yml.bak-<timestamp>` (with an ordinal on collisions) without parsing it; the next startup creates an empty patch. Installed packages and earlier backups remain. The home-level patch is unchanged. The Electron console records the backup path (or its absence) and the unchanged home-level patch. Invalid profile data, rename failures, or write failures are reported as recovery-operation errors; completed changes remain, and Desktop does not restart as though recovery succeeded. Desktop has no profile-reset action or emergency HTML document.

The credentials provider is a required startup entry, so the Host stops startup whenever the provider cannot activate. When the reason is that the provider rejected its document (`$DSH_HOME/.credentials.yaml` by default), the Host also names that document and the reason in its fatal message. The dialog then shows the document path and a localized reason instead of the error tail, and offers “Reset and restart”, “Show credentials file”, “Get diagnostic report”, and “Exit” in that order on screen. It has no “Restart” and no plugin action, because restarting with the document unchanged fails the same way; “Reset and restart” is the default button. The reason gives a position, a section, or an entry name, never a stored value: an entry name is shown only when it fits the name grammar of its section, in the Host and again in the shell, and an entry whose name does not is identified by its line. “Show credentials file” reveals the document and keeps the dialog open; a person who fixes the file chooses “Exit” and opens the application again. “Reset and restart” opens a confirmation with “Confirm” and “Cancel”, where “Cancel” is the default button; after confirmation and Host shutdown, Desktop renames the document to `<name>.bak-<timestamp>` (with an ordinal on collisions) in its directory under the document’s writer lock, records the backup path in the Electron console, and restarts. The next startup finds no document and starts with an empty store; when no other source supplies a credential, the welcome entry opens and says once that credentials were reset. Tasks, sessions, settings, and plugin state are unchanged. The backup keeps every stored credential and stays until a person deletes it. A rename failure is reported as a recovery-operation error and leaves the document in place; the default button of that dialog is “Retry”, which repeats the reset without another confirmation. On macOS the system lays an alert’s buttons out from the trailing edge and places “Cancel” itself, so Desktop passes the recovery buttons in reverse there, and the confirmation shows “Cancel” before “Confirm”. Desktop names no Escape button for that confirmation on macOS, because the system then stops drawing “Cancel” as the default button; Return and a click on “Cancel” cancel, and Escape does nothing. A document readable beyond its owner, or one that cannot be read, keeps the general dialog, because moving the file aside would not cure either.

<a id="report-contents"></a>

## Raw crash log

Native dialog details include at most 1,200 UTF-16 code units and eight diagnostic lines, plus the crash report path or its pending/unavailable status. Retrieving a pending or unavailable report preserves any recovery-operation failure headline and details. Configuration paths and startup entries precede the composition inventory so plugin rows cannot displace them when output is truncated. Host error diagnostics retain only the last 64 Ki characters written to stderr. Earlier output is discarded so a long-running Host does not grow the shell’s diagnostic buffer indefinitely. For a startup failure the Host's message is the first line of the startup report followed by each failed entry's own message without stack frames, required entries last, so the lines the dialog keeps hold the reason, such as the `chmod 600` command of a credentials file readable beyond its owner; the complete startup report is in the crash report.

Before the first fatal dialog opens, Electron writes a crash report to the platform logs directory (`app.getPath('logs')`: `~/Library/Logs/DeepSeek Harness` on macOS, `logs` under the application’s `userData` directory on Windows and Linux), waiting at most one second for the write; a slow or failed write shows the dialog with an explicit pending or unavailable status. Show raw crash log checks the same write and reveals a saved file in the system file manager without restarting or stopping the Host; a write that completes after the initial deadline remains available. The user attaches that file to a support ticket. The attachment contains the original failure; later recovery-operation errors remain in the dialog and require a separate screenshot. Retrieving a saved report shows its sharing or reveal-failure heading while retaining the recovery error details. If writing fails, the dialog hides Show raw crash log and suggests providing a screenshot.

The file `crash-<UTC time>-<source>.log` records the source (`host` for a Host exit, `web-boot` for a renderer boot failure, `renderer` for a renderer or document failure, `main` for a shell error), whether the backend had reached ready, application and runtime versions, the error with its enumerable properties and cause chain (cut at 256 KiB), the Host’s own error and explicitly selected startup metadata (at most 64 Ki characters, including a truncation notice; startup errors reserve space for metadata by limiting the original error and startup-entry details to 8 Ki characters each, with explicit truncation notices) when the Host reported a startup failure over IPC before exiting, and the primary window’s recent error-level console output (at most 64 KiB).

A Host exit report therefore contains the retained stderr tail, which may include plugin output. A fatal failure during shutdown writes a report without opening a dialog. Files are owner-only where the platform supports it; startup keeps the ten newest reports and removes older ones without touching other files in the directory.

<a id="operation-records"></a>

## Recent operation records

Operation records and the application single-instance lock are isolated by `userData`; the shared platform logs directory does not store operation records. The reader only reads the two operation files under `userData/plugin-operations`. Repairing an unfinished append preserves complete lines in the current segment and the previous segment.

Version-exemption changes reuse the bundle enable/disable record fields. When the exemption and installed versions match, the record cannot distinguish an exemption change from a bundle toggle.

Host `transportDropped` is a lower bound as of the last successful delivery; Desktop rejects malformed or mismatched-run records without adding them to that counter.

The journal retains two 256 KiB segments, accepts records up to 4 KiB, and bounds queued writes to 64 KiB.

Exit, recovery restart and installer preparation wait at most 500 ms for queued writes; a timeout disables further writes and later drains return immediately without another wait, while an already-issued OS request may still settle.

Records cover manager operations observed after Host startup, not direct CLI commands or manual file changes. Package-manager output remains in its existing detailed logs and is not copied into this summary. Missing records, a start without an end, and damaged history do not establish a successful operation. This collection does not diagnose kernel hangs, OOM or native crashes.

Persistence failures also disable the writer for the rest of this shell lifetime, including after recovery or installer failure. This bounds repeated failing I/O and avoids appending behind an uncertain partial write. Restarting the application creates a new writer. Omission and repair counters cover only the current shell lifetime. Retained segments provide a larger local troubleshooting window than the deliberately smaller report attachment.

<a id="collection-and-shutdown"></a>

## Collection and shutdown

After saving the basic report, the shell attempts to append recent plugin-management records in an isolated Worker packaged as `lib/operation-report-worker.js` inside `app.asar`. The completion marker and omission counters distinguish a finished collection from missing or partial material.

The Host announces its run ID before profile loading; reported Host errors carry that ID as `hostRunId`, matching operation records from the same lifetime. Failure before this announcement leaves the run identity unknown. Recent operations are context, not proof of cause.

Collection reads only two owned files under `userData/plugin-operations`, at most 64 KiB and 100 records; the complete appended section is limited to 64 KiB.

Only a predecessor whose handle reports the exact bigint file identity of the segment already read is deduplicated as already collected: the predecessor is skipped, so its records are not collected twice, and records appended to it after it was read are not collected. On Windows, opening a segment retries `EACCES`, `EBUSY` and `EPERM` up to four times with a 10→40 ms backoff before the segment counts as unavailable, cancellation ends those retries, and `filesRead` counts owned segments that yielded bytes.

The 500 ms collection budget reserves its final 100 ms for cooperative cancellation before requesting forced Worker termination; completion waits for its exit. Application exit, recovery exit or restart, and confirmed update installation also cancel collection and wait at most 500 ms for Worker exit. A rejected shutdown cleanup is logged without skipping the remaining cleanup waits. Shutdown prevents late basic-report saves from starting another collector. An update installation failure permits future collection again.

Worker messages interrupt collection between bounded records; an in-flight file open, stat, read or close must settle, and synchronous parsing cannot be preempted within one record. The final append uses an abort signal but can leave partial bytes. Forced termination remains the fallback when cooperative cleanup does not finish.

The basic report remains available independently. Only one collector runs at a time; concurrent reports keep their basic content without an auxiliary section. A rejected termination request does not release that slot until exit is observed. Show raw crash log can reveal the basic file before the append finishes. The completion marker confirms only that collection ended, not that all operations were captured; queued bytes and omission counters describe missing material.

See [local verification](../../tests/README.md#verification-diagnostics) for fault setup and acceptance steps, and the [Desktop README](../../README.md) for the application overview and development entry points.
