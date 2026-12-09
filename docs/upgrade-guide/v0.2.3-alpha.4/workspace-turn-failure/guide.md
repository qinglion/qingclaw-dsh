---
kind: upgrade-guide
description: "Turn failures for unavailable workspaces carry a specific error code."
---

# Unavailable workspace turn failures

English | [中文](guide.zh.md)

## Change

New `turn/end` failure events for an unavailable workspace carry `WORKING_DIRECTORY_UNAVAILABLE`. Earlier events recorded this condition as `UNKNOWN`.

## Migration

Readers that group turn failures can recognize `WORKING_DIRECTORY_UNAVAILABLE` as an unavailable workspace and continue handling `UNKNOWN` for earlier logs. To verify the classification, send a message in a session whose original and current workspace paths are unavailable and inspect the resulting `turn/end` failure.
