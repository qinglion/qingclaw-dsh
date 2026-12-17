"""Exercise project-local skill creation in a fresh workspace."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "assets/qingclaw-skill-creator/create_skill.py"


class CreatorTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "draft.md").write_text("# 测试\n\n整理事项。", encoding="utf-8")

    def create(self, name="meeting-log", description="纪要: 整理 #事项", reserved=""):
        return subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), name, description, "draft.md", "--reserved", reserved],
                              cwd=self.root, capture_output=True, encoding="utf-8")

    def test_creation_and_repeat(self):
        result = self.create()
        self.assertEqual(result.returncode, 0, result.stderr)
        path = self.root / ".dsh/skills/meeting-log/SKILL.md"
        self.assertIn('description: "纪要: 整理 #事项"', path.read_text(encoding="utf-8"))
        path.write_bytes(b"keep")
        self.assertNotEqual(self.create().returncode, 0)
        self.assertEqual(path.read_bytes(), b"keep")

    def test_reject_invalid_input(self):
        for name in ("office", "dsh-doc", "a--b", "../outside", "nul", "x" * 65):
            self.assertNotEqual(self.create(name).returncode, 0)
        self.assertNotEqual(self.create(description="foo\nname: bar").returncode, 0)
        self.assertFalse((self.root / ".dsh").exists())

    def test_catalog_names_are_matched_exactly(self):
        reserved = "office,meeting-log,personal-summary"
        self.assertNotEqual(self.create(reserved=reserved).returncode, 0)
        self.assertFalse((self.root / ".dsh").exists())
        self.assertEqual(self.create("meeting", reserved=reserved).returncode, 0)

    def test_agent_skill_conflict(self):
        folder = self.root / ".agents/skills"
        folder.mkdir(parents=True)
        (folder / "meeting-log.md").write_bytes(b"keep")
        self.assertNotEqual(self.create().returncode, 0)
        self.assertFalse((self.root / ".dsh").exists())

    def test_symlink_root(self):
        outside = self.root / "unrelated"
        outside.mkdir()
        (self.root / ".dsh").symlink_to(outside, target_is_directory=True)
        self.assertNotEqual(self.create().returncode, 0)
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
