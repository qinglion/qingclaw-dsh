# Agent Note: QingClaw Desktop OCR diagnostics

Status: implemented

English | [中文](2026-12-24-qingclaw-ocr-diagnostics.zh.md)

## Problem

Individual OCR samples can show recognition errors. Measuring how often PDF recognition stalls also requires counts of successful and failed reads. Users also need to find the reporting preference without configuring a media model.

## Decision

QingClaw Desktop enables [OCR diagnostics](../../../../packages/llm/llm-qingclaw-account/README.md#document-and-audio-tools) by default for new and existing profiles. The bundle supplies that default before loading the saved preference. A device-wide telemetry opt-out takes precedence over both. The only OCR control in General settings under Data management is the switch. Users can submit logs through Feedback. Settings search retains withdrawal by ID for earlier submissions.

## Alternatives considered

**Keep counters off until a user visits Media models.** Users can run PDF recognition without visiting that page. This would leave routine failures unreported.

**Set the value in the final desktop overlay.** The overlay loads after user preferences and could re-enable reporting after a user turned it off.

**Keep the sample editor.** Selecting, cropping, redacting and correcting a line adds work to reporting a problem. The existing logs and diagnostics already cover timing and processing status.

## Consequences

Signed-in users who have never touched the switch start sharing counts on upgrade for automatic and cloud PDF reads. Local-only reads stay outside reporting. The composition test covers saved preferences and non-desktop profiles. The desktop check covers restart and device policy without sending real documents.
