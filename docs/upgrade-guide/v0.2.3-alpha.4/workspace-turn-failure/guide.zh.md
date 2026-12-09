---
kind: upgrade-guide
description: "工作区不可用时，轮次失败记录具体错误码。"
---

# 工作区不可用的轮次失败

[English](guide.md) | 中文

## 变更

工作区不可用时，新写入的 `turn/end` 失败事件使用 `WORKING_DIRECTORY_UNAVAILABLE`。较早的事件将此情况记录为 `UNKNOWN`。

## 迁移

按错误码归类轮次失败的读取方，可以将 `WORKING_DIRECTORY_UNAVAILABLE` 判为工作区不可用，同时继续处理旧日志中的 `UNKNOWN`。验证时，在原始路径和当前路径均不可用的会话中发送一条消息，检查生成的 `turn/end` 失败事件。
