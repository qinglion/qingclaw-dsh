"""Exercise the shipped PDF helper against real, locally generated PDFs."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, NumberObject,
    RectangleObject, TextStringObject,
)

SCRIPT = Path(__file__).resolve().parents[1] / "assets" / "office" / "pdf_fields.py"


def pdf_dict(**items):
    return DictionaryObject({NameObject("/" + k): v for k, v in items.items()})


def fixture(path, variant="form"):
    writer = PdfWriter()
    writer.add_blank_page(400, 400)
    page = writer.add_blank_page(400, 400)
    if variant == "flat":
        writer.write(path)
        return
    font = pdf_dict(Type=NameObject("/Font"), Subtype=NameObject("/Type1"), BaseFont=NameObject("/Helvetica"))
    fields = ArrayObject()
    form = pdf_dict(Fields=fields, DR=pdf_dict(Font=pdf_dict(Helv=font)), DA=TextStringObject("/Helv 11 Tf 0 g"))
    writer.root_object[NameObject("/AcroForm")] = form
    page[NameObject("/Annots")] = fields

    if variant == "chinese":
        system = pdf_dict(Registry=TextStringObject("Adobe"), Ordering=TextStringObject("GB1"), Supplement=NumberObject(4))
        cid = pdf_dict(Type=NameObject("/Font"), Subtype=NameObject("/CIDFontType0"),
                       BaseFont=NameObject("/STSong-Light"), CIDSystemInfo=system, DW=NumberObject(1000))
        mapping = DecodedStreamObject()
        mapping.set_data(b"begincmap\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n"
                         b"2 beginbfchar\n<6D4B> <6D4B>\n<8BD5> <8BD5>\nendbfchar\nendcmap\n")
        chinese = pdf_dict(Type=NameObject("/Font"), Subtype=NameObject("/Type0"), BaseFont=NameObject("/STSong-Light"),
                           Encoding=NameObject("/UniGB-UCS2-H"), DescendantFonts=ArrayObject([writer._add_object(cid)]),
                           ToUnicode=writer._add_object(mapping))
        form["/DR"]["/Font"][NameObject("/Chinese")] = writer._add_object(chinese)

    def widget(name, kind, **extra):
        y = len(fields) * 40
        field = pdf_dict(Type=NameObject("/Annot"), Subtype=NameObject("/Widget"), T=TextStringObject(name),
                         FT=NameObject(kind), Rect=RectangleObject([10, y, 180, y + 25]), **extra)
        fields.append(writer._add_object(field))

    widget("client", "/Tx", MaxLen=NumberObject(8), V=TextStringObject("private"))
    if variant == "chinese":
        fields[0].get_object()[NameObject("/DA")] = TextStringObject("/Chinese 11 Tf 0 g")
    widget("serial", "/Tx", Ff=NumberObject(1), V=TextStringObject("001"))
    widget("city", "/Ch", Ff=NumberObject(131072), Opt=ArrayObject([TextStringObject("LA"), TextStringObject("NY")]))
    states = pdf_dict(Off=writer._add_object(DecodedStreamObject()), Yes=writer._add_object(DecodedStreamObject()))
    widget("accept", "/Btn", AP=pdf_dict(N=states), V=NameObject("/Off"), AS=NameObject("/Off"))
    if variant == "signed":
        widget("signature", "/Sig", V=pdf_dict(Type=NameObject("/Sig")))
    if variant == "xfa":
        form[NameObject("/XFA")] = TextStringObject("template")
    if variant == "locked":
        writer.encrypt("fixture")
    if variant == "malformed":
        fields.append(TextStringObject("private annotation"))
    writer.write(path)


class PdfFieldsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.source = self.directory / "原始 表单.pdf"
        self.target = self.directory / "filled.pdf"
        self.data = self.directory / "values.json"
        fixture(self.source)

    def invoke(self, *arguments, success=True):
        result = subprocess.run([sys.executable, "-I", "-B", SCRIPT, *arguments], cwd=self.directory,
                                capture_output=True, text=True, encoding="utf-8", errors="replace")
        if success:
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(result.stdout, "")
        return result.stderr

    def test_inspect_and_fill(self):
        fixture(self.source, "chinese")
        before = self.source.read_bytes()
        info = self.invoke("inspect", self.source)
        self.assertNotIn("private", str(info))
        self.assertEqual(info["fields"]["client"]["pages"], [2])
        self.assertFalse(info["fields"]["serial"]["writable"])
        self.assertEqual(info["fields"]["city"]["choices"], ["LA", "NY"])
        self.assertIn("/Yes", info["fields"]["accept"]["choices"])
        values = {"client": "测试", "city": "NY", "accept": "/Yes"}
        self.data.write_text(json.dumps(values, ensure_ascii=False), encoding="utf-8")
        result = self.invoke("fill", self.source, self.data, self.target)
        self.assertEqual(result["verified_values"], 3)
        self.assertTrue(result["visual_check_required"])
        self.assertEqual(before, self.source.read_bytes())
        saved = PdfReader(self.target)
        self.assertEqual(len(saved.pages), 2)
        self.assertEqual({k: f["/V"] for k, f in saved.get_fields().items()}, {**values, "serial": "001"})

    def test_missing_font_characters_do_not_publish_or_print_filled_text(self):
        before = self.source.read_bytes()
        self.data.write_text('{"client":"张三 ABC"}', encoding="utf-8")
        diagnostic = self.invoke("fill", self.source, self.data, self.target, success=False)
        self.assertIn("字体", diagnostic)
        self.assertNotIn("张三", diagnostic)
        self.assertNotIn("ABC", diagnostic)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.source.read_bytes(), before)

    def test_invalid_annotation_neither_leaks_contents_nor_creates_a_copy(self):
        fixture(self.source, "malformed")
        self.data.write_text('{"client":"OK"}', encoding="utf-8")
        for args in [("inspect", self.source), ("fill", self.source, self.data, self.target)]:
            diagnostic = self.invoke(*args, success=False)
            self.assertIn("第 2 页", diagnostic)
            self.assertNotIn("private", diagnostic)
            self.assertFalse(self.target.exists())

    def test_refuses_overwrite(self):
        self.data.write_text('{"client":"OK"}', encoding="utf-8")
        self.target.write_bytes(b"preserve")
        for path in (self.source, self.target):
            before = path.read_bytes()
            self.invoke("fill", self.source, self.data, path, success=False)
            self.assertEqual(path.read_bytes(), before)

    def test_refuses_invalid_field_and_values(self):
        for patch in ('{"serial":"1"}', '{"client":"123456789"}', '{"absent":"unknown"}',
                      '{"accept":"true"}', '{"city":"invalid"}', '{"client":"x","client":"y"}',
                      '{"client":42}', '{}'):
            with self.subTest(patch=patch):
                self.data.write_text(patch, encoding="utf-8")
                self.invoke("fill", self.source, self.data, self.target, success=False)
                self.assertFalse(self.target.exists())

    def test_unsupported_pdfs(self):
        self.data.write_text('{"client":"OK"}', encoding="utf-8")
        for variant in ("flat", "locked", "signed", "xfa"):
            with self.subTest(variant=variant):
                fixture(self.source, variant)
                if variant == "flat":
                    self.assertEqual(self.invoke("inspect", self.source)["fields"], {})
                self.invoke("fill", self.source, self.data, self.target, success=False)
                self.assertFalse(self.target.exists())


if __name__ == "__main__":
    unittest.main()
