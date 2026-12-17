"""Read-only, paginated inspection of PowerPoint packages.

Adapted from Anthropic skills/pptx/scripts/slide_text.py (c82f95bc9d46).
QingClaw reads selected XML parts directly and adds bounded residue checks.
"""

import argparse
import json
import posixpath
import re
import sys
import zlib
from urllib.parse import unquote
from zipfile import BadZipFile, ZipFile

from lxml import etree

NS = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}
RID = "{" + NS["r"] + "}id"
PLACEHOLDER = re.compile(
    r"\b(?:x{3,}|lorem|ipsum|todo|tbd)\b|\[insert|click to (?:add|edit)|"
    r"待(?:补充|填写|替换|完善)|(?:单击|点击)(?:此处)?(?:输入|添加|编辑)|占位符|示例客户",
    re.IGNORECASE,
)
MAX_PART = 4 * 1024 * 1024
MAX_TOTAL = 32 * 1024 * 1024
MAX_OUTPUT = 16_000


class Parts:
    def __init__(self, archive):
        self.archive = archive
        self.remaining = MAX_TOTAL
        self.count = 0
        names = archive.namelist()
        if len(names) > 30_000 or len(names) != len(set(names)):
            raise ValueError("压缩包条目过多或重名")

    def xml(self, name):
        info = self.archive.getinfo(name)
        self.count += 1
        if self.count > 512 or info.file_size > min(self.remaining, MAX_PART):
            raise ValueError("XML 超出读取预算，请减少每批页数或拆分演示文稿")
        self.remaining -= info.file_size
        parser = etree.XMLParser(load_dtd=False, resolve_entities=False, no_network=True)
        root = etree.fromstring(self.archive.read(info), parser)
        if root.getroottree().docinfo.doctype:
            raise ValueError("不支持包含 DTD 的 XML")
        return root

    def links(self, source):
        folder, filename = posixpath.split(source)
        rels = posixpath.join(folder, "_rels", filename + ".rels")
        if rels not in self.archive.NameToInfo:
            return {}
        links = {}
        for rel in self.xml(rels).findall("{*}Relationship"):
            kind = rel.attrib["Type"].rsplit("/", 1)[-1]
            target = None
            if rel.get("TargetMode", "Internal") == "Internal":
                path = posixpath.join(folder, unquote(rel.attrib["Target"]))
                target = posixpath.normpath(path).lstrip("/")
            if rel.attrib["Id"] in links:
                raise ValueError("重复的部件引用 ID")
            links[rel.attrib["Id"]] = (kind, target)
        return links

    def slide_paths(self):
        source = "ppt/presentation.xml"
        links = self.links(source)
        root = self.xml(source)
        if root.tag != "{" + NS["p"] + "}presentation":
            raise ValueError("不支持此演示文稿结构")
        for slide in root.iterfind("p:sldIdLst/p:sldId", NS):
            kind, part = links[slide.attrib[RID]]
            if kind != "slide" or not part:
                raise ValueError("幻灯片引用异常")
            yield part


def paragraphs(root):
    for paragraph in root.iterfind(".//a:p", NS):
        text = "".join(node.text or "" for node in paragraph.iterfind(".//a:t", NS))
        if text.strip():
            yield text.strip()


def slide_text(root):
    for shape in root.iterfind(".//p:sp", NS):
        text = "\n".join(paragraphs(shape))
        if text:
            yield text
        elif shape.find("p:nvSpPr/p:nvPr/p:ph", NS) is not None:
            yield "[空占位符]"
    for row in root.iterfind(".//a:tbl/a:tr", NS):
        yield " | ".join(" ".join(paragraphs(cell)) for cell in row.iterfind("a:tc", NS))
    for picture in root.iterfind(".//p:pic/p:nvPicPr/p:cNvPr", NS):
        yield "[图片] " + " ".join(picture.get(key, "") for key in ("name", "title", "descr")).strip()


