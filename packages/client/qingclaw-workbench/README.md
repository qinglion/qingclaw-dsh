---
description: "Browse QingClaw plugins and manage skills from the DSH sidebar."
kind: "package-reference"
---

# @qinglion/dsh-qingclaw-workbench

English | [中文](README.zh.md)

## Summary

Open **QingClaw plugins & skills** in the sidebar and choose **Plugins**. Search by name, package name, author, or category on the Market, My favorites, and Installed tabs. Select **Experimental plugins** beside search to open the experimental plugin list. Its back button returns to the QingClaw catalog. Use **Settings → Plugin management** to manage other installed plugins or add a plugin.

Select a card to see the plugin summary and screenshots. Select a screenshot to see it full size. Returning from a plugin detail preserves the tab, search, and category filter.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Under **Skills**, browse **Built-in** and **My skills**. Choose **Create skill** to append a **Skill creator** chip and a short editable prompt to the current draft. Add details and send the message. The built-in assistant guides you through creating a skill in the current project.

In **My skills**, enable or disable local personal skills. To delete a local instruction file and its alias, select the trash icon on its card, check the name and command, then choose **Confirm deletion**. Aliases are local to this client. Save a blank alias to restore the original name. Manage shared files in their source directory.

In the composer, open **Skills** and search by display name, alias, command or description. Select a result or choose **Use** on a skill card. The composer and sent messages show the built-in display name or personal alias when available. Otherwise they show the original command. The Host always receives the original `/name` command.

Enabling or disabling a personal skill changes the available skills. Submitting a skill command loads instructions according to its invocation policy.

Include the Host plugin and its Client contribution in the product bundle. The Host reads `/workbenches/index.json` from `QINGCLAW_PLATFORM_ORIGIN`, which defaults to `https://qingclaw.com`. Each catalog entry identifies an exact `@qinglion` package version at `https://npm.qingclaw.com/` and, when it opens a main panel, its `panelId`. That private registry answers only an account with an active professional licence (plan `pro`, unexpired, and still backed by its wallet subscription): the platform withholds the read grant from a free account, so the Host never obtains the short-lived registry token that reads a workbench's README or installs it through the native plugin manager. A free account still browses the catalog and sees its public preview images. A signed-in account without the licence sees Upgrade to Pro where Install would be; that action opens the Platform pricing section, which is separate from the account's credit top-up page, and the return re-reads the licence so the same card offers its installation or update once the licence is active. A refused README read or installation still reports that the professional plan is required. The token stays in the Host process. Once the plugin registers that `main` panel, users can open it directly. Installed panels appear in the sidebar automatically. The native sidebar provides the pin controls. With caching enabled, a previously verified directory from the same website can restore installed panels when the client is offline. Installing a new package requires the online directory.

Sign in with the invited QingClaw account and refresh the catalog. Cards and details label the test version. Other accounts keep the public listing if one exists. The Host sends credentials only to the matching platform origin and checks the online catalog before every installation or update. Test releases require an active Pro licence. Signing out or changing accounts clears previous listings without downgrading an installed test release. Only public releases are saved for offline use.

An installed and enabled plugin shows **Installed** on its card and detail page. If a newer version is available, use the update action to install it through the same registry. A disabled plugin shows **Disabled**. Changing the enable switch shows a spinner beside it. After you confirm removal, the uninstall button shows a spinner until removal finishes. Failed actions appear in a toast, and a failed directory read offers a retry in the catalog.

When a reserved QingClaw package name is installed from another source, select **Install official version** to switch the profile to the catalog release. The package manager checks the current source before replacement and keeps the previous local package files and workspace. Historical installations recorded as a registry version for a reserved name can update through the catalog. Use a distinct package name for a separately developed plugin.

The catalog checks the listed release's declared `engines.dsh` range against the running DSH version. When the client is below that range, update QingClaw first. The installed plugin remains available if its own version still supports the client. After a client upgrade, an incompatible installed plugin stays on disk. Its card offers an update when a newer listing supports the running client. If the listing also excludes that client, the card says to wait for a compatible release. Open its details to see the version requirements. When the directory lacks a declaration, the Host can read it from the same site's plugin index for the exact package, registry and version. The package manager checks the actual plugin at installation and activation.

With an active Pro licence, select **Update all** to update installed market plugins across tabs and search filters. The workbench checks the catalog again and skips local installations, incompatible releases and versions that have changed since you clicked. Disabled plugins stay disabled. The progress count includes completed requests. The summary lists failures and cancellations separately. **Retry failed** retries only the failed releases that are still eligible. Once the batch result is confirmed, the banner switches to **Update all** when the market finds another eligible release. You can leave the summary open.

