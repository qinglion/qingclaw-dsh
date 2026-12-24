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

**Settings → Usage and billing** opens on the current month. Overview shows the account balance and the top-up action. Analysis covers today, yesterday, the last seven days, this month, last month and all time in UTC+8. Drill down by conversation, turn, model or tool. An ordinary conversation with no local title or task label appears as untitled. Calls without a conversation or turn are grouped separately at the appropriate level.

On supported desktops, **Settings → General → Preferences** includes **Prevent system sleep**. The switch defaults to off. When enabled, it requests that the computer stay awake throughout the app’s lifetime, including while idle or hidden. The display may stay on and power use may increase. Desktop saves the choice locally in `userData/desktop/qingclaw-prevent-sleep.json`. Turning the switch off saves `false` and releases the request. To remove the saved choice, quit the app and delete that file. The switch follows the last confirmed preference. A read failure disables changes until a successful retry. If the system request fails, users can retry it or change the preference.

The header slot and shared settings actions expand the existing settings shell to the window while retaining its shortcuts, focus and close behavior. Unloading the plugin restores the original layout. Without a compatible launcher, the sidebar usage link falls back to the website.

The Host calls the read-only website endpoint `/auth-api/v0/dsh/model/usage_summary` for the current account. The website scopes gateway reads to the authenticated user. Calls, conversations and turns each paginate independently in groups of 20. Totals use complete gateway aggregates in integer millionths of a credit. The display rounds totals and individual amounts independently. Inconsistent or unavailable reports offer refresh and the website statement. The client sends neither an account selector nor local titles.

Usage matches conversation IDs to the local catalog and follows title and workspace changes. Select a conversation to inspect its turns, then choose **Open conversation** to return to the chat. Archived conversations remain archived. Deleted conversations or chats on another device may lack a local title. Calls without a conversation ID appear separately with model and time details.

For charges without a conversation ID, select **Check local history**. The client scans saved and archived sessions on this device and compares original call IDs or media receipts with gateway charges for the current account. Messages and titles stay on this device. Only unique matches are linked to conversations. Child tasks roll up to a known parent. Standalone tasks are listed by source. Matches last for the current view. Refreshing or changing the period restores the website data. Choose a shorter period if the range exceeds 10,000 calls.

Local automation can supply task names in `DSH_HOME/qingclaw-usage-labels.json`, a UTF-8 file of up to 128 KiB in the form `{"version":1,"labels":{"example-id":"Document check"}}`. The Host returns labels only for IDs on the current account’s receipt page. Local conversations take precedence. A missing or malformed file leaves all charges intact.

Usage recognizes Mnemon background memory reviews by the complete `mnemon-review-owner-v1-<UUIDv4>` or `mnemon-review-v1-<UUIDv4>` identifier. They keep their own charges and open their call details. Local titles and task labels provide context. A review ID alone cannot identify the conversation that triggered it.

**Settings → Media models** lists the enabled website models for image, video and speech generation. Each selector saves its own preference. Choose **Website default** to follow the catalog automatically.

