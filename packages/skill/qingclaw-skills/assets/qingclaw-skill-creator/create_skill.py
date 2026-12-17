"""Create one new project skill using a UTF-8 Markdown body and no third-party modules."""

import argparse
import json
import os
from pathlib import Path
import re
import stat


def check_directory(path):
    """Reject redirects, including Windows junctions, before descending."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f"请使用普通项目目录，无法写入 {path}")
    return True


def create(name, description, source, reserved):
    if len(name) > 64 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name):
        raise ValueError("请使用 1 至 64 个小写字母、数字和分隔单词的连字符。")
    if name in reserved or name in {"office", "dsh-doc", "qingclaw-frontend-design", "qingclaw-skill-creator"} or re.fullmatch(
        r"con|prn|aux|nul|com[0-9]|lpt[0-9]", name
    ):
        raise ValueError("名称已保留，请改名。")
    if not description.strip() or len(description) > 1024 or len(description.splitlines()) != 1 or "\n" in description or "\r" in description:
        raise ValueError("请提供一行简短的触发说明。")
    if not source.is_file() or source.stat().st_size > 128 * 1024:
        raise ValueError("请提供不超过 128 KiB 的正文文件，长资料分开保存。")
    body = source.read_text(encoding="utf-8-sig").strip()
    if not body or body.startswith("---") or "\0" in body:
        raise ValueError("请提供不带 YAML 头的 Markdown 正文。")
    for base in (Path(".dsh"), Path(".agents")):
        skills = base / "skills"
        if check_directory(base) and check_directory(skills):
            if any(os.path.lexists(skills / candidate) for candidate in (name, name + ".md")):
                raise ValueError(f"技能已存在于 {skills}，请另取新名。")
    root = Path(".dsh/skills")
    for directory in (root.parent, root):
        directory.mkdir(exist_ok=True)
        check_directory(directory)
    target = root / name
    target.mkdir()
    path = target / "SKILL.md"
    # JSON strings are valid YAML scalars, including names like 'true' or '123'.
    text = f"---\nname: {json.dumps(name)}\ndescription: {json.dumps(description, ensure_ascii=False)}\n---\n\n{body}\n"
    with path.open("x", encoding="utf-8", newline="\n") as output:
        output.write(text)
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name")
    parser.add_argument("description")
    parser.add_argument("body", type=Path)
    parser.add_argument("--reserved", default="", help="Comma-separated skill names already in the session catalog.")
    args = parser.parse_args()
    try:
        print(create(args.name, args.description, args.body, args.reserved.split(",")))
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
