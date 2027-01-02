---
description: "QingClaw's bundled Office, frontend design and skill creation workflows, with integrity checks and local helpers."
kind: "package-reference"
---

# @qinglion/dsh-qingclaw-skills

English | [中文](README.zh.md)

## Summary

The QingClaw distribution mounts one [DSH Office provider](../skill-office/README.md) with guides for Word, Excel, PowerPoint and PDF. Two separate skills cover frontend design and project skill creation. The package ships its instructions and scripts with the application. Starting the host requires no downloads and leaves user skill directories untouched.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

QingClaw lists skills that the current Session allows users to invoke. Choosing **Create skill** appends the built-in creator command and a prompt to the current draft. Send the message for help creating a skill under `.dsh/skills/` in the current project.

Personal skills on this device live under `$DSH_HOME/skills/`. Keep skills with companion scripts and resources together in their original folders. Disabling adds a `.qingclaw-disabled` suffix and enabling restores the filename. After a user requests deletion in **My skills** and confirms, the Host deletes only the selected instruction file. Companion files remain in place.

In a working session, describe the task or invoke a skill directly.

| Invocation | Example |
|---|---|
| `/office` | Check whether the total includes the last transaction. Inspect a deck for an old project name or fill a PDF form in a copy. |
| `/qingclaw-frontend-design` | Design a responsive report with a working filter. |
| `/qingclaw-skill-creator` | Turn meeting notes into a reusable project workflow and test its triggers. |

Read Word files by their original path with `read`. Extract ordinary PDF text with `parse_document` and follow its local or paid cloud OCR policy. Use the host's document tools for rendering, conversion and recalculation.

Use `check_word.py` for optional DOCX checks of internal links, revision markup and section dimensions. For formatting-only changes, add `--original source.docx` to compare text, table boundaries, header and footer references, and media metadata. These checks skip rendering and image pixels. They cannot establish actual page breaks, overlap or every style. XML exceeding 32 MiB per part or 64 MiB per document returns `incomplete`.

<a id="understand-the-implementation"></a>
## Understand the implementation

The [distribution](../../bundle/qingclaw/README.md) replaces the standalone Office mount. Its `qingclaw-skills` entry inherits the Python selection and calls the original provider with a local `assetRoot`. A missing or changed Office resource at startup selects the original assets. An explicit absolute `assetRoot` overrides this selection. Listing `office` under `disabledSkills` disables the enhancement. Listing either authoring skill omits that skill. Project and personal skills keep their registry priority.

Review [upstream revisions and licenses](assets/UPSTREAM.json) before adapting new resources. The guides adapt Anthropic's skills under Apache 2.0. The local helpers use the existing Python environment. After reviewing changes, run `node scripts/index-assets.mjs` here and check the generated catalog. Run `python -I -B -m unittest discover -s tests` with the Desktop interpreter for the helper tests.

<a id="further-exploration"></a>
## Further Exploration

- [Skill discovery and precedence](../skill/README.md)
- [Document operations](../../document/tool-document/README.md)

-----

<a id="model-experience"></a>
## Model Experience

### Skill catalog and Office resources

#### What the model sees

The catalog advertises three summaries. Loading `office` supplies a short routing guide and activates document tools on the next step. The model can read `docx.md`, `xlsx.md`, `pptx.md` or `pdf.md` relative to the skill directory for a specialized task.

#### Token effect

Only the selected instructions and requested reference files enter the conversation. A specialized task can require another read. A simple Word read uses the existing Markdown preview.

#### KV Cache effect

Loading a skill appends its instructions to history. Activation changes the native tool list or PTC bindings. Disabling a skill changes the next catalog update.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Saved spreadsheet results can be stale. The optional independent total checks a single column of numeric constants.
- Slide inspection cannot verify text within images. PDF field checks require a separate visual review of filled pages.
- A missing or changed authoring resource hides that skill after a failed load until the plugin reloads.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep helper files outside the Electron archive so Python can read the physical paths in the skill instructions.

</details>