def chart_text(root):
    yield from paragraphs(root)
    for series in root.iterfind(".//c:ser", NS):
        yield "[系列]"
        for field in ("tx", "cat", "val", "xVal", "yVal", "bubbleSize"):
            values = [node.text or "" for node in series.iterfind(f"c:{field}//c:v", NS)]
            if values:
                yield field + " " + " | ".join(values)


def inspect_slide(parts, path, number, terms, offset, budget):
    root = parts.xml(path)
    if root.tag != "{" + NS["p"] + "}sld":
        raise ValueError("幻灯片内容无效")
    links = parts.links(path)
    sections = {"slide": "\n".join(slide_text(root))}
    warnings = []
    if any(target and target not in parts.archive.NameToInfo for _, target in links.values()):
        warnings.append("幻灯片引用的内部部件缺失")
    for i, chart in enumerate(root.iterfind(".//c:chart", NS), 1):
        kind, target = links[chart.attrib[RID]]
        if kind != "chart" or not target:
            warnings.append("未读取外部或异常图表")
            continue
        chart_root = parts.xml(target)
        data = "\n".join(chart_text(chart_root))
        if chart_root.find(".//c:val//c:v", NS) is None and chart_root.find(".//c:yVal//c:v", NS) is None:
            warnings.append("图表缺少数值缓存，需核对源数据")
        sections[f"chart{i}"] = data or "[无图表缓存]"
    for kind, target in links.values():
        if kind == "notesSlide" and target:
            sections["notes"] = "\n".join(paragraphs(parts.xml(target)))
        if kind in {"chartEx", "diagramData", "comments"} or not target:
            warnings.append("扩展图表、图示、批注或外部引用需另查")

    # Search every section before shortening the preview. A match may be past the cut.
    matches = {}
    placeholders = []
    for section, content in sections.items():
        folded = content.casefold()
        found = [term for term in terms if term.casefold() in folded]
        if found:
            matches[section] = found
        if PLACEHOLDER.search(content):
            placeholders.append(section)
    full = "\n".join(f"[{key}]\n{value}" for key, value in sections.items())
    return {
        "page": number,
        "hidden": root.get("show", "1") in {"0", "false", "off"},
        "matches": matches,
        "placeholders": placeholders,
        "warnings": sorted(set(warnings)),
        "text": full[offset:offset + budget],
        "next_offset": offset + budget if len(full) > offset + budget else None,
    }


def inspect(path, start=1, limit=10, terms=(), offset=0):
    if not (start >= 1 and 1 <= limit <= 20 and offset >= 0):
        raise ValueError("起始页至少为 1，每批 1 至 20 页，偏移量不能为负")
    if offset and limit != 1:
        raise ValueError("读取续文时请指定 --limit 1")
    if len(terms) > 8 or any(not term.strip() or len(term) > 100 for term in terms):
        raise ValueError("最多指定 8 个非空查找词，每个不超过 100 字")
    with ZipFile(path) as archive:
        parts = Parts(archive)
        paths = list(parts.slide_paths())
        if start > max(1, len(paths)):
            raise ValueError("起始页超过文稿页数")
        batch = paths[start - 1:start - 1 + limit]
        slides = [
            inspect_slide(parts, part, page, terms, offset, MAX_OUTPUT // len(batch))
            for page, part in enumerate(batch, start)
        ]
        next_page = start + limit if start + limit <= len(paths) else None
        return {"total": len(paths), "slides": slides, "next_page": next_page}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path")
    parser.add_argument("--start", type=int, default=1)
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--find", action="append", default=[])
    args = parser.parse_args()
    try:
        result = inspect(args.path, args.start, args.limit, args.find, args.offset)
    except (OSError, ValueError, BadZipFile, EOFError, KeyError, RuntimeError, etree.XMLSyntaxError, zlib.error) as error:
        parser.exit(2, f"未完成检查，请确认文件完整、未加密且为 PowerPoint Open XML 格式。{str(error)[:180]}\n")
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
