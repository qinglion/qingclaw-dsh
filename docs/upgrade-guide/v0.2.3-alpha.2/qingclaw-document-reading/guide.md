---
kind: upgrade-guide
description: "QingClaw document calls now read locally before sending unread pages to cloud OCR."
---

# QingClaw automatically selects OCR for unread pages

English | [中文](guide.zh.md)

## Change

Previously, each call to `parse_document` sent the file to cloud OCR. A call that omits `source` now uses `auto`. It keeps readable local pages and sends the remaining PDF pages to QingClaw for recognition. If a supported file cannot be opened locally, the whole file goes to cloud OCR. Cloud processing can incur a per-page charge.

## Migration

1. For ordinary reading or knowledge-base imports, keep the existing call. Use the returned counts to distinguish embedded text, local OCR, and cloud OCR. For a book, supply a new `output_path` and require a complete result before importing it.
2. When the user requires local-only processing, set `"source": "local"` and report any unread pages. For a request to use the cloud recognizer for the whole file, set `"source": "cloud"`.
3. Verify a text-layer PDF by passing only `path`. Check its text and confirm the result reports zero cloud OCR pages.
