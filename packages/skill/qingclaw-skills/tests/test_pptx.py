"""Exercise the bundled inspection CLI against real, independently generated decks."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

SCRIPT = Path(__file__).resolve().parents[1] / "assets" / "office" / "inspect_slides.py"


class SlideInspection(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.deck = Path(scratch.name) / "客户 汇报.pptx"

    def inspect(self, *args, expected=0):
        result = subprocess.run(
            [sys.executable, "-I", "-B", str(SCRIPT), str(self.deck), *args],
            capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, expected, result.stderr)
        if expected:
            self.assertNotIn(b"Traceback", result.stderr)
            return result.stderr
        return json.loads(result.stdout)

    def test_template_residue_in_hidden_slide_chart_table_and_notes(self):
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[5])
        slide._element.set("show", "0")
        title = slide.shapes.title.text_frame.paragraphs[0]
        title.add_run().text = "甲方"
        title.add_run().text = "科技"
        slide.notes_slide.notes_text_frame.text = "TODO 甲方科技的备注"
        table = slide.shapes.add_table(1, 2, Inches(1), Inches(2), Inches(6), Inches(1)).table
        table.cell(0, 0).text = "计划"
        table.cell(0, 1).text = "待补充"
        data = CategoryChartData()
        data.categories = ("一月", "二月")
        data.add_series("甲方科技", (100, 120))
        slide.shapes.add_chart(
            XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(3), Inches(6), Inches(3), data,
        )
        presentation.slides.add_slide(presentation.slide_layouts[0])
        # Presentation order differs from the numeric filenames.
        ids = presentation.slides._sldIdLst
        ids.insert(0, ids[1])
        presentation.save(self.deck)
        original = self.deck.read_bytes()
        first = self.inspect("--limit", "1")
        self.assertEqual(first["total"], 2)
        self.assertEqual(first["next_page"], 2)
        self.assertFalse(first["slides"][0]["hidden"])
        self.assertEqual(first["slides"][0]["placeholders"], ["slide"])
        second = self.inspect("--start", "2", "--find", "甲方科技", "--find", "乙方")
        self.assertIsNone(second["next_page"])
        page = second["slides"][0]
        self.assertEqual(page["page"], 2)
        self.assertTrue(page["hidden"])
        self.assertEqual(page["matches"], {part: ["甲方科技"] for part in ("slide", "notes", "chart1")})
        self.assertEqual(page["placeholders"], ["slide", "notes"])
        self.assertIn("计划 | 待补充", page["text"])
        self.assertIn("一月 | 二月", page["text"])
        self.assertIn("100 | 120", page["text"])
        self.assertEqual(self.deck.read_bytes(), original)

    def test_match_beyond_preview_can_be_read_by_offset(self):
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[5])
        slide.shapes.title.text = "文" * 18_000 + "ClientABC"
        presentation.save(self.deck)
        page = self.inspect("--find", "clientabc")["slides"][0]
        self.assertEqual(page["matches"], {"slide": ["clientabc"]})
        self.assertNotIn("ClientABC", page["text"])
        tail = self.inspect("--limit", "1", "--offset", str(page["next_offset"]))["slides"][0]
        self.assertIn("ClientABC", tail["text"])
        self.assertIsNone(tail["next_offset"])

    def test_template_and_missing_layout(self):
        presentation = Presentation()
        presentation.slides.add_slide(presentation.slide_layouts[5]).shapes.title.text = "模板名称"
        presentation.save(self.deck)
        source = self.deck
        self.deck = source.with_suffix(".potx")
        with ZipFile(source) as original, ZipFile(self.deck, "w") as output:
            for name in original.namelist():
                if name.startswith("ppt/slideLayouts/"):
                    continue
                data = original.read(name)
                if name == "[Content_Types].xml":
                    data = data.replace(b"presentation.main+xml", b"template.main+xml")
                output.writestr(name, data)
        page = self.inspect()["slides"][0]
        self.assertIn("模板名称", page["text"])
        self.assertIn("幻灯片引用的内部部件缺失", page["warnings"])

    def test_invalid_archive_and_unsafe_xml_fail_closed(self):
        self.deck.write_bytes(b"not a PowerPoint file")
        self.inspect(expected=2)
        for xml in [b'<!DOCTYPE fake><fake/>', b"x" * (4 * 1024 * 1024 + 1)]:
            with ZipFile(self.deck, "w", ZIP_DEFLATED) as archive:
                archive.writestr("ppt/presentation.xml", xml)
            self.inspect(expected=2)

    def test_external_targets_are_never_followed(self):
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[5])
        run = slide.shapes.title.text_frame.paragraphs[0].add_run()
        run.text = "参考链接"
        run.hyperlink.address = "https://example.invalid/"
        presentation.save(self.deck)
        page = self.inspect()["slides"][0]
        self.assertTrue(page["warnings"])
        self.assertIn("参考链接", page["text"])
        self.assertNotIn("example.invalid", page["text"])


if __name__ == "__main__":
    unittest.main()
