---
description: "QingClaw 插件 entry: one composer entry that collects platform plugin actions."
kind: "package-reference"
---

# QingClaw plugin hub

English | [中文](README.zh.md)

## Summary

The composer tool row has a fixed left region, and every platform plugin that wanted a one-click action used to add its own cell to `conversation.input.left`; each installation widened the row. This package claims one cell there — the 插件 trigger — and renders the rows other plugins register through the `qingclawPluginHub` client service. The row keeps a constant width however many platform plugins are installed, and a plugin contributes an entry without touching the host composer.

## Table of Contents

- [Use this package](#use-this-package)
- [The platform plugin entry rule](#the-platform-plugin-entry-rule)
- [Migrating a composer entry](#migrating-a-composer-entry)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

The plugin mounts `ctx.qingclawPluginHub` and one `conversation.input.left` cell with id `qingclaw-plugin-hub`. The trigger appears when the first action registers and collapses to its icon on narrow rows. Each menu row shows the action name and any supplied icon. Use the arrow keys, Home and End to move between actions. Escape or a click outside closes the menu. Selecting a row closes the menu before the action runs so its panel or dialog can take focus.

With more than eight actions, the menu replaces its heading with a search field. Only the rows scroll. Type part of a name to filter them, then press Enter to run the first match. Clear the search or reopen the menu to restore the original order.

A contributing plugin registers one data row per user-visible action. Rows carry no rendering: the hub owns the menu's markup, sizing, focus, and localization seat, which is what keeps every platform plugin reading as one collection.

```ts client
import type { Context } from '@deepseek-ai/cordis'
import type { PluginHubItem } from '@qinglion/dsh-client-ui-qingclaw-plugin-hub/client'

export function registerPanel(
  ctx: Context,
  label: PluginHubItem['label'],
  openPanel: (sessionId: string) => void,
): void {
  ctx.inject(['qingclawPluginHub'], scope => scope.effect(() => scope.qingclawPluginHub.register({
    id: 'my-plugin.open',
    order: 100,
    label,
    run: ({ sessionId }) => openPanel(sessionId),
  })))
}
```

`id` is unique across the hub and a duplicate or empty id throws at registration. The menu reads `label` again when the language changes. Existing contributors can still supply `description` as legacy metadata. `run` receives the conversation that opened the hub; the hub disposes its registration with the contributing plugin's fiber and reports a rejected action to the console without reopening the menu. The ids `qingclaw-plugin-hub` and the `conversation.input.left` cell belong to this package.

<a id="the-platform-plugin-entry-rule"></a>
## The platform plugin entry rule

A platform plugin contributes actions through the hub instead of occupying composer slots itself. The Creator Center's publish page follows the rule: its right-Sidebar page stays, and the composer reaches it through one hub row.

1. Do not register a per-plugin action cell into `conversation.input.left`, `conversation.input.right`, `conversation.input.dock`, `conversation.composer.dock`, or `conversation.input.overlay`.
2. Register one row per user-visible action through `ctx.qingclawPluginHub`; give every row a stable `id` and a resolved label.
3. Keep first-class surfaces where they are: workbench pages (`sidebar.panellist`), right-pane tabs (`sidebar.right.pane.tab`), settings sections, and chat nodes are destinations, not hub rows.
4. Register through the service, never into the hub's own slot; the hub owns that cell and its menu markup.

<a id="migrating-a-composer-entry"></a>
## Migrating a composer entry

A plugin that currently claims a composer cell moves its action into one row.

```ts client
import type { Context } from '@deepseek-ai/cordis'
import type { PluginHubItem } from '@qinglion/dsh-client-ui-qingclaw-plugin-hub/client'

export function mountAction(ctx: Context, action: PluginHubItem, mountCell: () => () => void): void {
  const hub = ctx.get('qingclawPluginHub')
  ctx.effect(() => hub ? hub.register(action) : mountCell())
}
```

A plugin that also ships to a distribution without the hub keeps its slot cell for that host and adds the row where the service exists. `ctx.get('qingclawPluginHub')` returns undefined when the service is absent; the hub ships in the QingClaw distribution bundle, which composes before profile bundles, so a profile plugin sees the service during its own apply.

<a id="model-experience"></a>
## Model Experience

None, as the hub only dispatches local UI actions and registers no model input.

#### KV Cache effect

No model request prefix changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Rows are data, not UI: a contribution cannot render custom content inside the menu. A richer surface belongs to the plugin's own panel or tab.
- A row's presence does not vary per conversation. An action that cannot run yet reports that from inside its own surface, and a row whose plugin unloaded while the menu was open is a silent no-op.
- The menu offers no plugin-management entry and no per-row usage metadata.
- The trigger is one cell in the composer's left region; a host that renders that region differently, such as a mobile compose bar, still gets the trigger but has no layout of its own for it.

<a id="dev-note"></a>
### Dev Note

Service tests cover ordering and disposal. Trigger tests cover filtering, focus, dismissal and dispatch. The browser test in `apps/web/tests/qingclaw-plugin-hub.e2e.ts` checks the menu background and search field after scrolling to the last action.