The workbench downloads eligible updates in groups of up to four, then checks and installs each plugin separately. If a group download fails, each plugin can still download during its own installation. Set `downloadBatchSize` to a value from 1 to 16 in the Host configuration. A value of 1 disables advance downloads. If an interruption leaves the listed version on disk while the profile still points to an older archive, **Update all** includes the plugin again.

You can also select Install or Update on individual plugins. The Host processes requests in order and continues after a failure. You can cancel a queued plugin immediately, or cancel during preparation or installation. If the package manager has started writing files, the card shows Cancelling while it restores them. Once activation begins, let it finish. Each card and detail page shows the current stage. During desktop downloads, the card and update bar show bytes received and mean speed across overlapping package downloads. They show a byte total only when every response provides a length. Switching pages or reloading reconnects to the queue while the Host is running.

A plugin can register a `main` panel and a `sidebar.panellist` entry with the same ID for local use. Set `qingclaw.workbench.panelId` to that ID in `package.json`. The catalog supplies the sidebar entry when a listed plugin registers only the main panel. A plugin that supplies its own entry elsewhere can omit `panelId`.

Every listed release declares its catalog metadata in `qingclaw`: localized `name` and `description` tables, with Chinese `zh` required today, plus `workbench.icon` and at least two `workbench.previews` image paths for a workbench. Images ship inside the package tarball, for example `./assets/workbench/icon.svg`, so a creator never needs write access to the website; an icon or preview may be any image type the catalog serves, including SVG, PNG, WebP, and JPEG; approving the release copies those images into the website's configured object storage, and the catalog serves them from there. A listing request that omits a declared field or file is refused with the missing item named, and the catalog publishes that release's `iconUrl` and `previews` so the sidebar launcher and the detail page show them.

A release may also declare up to eight `qingclaw.links` to related resources, such as a video-account post. A link is either a bare URL, whose title and cover publishing reads from the page, or an object `{ "url", "title", "image" }` that supplies them from the package for pages that serve no readable preview. The product page shows a card per link that opens the original page.

Build the plugin, then open **Settings → Plugins → Add plugin** and enter the absolute path to the local package directory. Try the panel from the sidebar. Use the QingClaw publication skill to publish the package to the private npm registry. In Creator center, choose the published version under My plugins to request listing. Once approved, the release appears in the QingClaw plugin catalog. [Example plugin package](https://github.com/qinglion/dsh-media-desk)

Existing integrations can still call `getFeed(refresh)` for Feed v1 at `https://qingclaw.com/api/workbench-feed`. This API retains its validated last good feed if a refresh fails. Set `cacheFile` to an absolute owner-private path to retain it across restarts. `feedUrl` overrides the legacy feed URL. The catalog and feed share the `cacheTtlMs`, `fetchTimeoutMs`, and `maxResponseBytes` settings. `registry` names the private registry every catalog entry must match and defaults to `https://npm.qingclaw.com/`; point it at another deployment's registry only when that deployment also issues the read grants.

<a id="model-experience"></a>
## Model Experience

None, as browsing the catalog, setting aliases and inserting draft commands are local actions.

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

`listSkills(sessionId, manage)` returns `WorkbenchSkill` entries with canonical names, sources and availability. Management listings also include disabled files and mark eligible files as managed. `changeSkill` accepts a `SkillChange` containing import text or the listed name, path and activation state. The Host rechecks the target and returns a `SkillChangeResult` of `done`, `invalid`, `conflict` or `unavailable`.

The Host must provide `@deepseek-ai/dsh-app-boot` and `@deepseek-ai/dsh-plugin-market-index` as peers. The workbench reads the running client version and uses the same compatibility rules and index validation as the plugin manager and market.

Use `getWorkbenchCatalog(refresh)` for the directory. Keep the legacy `getFeed(refresh)` response compatible for integrations that display learning content. Submit a market installation or update through `startWorkbenchInstall`. The Host returns its request ID on admission. Clients follow the queue with `watchActiveInstalls()` and read a recent outcome through `getWorkbenchInstallResult(requestId)` when the request leaves the queue. `cancelWorkbenchInstall(requestId)` acts on that request alone. `getWorkbenchReadme(name, version, language)` reads the archive with the same token. The product's other Host plugins read the private registry through `registryAuthorization(registry)`, which returns the account's token without adding it to the Remote surface. The Host plugin manager uses the same short-lived grant when pnpm checks private dependencies during removal.
