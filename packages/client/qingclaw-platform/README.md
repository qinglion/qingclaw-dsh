---
description: "QingClaw website pages opened inside the application instead of a browser tab."
kind: "package-reference"
---

# QingClaw platform pages

English | [中文](README.zh.md)

## Summary

QingClaw plugins send the viewer to the deployment's website for credit top-up, usage, and the professional licence. This plugin owns that navigation once: on a host with the native Platform view the page opens inside the application; elsewhere it opens a browser tab, which is the only place the website can render.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Inject `qingclawPlatform` and call `open(page, onReturned?)` with `'top-up'`, `'usage'`, or `'pricing'`. The service delegates to the account plugin's own Platform host through `accountUi.openPlatformPage`, so the application keeps a single native view and the account's page ownership rules apply: a newer request retires the earlier one, and `onReturned` runs only when the viewer came back on their own. The QingClaw site serves credits from the quota section of its usage page and the professional licence from the pricing section of its home page, so `'top-up'` and `'pricing'` are distinct destinations. Without that host the service opens the matching section in a browser tab and reports the return on the next window focus.

Callers pass a return callback that re-reads what the opened page can change, so credits or the licence refresh as soon as the viewer is back.

<a id="model-experience"></a>
## Model Experience

None, as the plugin only opens a page and holds no model input.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A browser host cannot show the page in-application: the QingClaw website does not allow framing, so the tab is the only route there.
- The destinations are the account's two published links; a deployment that publishes no link opens nothing.

<a id="dev-note"></a>
### Dev Note

Use `ctx.qingclawPlatform.open(page, onReturned?)`; the service decides between the native view and a browser tab, so a caller never checks the host itself. A second open replaces the pending one, and `onReturned` fires only when the user leaves the page.
