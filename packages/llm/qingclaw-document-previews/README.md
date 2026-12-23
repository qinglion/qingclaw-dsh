---
description: "How the QingClaw account and OpenClacky providers keep new document previews visible and replace older images with readable attachment paths."
kind: "package-library"
---

# @qinglion/dsh-qingclaw-document-previews

English | [中文](README.zh.md)

## Summary

The QingClaw account and OpenClacky providers use this library to avoid sending the same document pages and embedded Word pictures with every request. Both providers keep the current images through retries. A later request can refer to the normalized attachment by its read-only path while the session retains the original messages.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Call `projectDocumentPreviews(ctx, messages, tools, batchSize)` before serializing the request. Omit `tools` to limit replacement to document renders and Word pictures selected with `read`. The function returns the original array when every block stays intact. [OpenClacky Converse](../llm-openclacky/src/converse.ts) also uses `documentRenderResults(messages)` to identify the exact tool results eligible to send rendered pages and Word pictures.

The optional `batchSize` defaults to zero. With a positive size, ordinary vision requests with `read_image` can also replace older file reads when both paths match exactly and are absolute. Only results followed by an assistant reply or tool call count. The provider keeps the latest full batch and the partial batch. With a size of four, the eighth reviewed image replaces the first four with read-only paths. A new question keeps earlier non-temporary images inline through retries until the assistant replies or calls a tool. Sending just “continue” or “继续” leaves batching active.

After batching, `reviewedImageLimits` selects reviewed file images for smaller previews on a confirmed upload retry, a standalone continuation or a follow-up with a failed history boundary. For an ordinary follow-up, pass the last affected tool message ID as the optional final argument. A missing boundary preserves normal quality. Newer reads remain intact. The active tool must have access to a read-only copy. A pending read, a direct upload or another tool using the same attachment prevents the smaller preview.

<a id="model-experience"></a>
## Model Experience

### Reviewed images in later requests

#### What the model sees

Use `read` with `images` and `visual: true` to select embedded DOC or DOCX pictures without rendering pages. The same rules apply to those pictures and pages returned by `document_render` or `office_render` for Word, spreadsheets, presentations and PDFs. After a successful call, the next model request and any retries carry the images. Once the assistant sends nonblank text or calls another tool, later requests replace each recoverable image with its attachment details and read-only path. When the provider passes a tool list containing `read_image`, a direct temporary image read also qualifies if the call and single-image result identify the same file. The model can reread the path to see the pixels again. Uploads and failed or unmatched results stay intact.

#### Token effect

An attachment reference costs text tokens and avoids repeated visual input. A fresh render or reread sends the new image.

#### KV Cache effect

A replacement can invalidate prefix reuse starting at the changed tool result.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- Images stay inline when the host cannot map the attachment into the execution filesystem.
- The [temporary path checks](src/index.ts) cover `/tmp`, macOS temporary directories and Windows user and system Temp directories. Other directories follow the configured batch policy.

<a id="dev-note"></a>
### Dev Note

The [account adapter](../llm-qingclaw-account/src/gateway-adapter.ts) and [OpenClacky adapter](../llm-openclacky/src/adapter.ts) choose when to project history. Both functions use the caller's messages and services and keep no shared state.
