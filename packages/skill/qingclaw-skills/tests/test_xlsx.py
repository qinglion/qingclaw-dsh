"""Run with the bundled Python. All workbooks are disposable synthetic fixtures."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from openpyxl import Workbook

SCRIPT = Path(__file__).resolve().parents[1] / "assets" / "office" / "verify.py"
N = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


class ExcelCheck(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)

    def workbook(self, name, rows, caches=None):
        path = self.directory / name
        book = Workbook()
        sheet = book.active
        sheet.title = "金额 明细"
        for row in rows:
            sheet.append(row)
        book.save(path)
        if caches:
            # Simulate a recalculated file from a producer with a stale dimension hint.
            with ZipFile(path) as archive:
                parts = {entry: archive.read(entry) for entry in archive.namelist()}
            part = "xl/worksheets/sheet1.xml"
            tree = ET.fromstring(parts[part])
            tree.find(N + "dimension").set("ref", "A1:A1")
            for address, (kind, cache) in caches.items():
                cell = tree.find(f".//{N}c[@r='{address}']")
                cell.set("t", kind)
                cell.find(N + "v").text = cache
            parts[part] = ET.tostring(tree)
            with ZipFile(path, "w") as archive:
                for entry, data in parts.items():
                    archive.writestr(entry, data)
        return path

    def check(self, code, *args):
        proc = subprocess.run([sys.executable, "-I", "-B", SCRIPT, *args],
                              capture_output=True, timeout=20)
        self.assertEqual(proc.returncode, code, (proc.stdout, proc.stderr))
        return json.loads(proc.stdout)

    def test_decimal_total_and_unchanged_bytes(self):
        path = self.workbook("账本.xlsx", [[0.1], [0.2], ["=SUM(A1:A2)"]], {"A3": ("n", "0.3")})
        before = path.read_bytes()
        report = self.check(0, path, "--sum", "金额 明细", "A1:A2", "A3")
        self.assertEqual(report["sum"]["status"], "match")
        self.assertEqual(report["total_formulas"], 1)
        self.assertEqual(before, path.read_bytes())

    def test_valid_formula_skips_last_item(self):
        path = self.workbook("错算.xlsx", [[1000], [2000], [3000], ["=SUM(A1:A2)"]],
                             {"A4": ("n", "3000")})
        report = self.check(1, path, "--sum", "金额 明细", "A1:A3", "A4")
        self.assertEqual(report["total_errors"], 0)
        self.assertEqual(report["sum"], {"status": "mismatch", "rows": 3,
                                         "actual": "3000", "expected": "6000"})

    def test_existing_new_and_uncached(self):
        rows = [["=1/0", "=1/0", "=2+2"]]
        old = self.workbook("原.xlsx", rows, {"A1": ("e", "#DIV/0!"), "B1": ("e", "#NAME?")})
        new = self.workbook("新.xlsx", rows, {"A1": ("e", "#DIV/0!"), "B1": ("e", "#DIV/0!")})
        report = self.check(1, new, "--original", old)
        self.assertEqual(report["total_errors"], 2)
        self.assertEqual(report["not_computed"], 1)
        self.assertEqual(report["also_in_original"], 2)
        self.assertEqual([r["also_in_original"] for r in report["locations"]], [True, False, True])

    def test_blanks_text_bool_and_formulas_do_not_count_as_inputs(self):
        path = self.workbook("混合.xlsx", [[3], [], ["10"], [True], ["=0"], [3]], {"A5": ("n", "0")})
        report = self.check(1, path, "--sum", "金额 明细", "A1:A5", "A6")
        self.assertEqual(report["sum"]["status"], "unverified")
        self.assertEqual(report["sum"]["unverified_rows"], 4)

    def test_reject_invalid_selections_and_missing_target(self):
        path = self.workbook("范围.xlsx", [[3]])
        for args in [("缺表", "A1:A2", "A3"), ("金额 明细", "A1:B2", "A3"),
                     ("金额 明细", "A1:A2", "A1"), ("金额 明细", "A1:A1048577", "B2")]:
            with self.subTest(args=args):
                self.assertEqual(self.check(2, path, "--sum", *args)["status"], "incomplete")
        report = self.check(1, path, "--sum", "金额 明细", "A1:A1", "A2")
        self.assertEqual(report["sum"]["status"], "unverified")

    def test_capped_locations_include_hidden_sheets(self):
        path = self.directory / "隐藏.xlsx"
        book = Workbook()
        hidden = book.create_sheet("隐藏")
        hidden.sheet_state = "hidden"
        for _ in range(54):
            hidden.append(["#REF!"])
        book.save(path)
        report = self.check(1, path)
        self.assertEqual(report["counts"], {"#REF!": 54})
        self.assertEqual(len(report["locations"]), 50)
        self.assertEqual(report["locations_truncated"], 4)
        self.assertEqual(report["locations"][0]["sheet"], "隐藏")

    def test_sparse_workbook_over_budget_does_not_report_success(self):
        path = self.directory / "稀疏.xlsx"
        book = Workbook()
        for row in range(1, 124):
            book.active.cell(row=row, column=16384, value=row)
        book.save(path)
        report = self.check(2, path)
        self.assertEqual(report["status"], "incomplete")
        self.assertIn("cell slots", report["error"])

    def test_incomplete_files_do_not_pass(self):
        path = self.directory / "坏文件.xlsx"
        path.write_bytes(b"invalid")
        self.assertEqual(self.check(2, path)["status"], "incomplete")

    def test_missing_hidden_sheet_rejects_an_otherwise_matching_total(self):
        path = self.directory / "明细.xlsx"
        broken = self.directory / "缺页.xlsx"
        book = Workbook()
        book.active.title = "流水"
        book.active.append([100])
        book.active.append([100])
        hidden = book.create_sheet("隐藏")
        hidden.sheet_state = "hidden"
        hidden["A1"] = "#DIV/0!"
        book.save(path)
        with ZipFile(path) as source, ZipFile(broken, "w") as output:
            for part in source.namelist():
                if part != "xl/worksheets/sheet2.xml":
                    output.writestr(part, source.read(part))
        checks = ("--sum", "流水", "A1:A1", "A2")
        self.assertEqual(self.check(1, path, *checks)["sum"]["status"], "match")
        for args in ((broken, "--original", path), (path, "--original", broken)):
            result = self.check(2, *args, *checks)
            self.assertEqual(result["status"], "incomplete")
            self.assertIn("missing or unreadable sheets", result["error"])


if __name__ == "__main__":
    unittest.main()
