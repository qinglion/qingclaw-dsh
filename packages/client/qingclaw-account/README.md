---
description: "QingClaw plan chip in the New Session row, licence and credit notices above the composer, and quota controls in the sidebar footer."
kind: "package-reference"
---

# QingClaw account credits

English | [中文](README.zh.md)

## Summary

QingClaw shows how many credits an account has left in two places: a warning banner above the composer when the balance is empty or nearly gone, and a ring control in the sidebar footer that opens the credit breakdown. An offer shortcut, drawn as a thin gift box whose teal bow, stem and lid bar echo the renminbi sign, sits beside the feedback control and opens the usage page directly. The account's plan sits beside the New Session controls, and a licence notice warns above the composer while a professional term is ending or over. The plugin occupies three slots the upstream shell already declares — `conversation.hero.options`, `conversation.input.dock`, and `sidebar.footer.action` — so the account package stays unmodified.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

**Settings → Media models** lists the enabled website models for image, video and speech generation. Each selector saves its own preference. Choose **Website default** to follow the catalog automatically.

The plugin reads the signed-in account from the account service: `accountUi` publishes the grant state and the Platform links, and the `deepseek-account` remote supplies the profile that carries `quotaRemaining`, `quotaTotal`, `trialTokens`, and `topupTokens`. It re-reads after every `account-ui/change` frame and whenever the ring menu opens; a failed read keeps the previous facts.

The banner appears while the balance is empty or at 5% of the credits granted since the last recharge, and its action opens the Platform top-up page. The ring shows the remaining share and opens a menu headed Credits with the total, the remaining amount, and the usage page; the offer shortcut opens that page in one click and uses the `offerEntry` label. Both footer controls appear only while a grant is stored. Copy comes from the `qingclaw.account` dictionary; Japanese, Spanish, French, German, Russian, and Portuguese fall back to English.

The plan chip reads `plan`, `subscriptionEndsAt`, and `subscriptionActive` from the same profile: a free account shows the upgrade entry, a team account a plain label, and an unknown or missing plan renders nothing. A professional term reads as Pro until ten days remain, then counts down; an ended or inactive term reads as expired. Both plan surfaces open the Platform pricing page and re-read the account when the viewer returns. The licence notice reuses the credit bar and is suppressed while that warning shows, so the composer never stacks two bars.

<a id="model-experience"></a>
## Model Experience

None, as both credit surfaces read account facts and render local copy only.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The credit facts come from the profile read, so a gateway that reports fractional credits is rounded for display here while the gateway keeps exact amounts.
- The composer banner does not know when a native Platform page covers the composer; the account package's own banner tracked that claim internally.
- The countdown derives from the profile snapshot at render, so a window left idle across midnight keeps the previous day's number until the next account frame or render.

<a id="dev-note"></a>
### Dev Note

Every surface renders the profile the quota store publishes and owns no format of its own; `plan-state.ts` and `quota-warning.ts` hold the two decisions the chip, the licence notice, and the credit banner share. The workbench gate applies the same licence rule on the Host, so a change to that rule changes both ends.
