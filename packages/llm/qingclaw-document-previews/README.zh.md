---
description: "青狮账号和 OpenClacky 模型请求如何保留新生成的文档预览，并用可读取的附件路径替换已看过的图片。"
kind: "package-library"
---

# @qinglion/dsh-qingclaw-document-previews

[English](README.md) | 中文

## 概述

青狮账号和 OpenClacky 通过这个库避免每次请求都重复发送同一批文档页面。当前批次的图片在重试时仍然可见。后续请求可以引用规范化附件的只读路径，会话仍保留原始消息。

## 目录

- [使用方式](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用方式

序列化请求前调用 `projectDocumentPreviews(ctx, messages, tools)`。省略 `tools` 时只处理文档渲染结果。所有内容块都保持原样时，函数返回原数组。[OpenClacky Converse](../llm-openclacky/src/converse.ts) 还通过 `documentRenderResults(messages)` 确定哪些工具结果可以发送渲染图片。

<a id="model-experience"></a>
## 模型体验

### 后续请求中已看过的图片

#### 模型看到的内容

`document_render` 或 `office_render` 成功渲染 Word 文档、电子表格、演示文稿或 PDF 后，结果中的图片会一直保留到助手发送非空白文本或再次调用工具。后续请求可以用附件信息和只读路径替换各张图片。若提供商传入的工具列表包含 `read_image`，直接读取的临时图片也适用同一规则，前提是调用和单图结果指向同一文件。模型可以重读该路径来查看图片。上传的图片、失败或无法配对的结果都保持原样。

#### Token 影响

附件引用消耗文本 token，可省去重复的视觉输入。重新渲染或读取会发送新图片。

#### KV 缓存影响

替换图片可能使请求前缀从对应的工具结果开始无法复用。

## 已知限制与后续工作
<a id="known-limitations-and-deferred-work"></a>

- 宿主无法将附件映射到执行环境的文件系统时，请求保留图片。
- [临时路径识别规则](src/index.ts) 覆盖 `/tmp`、macOS 临时目录以及 Windows 用户和系统 Temp 目录。自定义临时目录中的图片保持原样。

<a id="dev-note"></a>
### 开发备注

[青狮账号适配器](../llm-qingclaw-account/src/gateway-adapter.ts)和 [OpenClacky 适配器](../llm-openclacky/src/adapter.ts)决定何时处理历史消息。两个函数都使用调用方提供的消息和服务，不保留共享状态。
