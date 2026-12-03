# Agent Note: Platform plugin entries go through one composer collection

Status: implemented

English | [中文](2026-12-01-plugin-entry-collection.zh.md)

## Problem

The composer tool row's left region (`conversation.input.left`) is a list slot, so every platform plugin that wants a one-click action registers its own cell beside the permission chip. QingClaw ships 诉讼可视化 today, and each further workbench plugin adds another glyph to a row whose width is fixed. The host slot design is upstream code: a plugin cannot suppress or reparent another plugin's cell, and ordering cannot reclaim the row.

## Decision

One distribution-owned entry represents every platform plugin action. `@qinglion/dsh-client-ui-qingclaw-plugin-hub` claims a single `conversation.input.left` cell whose menu lists rows contributed through the `qingclawPluginHub` client service. Contributing plugins register data-only rows — id, order, 16px icon, label thunk, optional description, and `run(scope)` — instead of a slot cell. The hub owns the menu's markup, anchoring, focus, dismissal, and localization seat, so installed plugins read as one collection rather than as a widening toolbar.

The Creator Center's publish page is the first adopter: it keeps its right-Sidebar page and contributes one hub row behind the same creator/admin gate, so a client without that account shows neither. No upstream package (host slots, `ui-conversation`, `ui-renderer`, `ui-slots`) changes, so a host upgrade carries no QingClaw-only composer branch. A registration rides the contributing plugin's fiber through `ctx.effect`, so unloading that plugin removes its row.

### Why a service rather than a child slot

A child slot under the hub entry would have let contributors render their own rows, but it would move presentation back into each plugin: hover, focus, ellipsis, and translation would diverge again, and uniform rows are the point of the collection. The service face is also what a plugin can register through without importing another plugin's runtime, and it is the form the host already uses for equivalent collections (`commandUi` contributions).

### The entry rule

Platform plugins keep first-class destinations where they are — workbench pages in `sidebar.panellist`, right-pane tabs, settings sections, chat nodes — and contribute one hub row per user-visible action instead of claiming a composer cell. The rule and the migration recipe live in the [package README](../../../../packages/client/qingclaw-plugin-hub/README.md).

## Alternatives considered

**Grouping inside `ui-conversation`.** A grouped tool-row cell drawn by the host would be the smallest change for the distribution, but the upstream composer would have to know about plugin collections and own their registry; the distribution's plugins would still need an entry point, and every host upgrade would carry the fork.

**Filtering or hiding other plugins' cells from a wrapper plugin.** The slot registry exposes an entry's options to inspection but not to suppression: only the registering entry's own disposer removes a cell. A wrapper could hide a sibling through CSS or DOM writes, which the client rules forbid and which break under any class-name change.

**A child slot under the hub entry.** It keeps slot composition idiomatic but hands row markup back to contributors, so the collection drifts as soon as a second plugin renders its own row style.

## Consequences

The composer row stays one cell wide however many platform plugins ship, and a plugin's action becomes one declarative registration with no layout work. In exchange the hub draws only uniform rows: a plugin with a richer surface needs its own panel or tab, and a row cannot vary per conversation or render arbitrary content.

## Deferred

诉讼可视化 0.4.11 still claims its own `conversation.input.left` cell. Its next release registers a hub row and drops the cell; until then the composer shows that plugin's icon beside the hub's single row, which is the migration state rather than the target state.
