"""Exercise Word verification on synthetic DOCX originals and deliberately damaged copies."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from docx import Document
from docx.shared import Mm
from lxml import etree

SCRIPT = Path(__file__).resolve().parents[1] / "assets" / "office" / "check_word.py"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MAIN = "word/document.xml"


class WordCheck(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "样稿.docx"
        self.output = Path(temp.name) / "交付副本.docx"
        doc = Document()
        doc.sections[0].header.paragraphs[0].text = "案号 001"
        doc.sections[0].footer.paragraphs[0].text = "签署页"
        doc.add_heading("付款约定", level=1)
        doc.add_paragraph("分期付款")
        table = doc.add_table(rows=2, cols=2)
        table.cell(0, 0).text, table.cell(0, 1).text = "首款", "1000"
        table.cell(1, 0).text, table.cell(1, 1).text = "尾款", "2000"
        doc.save(self.source)

    def run_check(self, code, compare=True):
        before = self.output.read_bytes()
        cmd = [sys.executable, "-I", "-B", str(SCRIPT), str(self.output)]
        if compare:
            cmd += ["--original", str(self.source)]
        result = subprocess.run(cmd, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, code, result.stderr or result.stdout)
        self.assertEqual(before, self.output.read_bytes())
        self.assertEqual({p.name for p in self.output.parent.iterdir()}, {self.source.name, self.output.name})
        return json.loads(result.stdout)

    def edit_xml(self, edit):
        with ZipFile(self.source) as source, ZipFile(self.output, "w") as out:
            for name in source.namelist():
                data = source.read(name)
                if name == MAIN:
                    data = edit(data)
                out.writestr(name, data)

    def test_preserves_text_across_runs_and_checks_margins(self):
        doc = Document(self.source)
        para = doc.paragraphs[1]
        para.clear()
        para.add_run("分期").bold = True
        para.add_run("付款")
        doc.sections[0].left_margin = Mm(25.4)
        doc.save(self.output)
        report = self.run_check(0)
        self.assertEqual(report["sections_twips"][0]["left"], 1440)
        self.assertEqual(report["changed_count"], 0)
        self.assertEqual(report["counts"]["tc"], 4)

    def test_detects_amount_and_header_changes(self):
        doc = Document(self.source)
        doc.tables[0].cell(1, 1).text = "20000"
        doc.sections[0].header.paragraphs[0].text = "案号 002"
        doc.save(self.output)
        report = self.run_check(1)
        self.assertEqual(report["changed_parts"], [MAIN, "word/header1.xml"])
        self.assertNotIn("20000", json.dumps(report))
        self.assertEqual(self.run_check(0, compare=False)["status"], "ok")

    def test_missing_row(self):
        def drop_row(data):
            root = etree.fromstring(data)
            row = root.findall(".//" + W + "tr")[-1]
            row.getparent().remove(row)
            return etree.tostring(root)

        self.edit_xml(drop_row)
        self.assertEqual(self.run_check(1)["changed_parts"], [MAIN])

    def test_missing_image_link_and_comment_and_bad_deletion(self):
        def break_references(data):
            root = etree.fromstring(data)
            run = root.find(".//" + W + "r")
            etree.SubElement(run, W + "drawing").set(R + "embed", "lostPicture")
            etree.SubElement(run, W + "commentReference").set(W + "id", "3")
            deleted = etree.SubElement(run.getparent(), W + "del")
            etree.SubElement(etree.SubElement(deleted, W + "r"), W + "t").text = "旧条款"
            return etree.tostring(root)

        self.edit_xml(break_references)
        issues = self.run_check(1, compare=False)["issues"]
        self.assertEqual({item["reason"] for item in issues}, {
            "missing_relationship", "comment_reference_mismatch", "deleted_text_uses_t", "revision_metadata",
        })

    def test_impossible_page(self):
        doc = Document(self.source)
        doc.sections[0].left_margin = Mm(250)
        doc.save(self.output)
        self.assertEqual(self.run_check(1)["issues"][0]["reason"], "no_printable_area")

    def test_tab_stops_are_formatting_and_inline_tabs_are_text(self):
        doc = Document(self.source)
        doc.paragraphs[1].paragraph_format.tab_stops.add_tab_stop(Mm(20))
        doc.save(self.output)
        self.assertEqual(self.run_check(0)["changed_count"], 0)
        doc.paragraphs[1].add_run("\t")
        doc.save(self.output)
        self.assertEqual(self.run_check(1)["changed_parts"], [MAIN])

    def test_unchanged_header_text_with_changed_section_binding(self):
        doc = Document(self.source)
        doc.sections[0].different_first_page_header_footer = True
        doc.save(self.output)
        self.assertEqual(self.run_check(1)["changed_parts"], [MAIN])

        def detach(data):
            root = etree.fromstring(data)
            ref = root.find(".//" + W + "headerReference")
            ref.getparent().remove(ref)
            return etree.tostring(root)

        self.edit_xml(detach)
        report = self.run_check(1)
        self.assertEqual(report["issues"][0]["reason"], "unreferenced_header_or_footer")
        self.assertEqual(report["changed_parts"], [MAIN])

    def test_no_media_decoding_even_for_large_documents(self):
        self.edit_xml(lambda data: data)
        with ZipFile(self.output, "a") as archive:
            archive.writestr("word/media/scan.png", bytes(21 * 1024 * 1024))
        report = self.run_check(1)
        self.assertEqual(report["changed_parts"], ["word/media/scan.png"])
        self.assertEqual(report["counts"]["media"], 1)

    def test_invalid_input_is_incomplete(self):
        self.output.write_bytes(b"invalid")
        self.assertEqual(self.run_check(2)["status"], "incomplete")
        self.edit_xml(lambda _: b'<!DOCTYPE document><document/>')
        self.assertEqual(self.run_check(2)["status"], "incomplete")
