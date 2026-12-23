---
description: "青狮账号和 OpenClacky 模型请求如何保留新生成的文档预览，并用可读取的附件路径替换已看过的图片。"
kind: "package-library"
---

# @qinglion/dsh-qingclaw-document-previews

[English](README.md) | 中文

## 概述

青狮账号和 OpenClacky 通过这个库避免每次请求都重复发送同一批文档页面和 Word 配图。当前批次的图片在重试时仍然可见。后续请求可以引用规范化附件的只读路径，会话仍保留原始消息。

## 目录

- [使用方式](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用方式

序列化请求前调用 `projectDocumentPreviews(ctx, messages, tools, batchSize)`。省略 `tools` 时只处理文档渲染结果和通过 `read` 选取的 Word 配图。所有内容块都保持原样时，函数返回原数组。[OpenClacky Converse](../llm-openclacky/src/converse.ts) 还通过 `documentRenderResults(messages)` 确定哪些工具结果可以发送页面图片和 Word 配图。

可选参数 `batchSize` 默认为零。设为正整数时，提供 `read_image` 的常规视觉请求还会分批替换较早的读图结果，前提是调用和结果中的绝对路径完全一致。只统计模型已回复或已发起下一次工具调用的图片。最近一个完整批次和未满一批的图片都会保留。每批四张时，模型看完第八张后，前四张改用只读路径。用户追问时，首次请求和重试保留此前读取的非临时图片，模型回复或调用工具后恢复分批。单独发送“继续”或“continue”不会暂停分批。

在分批处理后，`reviewedImageLimits` 为确认上传中断后的重试、单独的继续请求或失败后的追问选出可以缩小的已读文件图片。普通追问可在最后一个参数传入出错时最后一条工具结果的消息 ID。找不到该消息时使用常规画质，之后的新读取保持原样。工具必须已加载且能访问只读副本。同一附件只要还有一次未处理的读取、直接上传或其他工具使用，就不限制它的预览大小。

<a id="model-experience"></a>
## 模型体验

### 后续请求中已看过的图片

#### 模型看到的内容

用 `read` 的 `images` 和 `visual: true` 可直接选取 DOC 或 DOCX 原件里的图片，无需渲染页面。所选图片和 `document_render` 或 `office_render` 返回的 Word、表格、演示文稿和 PDF 页面遵循相同规则。调用成功后，下一次模型请求会携带这些图片，重试时也会保留。助手发送非空白文本或再次调用工具后，后续请求改用可访问的附件信息和只读路径。若提供商传入的工具列表包含 `read_image`，直接读取的临时图片也适用同一规则，前提是调用和单图结果指向同一文件。模型可以重读该路径来查看图片。上传的图片、失败或无法配对的结果都保持原样。

#### Token 影响

附件引用消耗文本 token，可省去重复的视觉输入。重新渲染或读取会发送新图片。

#### KV 缓存影响

替换图片可能使请求前缀从对应的工具结果开始无法复用。

## 已知限制与后续工作
<a id="known-limitations-and-deferred-work"></a>

- 宿主无法将附件映射到执行环境的文件系统时，请求保留图片。
- [临时路径识别规则](src/index.ts) 覆盖 `/tmp`、macOS 临时目录以及 Windows 用户和系统 Temp 目录。其他目录遵循配置的分批规则。

<a id="dev-note"></a>
### 开发备注

[青狮账号适配器](../llm-qingclaw-account/src/gateway-adapter.ts)和 [OpenClacky 适配器](../llm-openclacky/src/adapter.ts)决定何时处理历史消息。两个函数都使用调用方提供的消息和服务，不保留共享状态。
