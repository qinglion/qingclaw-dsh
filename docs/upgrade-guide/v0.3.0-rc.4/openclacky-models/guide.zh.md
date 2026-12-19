---
kind: upgrade-guide
description: "青狮龙虾中使用 OpenClacky Auto 或已移除型号的旧会话需要重新选择模型。"
---

# 在青狮龙虾中重新选择 OpenClacky 模型

[English](guide.md) | 中文

## 变更

青狮龙虾内置的 OpenClacky 提供商原先支持 Auto、DeepSeek、Kimi、GLM、Claude 4.5 至 4.7、GPT 5.6 及部分旧版 GPT 6 通道。现在仅支持选择器中列出的 Claude、GPT 和 Gemini 模型。已保存的模型不可用时，客户端保留对话历史并提示你重新选择模型，不会自动将请求发给其他模型。

## 迁移

1. 打开受影响的会话。如果找不到 **OpenClacky**，打开**设置 → 模型 → 添加模型提供商**，选择 **OpenClacky** 并保存已有的 API Key。
2. 点击输入框中的**请选择模型**，在 **OpenClacky** 分组中选择可用模型。同名 GPT 模型用 **OC** 和 **ABS** 区分通道。
3. 确认输入框显示所选模型名称，再发送下一条消息。
