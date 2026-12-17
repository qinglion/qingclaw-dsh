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

Call `projectDocumentPreviews(ctx, messages, tools)` before serializing the request. Omit `tools` to limit replacement to document renders and Word pictures selected with `read`. The function returns the original array when every block stays intact. [OpenClacky Converse](../llm-openclacky/src/converse.ts) also uses `documentRenderResults(messages)` to identify the exact tool results eligible to send rendered pages and Word pictures.

<a id="model-experience"></a>
## Model Experience

### Reviewed images in later requests

#### What the model sees

The same rule covers pages rendered by `document_render` or `office_render` from Word documents, spreadsheets, presentations and PDFs, and Word pictures selected with `read`. For example, `read({file_path: "draft.docx", images: [2], visual: true})` selects the second picture. This also works for DOC files.

After a successful call, the next model request and any retries carry the images. Once the assistant sends nonblank text or calls another tool, later requests replace each recoverable image with its attachment details and read-only path. When the provider passes a tool list containing `read_image`, a direct temporary image read also qualifies if the call and single-image result identify the same file. The model can reread the path to see the pixels again. Uploads and failed or unmatched results stay intact.

#### Token effect

An attachment reference costs text tokens and avoids repeated visual input. A fresh render or reread sends the new image.

#### KV Cache effect

A replacement can invalidate prefix reuse starting at the changed tool result.

## Known Limitations and Deferred Work
<a id="known-limitations-and-deferred-work"></a>

- Images stay inline when the host cannot map the attachment into the execution filesystem.
- The [temporary path checks](src/index.ts) cover `/tmp`, macOS temporary directories and Windows user and system Temp directories. Custom temporary directories keep their images.

<a id="dev-note"></a>
### Dev Note

The [account adapter](../llm-qingclaw-account/src/gateway-adapter.ts) and [OpenClacky adapter](../llm-openclacky/src/adapter.ts) choose when to project history. Both functions use the caller's messages and services and keep no shared state.
