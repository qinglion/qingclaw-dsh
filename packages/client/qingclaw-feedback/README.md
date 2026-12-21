---
description: "QingClaw sidebar feedback with a WeChat QR code and desktop diagnostic export."
kind: "package-reference"
---

# QingClaw feedback

English | [中文](README.zh.md)

## Summary

Use the paper plane in the sidebar footer to open the feedback dialog. Scan the QR code to add the founder on WeChat. On supported desktop builds you can also export a local diagnostic report.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

The plugin registers the button in `sidebar.footer.action` and the dialog in `shell.overlay`. Closing the dialog with the close button, Escape, or a click outside returns focus to the feedback button. The 500 × 500 px WebP image ships with the package.

Select **Export app diagnostics** to choose a report and save it on your device. Desktop handles the native dialogs and keeps the report and file path out of the feedback plugin. The report excludes conversations, attachments and credentials. Review it before sharing it manually on WeChat. Nothing is uploaded automatically.

The button stays disabled until the desktop dialog closes. If it fails to open, the feedback dialog prompts you to retry. The `qingclaw.feedback` dictionary supplies all labels in eight languages.

<a id="model-experience"></a>
## Model Experience

None, as opening feedback and exporting a report both run locally.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The QR code is a static package asset: changing the contact means replacing `src/client/assets/feedback-qrcode.webp`, and every reader sees the same code.
- Web browsers and desktop versions without the export command show only the QR code and contact instructions.

<a id="dev-note"></a>
### Dev Note

The QR asset is resolved through the package's `./assets/*` export, so it is imported relatively and emitted under `lib/assets/`; a copy in a documentation folder never reaches the built package.
