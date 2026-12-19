---
description: "QingClaw plan chip in the New Session row, licence and credit notices above the composer, and quota controls in the sidebar footer."
kind: "package-reference"
---

# QingClaw account credits

English | [中文](README.zh.md)

## Summary

A banner above the composer warns when credits run low or a professional licence is about to expire. The sidebar footer shows the remaining balance and links to usage details through the credit ring and gift shortcut. The account plan appears beside New Session. These controls use the shell’s conversation and sidebar slots.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

**Settings → Media models** lists the enabled website models for image, video and speech generation. Each selector saves its own preference. Choose **Website default** to follow the catalog automatically.

The plugin reads the signed-in account from the account service: `accountUi` publishes the grant state and the Platform links, and the `deepseek-account` remote supplies the profile that carries `quotaRemaining`, optional `quotaHeld`, `quotaTotal`, `trialTokens`, and `topupTokens`. It re-reads after every `account-ui/change` frame and whenever the ring menu opens; a failed read keeps the previous facts.

When tasks reserve credits, Settings and the sidebar credit menu show the available credits, task reservations and current balance (available plus reserved). Without a reservation, both show available credits and the total granted since the last recharge. The ring shows the available share of this grant. The menu and the offer shortcut open the usage page. Both footer controls require a stored account grant.

When a turn ends with `ACCOUNT_QUOTA`, the client refreshes the balance. Chat asks users to top up their QingClaw credits to continue and explains that a top-up first covers any outstanding usage. For `ACCOUNT_QUOTA_HELD`, Chat asks users to wait and retry. On an earlier pause, an available balance replaces the top-up prompt with a suggestion to send “Continue”. If all remaining credits are reserved, Chat suggests waiting. Third-party providers keep their own quota guidance. At 5% or less of the credits granted since the last top-up, the composer shows the remaining balance and an optional top-up button. Users can keep working while credits are available. The calculation includes credits reserved by tasks. If tasks hold all remaining credits, the banner stays hidden. A zero or negative balance including reservations triggers the exhausted credit notice.

A pause card shows progress from successful tool results in the current turn. When available, it lists the last completed task and the next task, counts files written and lets users open up to three recent files. The card reports how many files were read and how many sources the latest search returned, including zero. When there is no task list or file output, it points to any partial reply above. Only when these details are unavailable does it show the number of successful tool calls. The client builds this card locally without sending another model request.

The plan chip reads `plan`, `subscriptionEndsAt`, and `subscriptionActive` from the same profile: a free account shows the upgrade entry, a team account a plain label, and an unknown or missing plan renders nothing. A professional term reads as Pro until ten days remain, then counts down; an ended or inactive term reads as expired. Both plan surfaces open the Platform pricing page and re-read the account when the viewer returns. The licence notice reuses the credit bar and is suppressed while that warning shows, so the composer never stacks two bars.

<a id="model-experience"></a>
## Model Experience

None, as both credit surfaces read account facts and render local copy only.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Credit amounts show up to six decimal places. When the available share would round down to 0% or the balance is negative, the sidebar tooltip shows the amount.
- The composer banner does not know when a native Platform page covers the composer; the account package's own banner tracked that claim internally.
- The countdown derives from the profile snapshot at render, so a window left idle across midnight keeps the previous day's number until the next account frame or render.

<a id="dev-note"></a>
### Dev Note

Every surface renders the profile the quota store publishes and owns no format of its own; `plan-state.ts` and `quota-warning.ts` hold the two decisions the chip, the licence notice, and the credit banner share. The workbench gate applies the same licence rule on the Host, so a change to that rule changes both ends.
