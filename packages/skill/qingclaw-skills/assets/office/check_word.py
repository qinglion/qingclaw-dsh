"""Read-only DOCX structure checks. No rendering, network requests or media extraction."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import posixpath
import re
import sys
from urllib.parse import unquote
from zipfile import ZipFile

from lxml import etree

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
MAIN = "word/document.xml"
STORY = re.compile(r"word/(?:document|header[0-9]*|footer[0-9]*|footnotes|endnotes|comments)\.xml")
TEXT = {W + tag for tag in ("t", "delText", "instrText", "delInstrText")}
MARKERS = {W + tag for tag in ("p", "tr", "tc", "tbl", "tab", "br", "cr", "drawing", "footnoteReference", "endnoteReference")}
MAX_XML = 32 * 1024 * 1024


def inspect(path):
    issues, counts, sections, signatures = [], Counter(), [], {}
    issue_count = 0

    def flag(reason, part, **details):
        nonlocal issue_count
        issue_count += 1
        if len(issues) < 20:
            issues.append(dict(reason=reason, part=part[:160], **details))

    with ZipFile(path) as archive:
        names = set(archive.namelist())
        if len(names) != len(archive.filelist) or len(names) > 20000:
            raise ValueError("Duplicate entries or too many package parts")
        if not {MAIN, "[Content_Types].xml", "_rels/.rels"} <= names:
            raise ValueError("Missing required DOCX parts")
        budget = 2 * MAX_XML

        def xml(name):
            nonlocal budget
            size = archive.getinfo(name).file_size
            if size > min(budget, MAX_XML):
                raise ValueError("XML inspection budget exceeded")
            budget -= size
            parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
            root = etree.fromstring(archive.read(name), parser)
            if root.getroottree().docinfo.doctype:
                raise ValueError("Unexpected DTD")
            return root

        types = xml("[Content_Types].xml")
        if not any(t.get("PartName") == "/" + MAIN for t in types):
            flag("missing_main_content_type", "[Content_Types].xml")
        links = {}
        for rel_path in sorted(n for n in names if n.endswith(".rels")):
            parent, base = posixpath.split(rel_path)
            owner = posixpath.join(posixpath.dirname(parent), base[:-5])
            rels = links[owner] = {}
            for rel in xml(rel_path).iter(REL + "Relationship"):
                key, target = rel.get("Id"), rel.get("Target", "")
                if not key or key in rels or not target:
                    flag("invalid_relationship", rel_path)
                    continue
                if rel.get("TargetMode") == "External":
                    rels[key] = None
                    continue
                target = unquote(target.split("#", 1)[0])
                dest = posixpath.normpath(posixpath.join(posixpath.dirname(owner), target)).lstrip("/")
                rels[key] = dest
                if dest not in names:
                    flag("missing_target", rel_path, id=key[:80])
        if MAIN not in links.get("", {}).values():
            flag("missing_document_link", "_rels/.rels")

        comment_ids, comment_refs = set(), set()
        referenced = set()
        for name in sorted(n for n in names if STORY.fullmatch(n)):
            root = xml(name)
            if name == MAIN and (root.tag != W + "document" or root.find(W + "body") is None):
                raise ValueError("Unsupported or missing Word body")
            # Ignore run boundaries and style markup. Keep paragraph and cell breaks in the digest.
            digest = sha256()
            for node in root.iter():
                tag = node.tag
                if tag in TEXT:
                    digest.update((node.text or "").encode())
                elif tag in MARKERS:
                    if tag == W + "tab" and node.getparent().tag != W + "r":
                        continue
                    digest.update(b"\0" + tag.split("}")[1].encode() + b"\0")
                    counts[tag.split("}")[1]] += 1
                elif name == MAIN and tag in (W + "headerReference", W + "footerReference"):
                    part = links.get(name, {}).get(node.get(R + "id"))
                    if part:
                        referenced.add(part)
                    else:
                        flag("invalid_section_reference", name)
                    digest.update(json.dumps([tag, node.get(W + "type"), part]).encode())
                elif name == MAIN and tag == W + "titlePg" and node.get(W + "val") not in ("0", "off", "false"):
                    digest.update(b"\0first_page\0")
                if tag in (W + "ins", W + "del", W + "moveFrom", W + "moveTo"):
                    counts["revisions"] += 1
                    if not node.get(W + "author") or node.get(W + "id") is None:
                        flag("revision_metadata", name)
                    if tag == W + "del" and node.find(".//" + W + "t") is not None:
                        flag("deleted_text_uses_t", name)
                elif tag == W + "comment":
                    comment_ids.add(node.get(W + "id"))
                elif tag == W + "commentReference":
                    comment_refs.add(node.get(W + "id"))
                elif tag == W + "sectPr" and name == MAIN:
                    digest.update(b"\0section\0")
                    size, margins = node.find(W + "pgSz"), node.find(W + "pgMar")
                    page = {}
                    for item, fields in [(size, ("w", "h")), (margins, ("left", "right", "top", "bottom", "gutter"))]:
                        if item is not None:
                            for field in fields:
                                if W + field in item.attrib:
                                    page[field] = int(item.get(W + field))
                    counts["sections"] += 1
                    if len(sections) < 10:
                        sections.append(page)
                    if ("w" in page and page["w"] <= sum(page.get(k, 0) for k in ("left", "right", "gutter"))) or (
                        "h" in page and page["h"] <= sum(abs(page.get(k, 0)) for k in ("top", "bottom"))
                    ):
                        flag("no_printable_area", name, section=counts["sections"])
                for attribute, value in node.attrib.items():
                    if attribute.startswith(R):
                        if value not in links.get(name, {}):
                            flag("missing_relationship", name, id=value[:80])
                        elif attribute in (R + "embed", R + "link"):
                            digest.update(json.dumps([attribute, links[name][value]]).encode())
            signatures[name] = digest.digest()
        for part in sorted(signatures):
            if part.startswith(("word/header", "word/footer")) and part not in referenced:
                flag("unreferenced_header_or_footer", part)
        counts["comments"] = len(comment_ids)
        if comment_refs != comment_ids or None in comment_ids:
            flag("comment_reference_mismatch", MAIN)
        # Compare ZIP metadata only. Images can be large, and their pixels are outside this check.
        for item in archive.filelist:
            if item.filename.startswith("word/media/") and not item.is_dir():
                signatures[item.filename] = (item.CRC, item.file_size)
                counts["media"] += 1
    return dict(counts=counts, sections_twips=sections, issue_count=issue_count, issues=issues), signatures


def check(path, original=None):
    report, after = inspect(path)
    if original is not None:
        _, before = inspect(original)
        changed = sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))
        report["changed_parts"] = [part[:160] for part in changed[:20]]
        report["changed_count"] = len(changed)
    report["status"] = "review" if report["issue_count"] or report.get("changed_count") else "ok"
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("document")
    parser.add_argument("--original", help="Compare with the source DOCX for formatting-only work")
    args = parser.parse_args()
    try:
        result = check(args.document, args.original)
    except Exception as exc:
        result = {"status": "incomplete", "error": str(exc)[:200]}
    print(json.dumps(result))
    sys.exit({"ok": 0, "review": 1, "incomplete": 2}[result["status"]])
