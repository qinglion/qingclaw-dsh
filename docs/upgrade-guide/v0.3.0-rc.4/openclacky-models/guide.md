---
kind: upgrade-guide
description: "QingClaw sessions saved with OpenClacky Auto or a removed model need a new model selection."
---

# Choose an OpenClacky model in QingClaw

English | [中文](guide.zh.md)

## Change

The built-in OpenClacky provider in QingClaw previously accepted Auto, DeepSeek, Kimi, GLM, Claude 4.5 through 4.7, GPT 5.6 and some older GPT 6 routes. It now accepts the Claude, GPT and Gemini models listed in the picker. If a saved model is unavailable, the client keeps the conversation history and asks you to select a model. It does not send the request to a replacement model.

## Migration

1. Open the affected conversation. If **OpenClacky** is missing, open **Settings → Models → Add model provider**, choose **OpenClacky** and save your existing API key.
2. Click **Select a model** in the composer and choose an available model under **OpenClacky**. For GPT models with the same name, **OC** and **ABS** identify different routes.
3. Check that the composer displays the selected name before sending your next message.
