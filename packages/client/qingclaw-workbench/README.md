---
description: "Browse and install QingClaw plugins from the DSH sidebar."
kind: "package-reference"
---

# @qinglion/dsh-qingclaw-workbench

English | [中文](README.zh.md)

## Summary

Open **QingClaw plugins** in the sidebar to browse the catalog. Search by name, package name, author, or category on the Market, My favorites, and Installed tabs. Select **Experimental plugins** beside search to open the experimental plugin list. Its back button returns to the QingClaw catalog.

Select a card to see the plugin summary and screenshots. Select a screenshot to see it full size. Returning from a plugin detail preserves the tab, search, and category filter.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Include the Host plugin and its Client contribution in the product bundle. The Host reads `/workbenches/index.json` from `QINGCLAW_PLATFORM_ORIGIN`, which defaults to `https://qingclaw.com`. Each catalog entry identifies an exact `@qinglion` package version at `https://npm.qingclaw.com/` and, when it opens a main panel, its `panelId`. That private registry answers only an account with an active professional licence (plan `pro`, unexpired, and still backed by its wallet subscription): the platform withholds the read grant from a free account, so the Host never obtains the short-lived registry token that reads a workbench's README or installs it through the native plugin manager. A free account still browses the catalog and sees its public preview images. A signed-in account without the licence sees Upgrade to Pro where Install would be; that action opens the Platform pricing section, which is separate from the account's credit top-up page, and the return re-reads the licence so the same card offers its installation or update once the licence is active. A refused README read or installation still reports that the professional plan is required. The token stays in the Host process. Once the plugin registers that `main` panel, users can open it directly. Installed panels appear in the sidebar automatically. The native sidebar provides the pin controls. With caching enabled, a previously verified directory from the same website can restore installed panels when the client is offline. Installing a new package requires the online directory.

An installed and enabled plugin shows **Installed** on its card and detail page. If a newer version is available, use the update action to install it through the same registry. A disabled plugin shows **Disabled**. The detail page provides the enable switch and an uninstall action with confirmation. The catalog reflects a completed removal immediately. Failed actions appear in a toast, and a failed directory read offers a retry in the catalog.

When a reserved QingClaw package name is installed from another source, select **Install official version** to switch the profile to the catalog release. The package manager checks the current source before replacement and keeps the previous local package files and workspace. Historical installations recorded as a registry version for a reserved name can update through the catalog. Use a distinct package name for a separately developed plugin.

The catalog checks the listed release's declared `engines.dsh` range against the running DSH version. When the client is below that range, update QingClaw first. The installed plugin remains available if its own version still supports the client. After a client upgrade, an incompatible installed plugin stays on disk. Its card offers an update when a newer listing supports the running client. If the listing also excludes that client, the card says to wait for a compatible release. Open its details to see the version requirements. When the directory lacks a declaration, the Host can read it from the same site's public plugin index for the exact package, registry and version. The package manager checks the actual plugin at installation and activation.

Installations and updates run on the Host, and their status lives in the client store, so switching pages or reloading the client neither cancels them nor loses their progress. While one runs, the card and the product page show one stage row above the actions: the stage word, Installing or Enabling, beside an indeterminate bar. It carries no percentage because pnpm reports no total to divide by: `Progress: resolved, reused, downloaded, added` counts the packages resolved so far, so a fraction of it restarts as the graph grows, sits near zero while almost every package is reused, and reaches 100 only when the run ends. A client that mounts mid-installation adopts it through `getActiveInstalls()` and awaits the manager's `waitForInstall(requestId)` rather than offering a second install; the `requestId` supplied by the installing client correlates the manager's `install-state` events.

A plugin can register a `main` panel and a `sidebar.panellist` entry with the same ID for local use. Set `qingclaw.workbench.panelId` to that ID in `package.json`. The catalog supplies the sidebar entry when a listed plugin registers only the main panel. A plugin that supplies its own entry elsewhere can omit `panelId`.

Every listed release declares its catalog metadata in `qingclaw`: localized `name` and `description` tables, with Chinese `zh` required today, plus `workbench.icon` and at least two `workbench.previews` image paths for a workbench. Images ship inside the package tarball, for example `./assets/workbench/icon.svg`, so a creator never needs write access to the website; an icon or preview may be any image type the catalog serves, including SVG, PNG, WebP, and JPEG; approving the release copies those images into the website's configured object storage, and the catalog serves them from there. A listing request that omits a declared field or file is refused with the missing item named, and the catalog publishes that release's `iconUrl` and `previews` so the sidebar launcher and the detail page show them.

A release may also declare up to eight `qingclaw.links` to related resources, such as a video-account post. A link is either a bare URL, whose title and cover publishing reads from the page, or an object `{ "url", "title", "image" }` that supplies them from the package for pages that serve no readable preview. The product page shows a card per link that opens the original page.

Build the plugin, then open **Settings → Plugins → Add plugin** and enter the absolute path to the local package directory. Try the panel from the sidebar. Use the QingClaw publication skill to publish the package to the private npm registry. In Creator center, choose the published version under My plugins to request listing. Once approved, the release appears in the QingClaw plugin catalog. [Example plugin package](https://github.com/qinglion/dsh-media-desk)

Existing integrations can still call `getFeed(refresh)` for Feed v1 at `https://qingclaw.com/api/workbench-feed`. This API retains its validated last good feed if a refresh fails. Set `cacheFile` to an absolute owner-private path to retain it across restarts. `feedUrl` overrides the legacy feed URL. The catalog and feed share the `cacheTtlMs`, `fetchTimeoutMs`, and `maxResponseBytes` settings. `registry` names the private registry every catalog entry must match and defaults to `https://npm.qingclaw.com/`; point it at another deployment's registry only when that deployment also issues the read grants.

<a id="model-experience"></a>
## Model Experience

None, as browsing and installing workbenches only updates the catalog and local plugin state.

#### KV Cache effect

None. Catalog and feed reads add no tokens to model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Reading a workbench README and installing one require an active professional licence: the plan must be `pro`, its period must not have ended, and the account's wallet must still carry the subscription that granted it, so a licence edited on its own never grants access. The platform withholds the private registry's read credential from a free account, so the market offers the upgrade and opens the plan page instead of retrying.
- Favorites are saved in this client’s local browser storage.
- When a change requires a restart, the **Installed** status includes a restart hint.
- The catalog manages installations whose saved archive URL identifies a release from the configured QingClaw registry. Manage local installations in plugin settings.
- A plugin without `panelId` opens from the entry registered by its own client component.

<a id="dev-note"></a>
### Dev Note

Use `getWorkbenchCatalog(refresh)` for the directory. Keep the legacy `getFeed(refresh)` response compatible for integrations that display learning content. `installWorkbench(name, version, requestId)` and `updateWorkbench(name, version, requestId)` perform the installation on the Host, so the registry token never reaches the browser; the caller's `requestId` names the manager's progress events and its recovery, and `getActiveInstalls()` lists the installations the Host still runs so a reloaded client can adopt them. `getWorkbenchReadme(name, version, language)` reads the archive with the same token. The product's other Host plugins read the private registry through `registryAuthorization(registry)`, which returns the account's token without adding it to the Remote surface. The Host plugin manager uses the same short-lived grant when pnpm checks private dependencies during removal.
