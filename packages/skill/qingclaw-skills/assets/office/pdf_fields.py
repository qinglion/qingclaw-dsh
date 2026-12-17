"""Inspect AcroForm metadata or fill a new PDF and verify field values locally."""

import argparse
import json
import shutil
import sys
from pathlib import Path
from tempfile import SpooledTemporaryFile

from pypdf import PdfReader, PdfWriter
from pypdf.constants import FieldDictionaryAttributes
from pypdf.errors import PyPdfError

Flags = FieldDictionaryAttributes.FfBits


def widget_pages(reader):
    # Annotations may omit /P, including in files with blank pages.
    pages = {}
    for number, page in enumerate(reader.pages, 1):
        for ref in page.annotations or ():
            widget = ref.get_object()
            if widget.get("/Subtype") != "/Widget":
                continue
            field = widget if "/T" in widget else widget.get("/Parent")
            if field is not None:
                pages.setdefault(field.get_object().indirect_reference, set()).add(number)
    return pages


def describe(field, pages):
    obj = field.indirect_reference.get_object()
    kind = obj.get_inherited("/FT")
    flags = obj.get_inherited("/Ff", 0)
    info = {"type": kind, "pages": pages, "writable": False}
    if not pages or flags & Flags.ReadOnly:
        return info
    if kind == "/Tx" and not flags & (Flags.Password | Flags.FileSelect):
        info["max_length"] = obj.get_inherited("/MaxLen")
        info["multiline"] = bool(flags & Flags.Multiline)
        info["writable"] = True
    elif (kind == "/Btn" and not flags & Flags.Pushbutton) or (kind == "/Ch" and not flags & Flags.MultiSelect):
        choices = field.get("/_States_", [])
        # Display/export pairs need custom appearance handling.
        if choices and all(isinstance(choice, str) for choice in choices):
            info.update(choices=choices, writable=True)
    return info


def unique_map(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError("填写数据中有重复字段名。")
    return dict(pairs)


def checked_values(path, fields):
    values = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_map)
    if not isinstance(values, dict) or not values:
        raise ValueError("请提供非空 JSON 对象，字段名和值均用字符串。")
    for name, value in values.items():
        info = fields.get(name)
        if not info or not info["writable"] or not isinstance(value, str):
            raise ValueError(f"字段不存在、不可填写或值不是字符串 {name!r}")
        if "choices" in info and value not in info["choices"]:
            raise ValueError(f"请使用清单中的选项 {name!r}")
        if info.get("max_length") is not None and len(value) > info["max_length"]:
            raise ValueError(f"内容超过字段长度 {name!r}")
        if not info.get("multiline") and ("\r" in value or "\n" in value):
            raise ValueError(f"字段不支持多行 {name!r}")
    return values


def fill(reader, original, values, output):
    if output.suffix.lower() != ".pdf":
        raise ValueError("请使用新的 .pdf 输出路径。")
    writer = PdfWriter(clone_from=reader)
    writer.update_page_form_field_values(None, values, auto_regenerate=False)
    expected = {name: field.get("/V") for name, field in original.items()}
    expected.update(values)
    with SpooledTemporaryFile(max_size=8 * 1024 * 1024) as temporary:
        writer.write(temporary)
        temporary.seek(0)
        saved = PdfReader(temporary)
        actual = {name: field.get("/V") for name, field in (saved.get_fields() or {}).items()}
        if len(saved.pages) != len(reader.pages) or actual != expected:
            raise ValueError("回读时页数或字段值有差异，未生成副本。")
        temporary.seek(0)
        with output.open("xb") as destination:
            try:
                shutil.copyfileobj(temporary, destination)
                destination.flush()
            except OSError:
                destination.close()
                output.unlink(missing_ok=True)
                raise
    return {"output": str(output), "verified_values": len(values), "visual_check_required": True}


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("inspect").add_argument("input", type=Path)
    edit = actions.add_parser("fill")
    for name in ("input", "values", "output"):
        edit.add_argument(name, type=Path)
    args = parser.parse_args()
    with args.input.open("rb") as source:
        reader = PdfReader(source)
        if reader.is_encrypted:
            raise ValueError("不支持加密文件，请使用经授权的未加密副本。")
        form = reader.root_object.get("/AcroForm")
        if form and "/XFA" in form.get_object():
            raise ValueError("不支持 XFA 动态表单。")
        original = reader.get_fields() or {}
        if "/Perms" in reader.root_object or any(f.get("/FT") == "/Sig" and f.get("/V") for f in original.values()):
            raise ValueError("文档已有签名或权限限制，请使用未签名的空白表单。")
        pages = widget_pages(reader)
        fields = {name: describe(field, sorted(pages.get(field.indirect_reference, ())))
                  for name, field in original.items()}
        if args.action == "inspect":
            return {"pages": len(reader.pages), "fields": fields}
        return fill(reader, original, checked_values(args.values, fields), args.output)


if __name__ == "__main__":
    try:
        print(json.dumps(run()))
    except FileExistsError:
        sys.exit("输出文件已存在，请另选新路径。")
    except (OSError, PyPdfError, ValueError) as error:
        sys.exit(str(error))
