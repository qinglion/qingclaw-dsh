"""Read-only check of saved Excel caches and an optional independent column total."""

import argparse
import json
import re
import sys
from collections import Counter
from contextlib import contextmanager
from decimal import Decimal, localcontext
from pathlib import Path
from zipfile import ZipFile

from openpyxl.reader.excel import ExcelReader
from openpyxl.utils import coordinate_to_tuple

MAX_LOCATIONS = 50


def position(address):
    if not re.fullmatch(r"[A-Za-z]{1,3}[1-9][0-9]{0,6}", address):
        raise ValueError("Expected an Excel cell address such as B2")
    row, col = coordinate_to_tuple(address.upper())
    if row > 1048576 or col > 16384:
        raise ValueError("Address outside Excel grid")
    return row, col


class SumCheck:
    def __init__(self, sheet, detail, target):
        start, sep, stop = detail.partition(":")
        self.first, self.column = position(start)
        self.last, end_column = position(stop)
        self.target = position(target)
        if not sep or self.first > self.last or self.column != end_column:
            raise ValueError("Expected an ascending single-column range")
        if self.includes(*self.target):
            raise ValueError("Total cell must be outside the detail range")
        self.sheet = sheet
        self.expected = Decimal(0)
        self.count = 0
        self.actual = None

    def includes(self, row, column):
        return self.column == column and self.first <= row <= self.last

    def observe(self, raw, cached):
        if type(cached) not in (int, float):
            return
        if (raw.row, raw.column) != self.target and not self.includes(raw.row, raw.column):
            return
        value = Decimal(str(cached))
        if not value.is_finite() or value.adjusted() > 308:
            raise ValueError("Number outside Excel range")
        if (raw.row, raw.column) == self.target:
            self.actual = value
        elif raw.data_type == "n":
            self.expected += value
            self.count += 1

    def result(self):
        missing = self.last - self.first + 1 - self.count
        if missing or self.actual is None:
            return {"status": "unverified", "unverified_rows": missing,
                    "target_missing_or_non_numeric": self.actual is None}
        return {"status": "match" if self.actual == self.expected else "mismatch",
                "rows": self.count, "expected": str(self.expected), "actual": str(self.actual)}


@contextmanager
def checked_workbook(path, data_only):
    reader = ExcelReader(path, read_only=True, data_only=data_only, keep_links=False)
    with reader.archive:
        reader.read()
        # openpyxl skips missing sheet parts, even when other sheets cache their values.
        if reader.wb.sheetnames != [sheet.name for sheet in reader.parser.sheets]:
            raise ValueError("Workbook references missing or unreadable sheets")
        yield reader.wb


def scan(path, check=None):
    with ZipFile(path) as archive:
        entries = archive.infolist()
        if len(entries) > 10000 or sum(item.file_size for item in entries
                                       if item.filename.endswith((".xml", ".rels"))) > 128 * 1024**2:
            raise ValueError("Workbook exceeds scan budget")
    formulas = visited = 0
    issues = {}
    with checked_workbook(path, data_only=False) as raw, checked_workbook(path, data_only=True) as values:
        if not raw.worksheets or len(raw.worksheets) > 128:
            raise ValueError("Expected 1 to 128 worksheets")
        if check and check.sheet not in [s.title for s in raw.worksheets]:
            raise ValueError("Worksheet for sum check not found")
        for sheet in raw.worksheets:
            cached = values[sheet.title]
            # Exporters sometimes mark a populated sheet as A1:A1.
            sheet.reset_dimensions()
            cached.reset_dimensions()
            for row, results in zip(sheet.rows, cached.rows, strict=True):
                visited += max(1, len(row))
                if visited > 2_000_000:
                    raise ValueError("Worksheet scan exceeds two million cell slots")
                for cell, result in zip(row, results, strict=True):
                    formula = cell.data_type == "f"
                    formulas += formula
                    if check and sheet.title == check.sheet and cell.value is not None:
                        check.observe(cell, result.value)
                    if result.data_type == "e":
                        reason = str(result.value)[:64]
                    elif formula and result.value is None:
                        reason = "not_computed"
                    else:
                        continue
                    if len(issues) >= 10000:
                        raise ValueError("More than 10000 problems; inspection incomplete")
                    issues[sheet.title, cell.coordinate] = reason
    return formulas, issues


def verify(path, original, sum_args):
    check = SumCheck(*sum_args) if sum_args else None
    before = scan(original)[1] if original else {}
    with localcontext() as context:
        context.prec = 660  # Enough to sum Excel doubles across their exponent range.
        formulas, issues = scan(path, check)
    counts = Counter(issues.values())
    report = {"total_formulas": formulas, "total_errors": len(issues) - counts["not_computed"],
              "not_computed": counts["not_computed"], "counts": counts,
              "locations": [], "locations_truncated": max(0, len(issues) - MAX_LOCATIONS)}
    if original:
        report["also_in_original"] = sum(before.get(key) == reason for key, reason in issues.items())
    for key, reason in list(issues.items())[:MAX_LOCATIONS]:
        entry = {"sheet": key[0], "cell": key[1], "reason": reason}
        if original:
            entry["also_in_original"] = before.get(key) == reason
        report["locations"].append(entry)
    if check:
        report["sum"] = check.result()
    report["status"] = "review" if issues or (check and report["sum"]["status"] != "match") else "ok"
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--original", type=Path)
    parser.add_argument("--sum", nargs=3, metavar=("SHEET", "DETAIL", "TOTAL"))
    args = parser.parse_args()
    try:
        result = verify(args.workbook, args.original, args.sum)
        output = (json.dumps(result, ensure_ascii=False) + "\n").encode()
        if len(output) > 65536:
            raise ValueError("Report exceeds output budget")
    except Exception as exc:
        print(json.dumps({"status": "incomplete", "error": str(exc)[:200]}))
        raise SystemExit(2)
    sys.stdout.buffer.write(output)
    raise SystemExit(0 if result["status"] == "ok" else 1)
