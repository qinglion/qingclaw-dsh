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

    def widget(name, kind, **extra):
        y = len(fields) * 40
        field = pdf_dict(Type=NameObject("/Annot"), Subtype=NameObject("/Widget"), T=TextStringObject(name),
                         FT=NameObject(kind), Rect=RectangleObject([10, y, 180, y + 25]), **extra)
        fields.append(writer._add_object(field))

    widget("client", "/Tx", MaxLen=NumberObject(8), V=TextStringObject("private"))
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

    def test_inspect_and_fill(self):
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