**Share OCR diagnostics** is on by default on Desktop. Open **Settings → General → Data management** or search settings for **OCR** to turn it off. The choice persists across restarts and upgrades. [Recognition statistics](../../llm/llm-qingclaw-account/README.md#document-and-audio-tools) exclude files and text. Uploading a sample requires separate approval.

In **Create an OCR sample**, choose a PNG or JPEG page, then drag across one line or enter pixel bounds. Check the preview and corrected text. Confirm that both are redacted and that you have permission to authorize OCR training.

- **Prepare local files** creates a PNG crop and a JSON label on this device. Save them separately. This action does not upload anything.
- **Upload training sample** sends only the selected line as a PNG and the corrected text to QingClaw’s private cloud for OCR training, along with a submission ID and consent version. The original page stays on the device. If the connection fails, retry without editing to reuse the same ID.
- Copy the submission ID before changing the image, selection, page or text, clearing the draft or closing the panel. These actions reset consent and discard the current ID. Use **Withdraw sample** on the receipt or **Withdraw by ID** to withdraw a previous sample while signed in to the same account. Clearing the draft does not withdraw an upload.

The plugin reads the signed-in account from the account service: `accountUi` publishes the grant state and the Platform links, and the `deepseek-account` remote supplies the profile that carries `quotaRemaining`, optional `quotaHeld`, `quotaTotal`, `trialTokens`, and `topupTokens`. It re-reads after every `account-ui/change` frame and whenever the ring menu opens; a failed read keeps the previous facts.

The sidebar ring and Usage show the account balance as a percentage of the last top-up baseline. The baseline stays hidden. The account balance adds available and reserved credits from the same snapshot before rounding. Reservations alone leave the balance unchanged. Settlement subtracts actual usage. During a hold, the menu, account settings and Usage show available and reserved credits separately. A usage update that invalidates an in-flight profile read triggers one retry if another refresh was requested during that read. Manage usage opens settings. The gift shortcut opens the website offers page directly. Both controls require a stored grant.

The conversation title and latest completed reply share a usage query. After the first turn, the reply shows the turn amount alongside a distinct conversation total. Open the details to switch between the two. The dialog shows settled usage and flags pending charges for the selected scope. It lists models and paid tools by amount, with call counts and combined usage for each row. Expand the conversation ID to look up the same conversation on the website. Earlier turns fetch data on demand.

Within a conversation, work without a turn number contributes only to its total. The latest turn and open details can refresh up to three times, after 2, 5 and 15 seconds, when tasks have reserved credits. Manual refresh remains available. Changing accounts or leaving the view cancels further checks.

Opening the card, returning from the top-up page and checking the balance make no model request. A confirmed continuation sends the session ID and turn number to the [QingClaw bundle](../../bundle/qingclaw/README.md) for validation. If the client loses the acknowledgement, it asks the user to check the latest message.

When work pauses, the card shows the current status, a short explanation and the available actions. Saved files remain accessible in the conversation. Users with permission to send messages can choose **Continue**. With low credits the card offers **Use remaining credits** or **Top up** and warns that the task may need more credits. Continuing consumes credits.

The client checks the balance after `ACCOUNT_QUOTA` and on return from the top-up page. A top-up covers outstanding usage first. Choose **Check after top-up** to verify the balance. If no credits are available yet, **Check again** becomes the primary action. Use **Check again** for `ACCOUNT_QUOTA_HELD` or an unknown balance. Checking the balance does not resume work. Users confirm once credits are available. Older turns and read-only views have no continuation button.

The composer offers a top-up when the balance falls to 5% or less of the last top-up baseline and credits are still available. The balance includes reservations. A zero or negative balance triggers the exhausted credit notice. The composer hides its credit banner while the current session shows recovery actions or other tasks hold all remaining credits. Third-party providers keep their own quota guidance.

When you check a paused task, the client asks the gateway whether you can continue. If the gateway cannot confirm, the client checks for a fresh account balance. Checking never starts a paid task.

The New Session chip reads `plan`, `subscriptionEndsAt`, and `subscriptionActive` from the account profile. Free shows an upgrade arrow on a blue tint. Pro shows a sparkle on a solid blue background. Team shows a purple group icon and has no action. An unknown or missing plan hides the chip.

In the last ten days of a Pro subscription, an amber clock and the days remaining replace the sparkle. An ended or inactive subscription shows an amber warning and a renewal link. Clicking an interactive chip or the renewal button in the licence notice opens the Platform pricing page. The client refreshes the profile on return. A credit warning takes precedence over the licence notice, so only one banner appears above the composer.

<a id="model-experience"></a>
## Model Experience

None, as this plugin displays account data and sends the selected turn to the Host without constructing model messages.

#### KV Cache effect

A confirmed continuation can shorten earlier tool results in the model input while preserving the original conversation. This may change the cached prefix. Savings depend on the history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Charges and totals use the original amounts before rounding to whole credits. The sidebar tooltip shows the amount for negative balances and positive balances below half a percent. A positive balance below half a credit displays as `<1`. A debt below half a credit keeps up to six decimal places. Credit warnings use the unrounded balance.
- If an older gateway supplies only a partial list, the receipt shows the full amount and links to the account page for details.
- The composer banner does not know when a native Platform page covers the composer; the account package's own banner tracked that claim internally.
- The countdown derives from the profile snapshot at render, so a window left idle across midnight keeps the previous day's number until the next account frame or render.

<a id="dev-note"></a>
### Dev Note

The quota store publishes balances. `ledger-store.ts` shares receipt reads by account, conversation and turn. `plan-state.ts` and `quota-warning.ts` hold the two decisions the chip, the licence notice, and the credit banner share. The workbench gate applies the same licence rule on the Host, so a change to that rule changes both ends.
