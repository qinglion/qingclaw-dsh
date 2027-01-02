---
description: "QingClaw plugin market review, listing approval, and account role management."
kind: "package-reference"
---

# QingClaw management

English | [中文](README.zh.md)

## Summary

Administrators open Plugin management from the QingClaw management account menu. All packages published to the QingClaw registry are visible, including versions without a listing request. Administrators can confirm a maintainer for legacy packages, review requested versions, delist a version and manage user roles.

Creators use their separate Creator center to request a listing for a version they maintain. Delisting a version removes it from the market and preserves the npm artifact.

## Table of Contents

- [Collaborators](#collaborators)
- [Tester access](#tester-access)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="collaborators"></a>
## Collaborators

Open **Collaborators** to grant or revoke publishing access for a creator or administrator. Confirming sends the package name, maintainer ID, selected account ID and action to QingClaw. A collaborator can publish new versions and submit them for review. The original maintainer keeps ownership.

<a id="tester-access"></a>
## Tester access

Choose **List for testers** when reviewing a new version. Search by name, email, phone number or account ID and select 1–500 accounts. Only testers see the new version. Other accounts keep the public release if one exists. Installation still requires an eligible plan. In **Audience**, edit the list or select **Everyone** and confirm to promote that same version. While both versions are listed, only the test version can be delisted. Older websites may warn that changing the audience affects all versions.

<a id="model-experience"></a>
## Model Experience

None, as account menu navigation does not construct model input.

#### KV Cache effect

None. Marketplace activity uses the account API.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Listings accept exact versions of packages in the QingClaw registry’s `@qinglion/` scope.

<a id="dev-note"></a>
### Dev Note

Client and Host suites cover the management tables, listing actions, role changes and the desktop transport against recorded account responses.
