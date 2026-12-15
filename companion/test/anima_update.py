"""运行 python3 -I -B test/anima_update.py，无需联网或 SDK 依赖。"""

from contextlib import closing
import io
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "anima"))
import update


FIRST = "a" * 40
NEXT = "b" * 40
MODULE = "src/companion_engine/__init__.py"
MANIFEST = b'[project]\nname = "companion-engine"\nversion = "0.6.0"\n'
FILES = {"LICENSE": b"MIT", "THIRD_PARTY_NOTICES.md": b"notice", MODULE: b"# sdk",
         "pyproject.toml": MANIFEST, "unrelated.py": b"ignored"}


class Updates(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "engine"
        self.db = self.root / "data/8224d008-c99d-43ab-87f8-71b78507ece5/one/brain.sqlite3"
        self.commit = FIRST
        self.files = FILES.copy()
        self.requests = []
        opener = self.enterContext(patch("urllib.request.build_opener"))
        opener.return_value.open.side_effect = self.github
        self.enterContext(patch.object(update, "__file__", str(self.base / "update.py")))
        (self.base / "worker.py").write_text("""
from pathlib import Path
import sys
assert sys.flags.isolated and sys.flags.dont_write_bytecode
assert sys.argv[1] == "--check"
root, commit = Path(sys.argv[2]), sys.argv[3]
assert (root / "versions" / commit / "src/companion_engine/__init__.py").read_bytes() == b"# sdk"
assert not (root / "fail").exists()
""")

    def github(self, request, timeout):
        self.assertLessEqual(timeout, 15)
        url = request.full_url
        self.requests.append(url)
        if url == "https://api.github.com/repos/spearsheep/anima-brain/commits/main":
            info = {"sha": self.commit, "commit": {"message": "说明\n\n正文"}}
            return io.BytesIO(json.dumps(info).encode())
        self.assertEqual(url, "https://codeload.github.com/spearsheep/anima-brain/tar.gz/" + self.commit)
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as tar:
            for name, content in self.files.items():
                item = tarfile.TarInfo(f"anima-brain-{self.commit}/{name}")
                if content is None:
                    item.type, item.linkname = tarfile.SYMTYPE, "../../outside"
                    tar.addfile(item)
                else:
                    item.size = len(content)
                    tar.addfile(item, io.BytesIO(content))
        data.seek(0)
        return data

    def cli(self, *args):
        with patch.object(sys, "argv", ["update.py", "--root", str(self.root), *args]):
            return update.main()

    def test_check_and_pin(self):
        self.assertIsNone(self.cli("status"))
        self.assertEqual(self.cli("check"), {"commit": FIRST, "summary": "说明", "active": None})
        self.assertFalse(self.root.exists())
        for invalid in ("main", "abcdef", "../bad", FIRST + "/.."):
            with self.assertRaises(update.UpdateError):
                self.cli("install", invalid)
        self.assertEqual(len(self.requests), 1)
        self.commit = NEXT
        with self.assertRaisesRegex(update.UpdateError, "main"):
            self.cli("install", FIRST)
        self.assertEqual(len(self.requests), 2)
        self.assertIsNone(self.cli("status"))
        release = self.cli("install", NEXT)
        self.assertEqual(release, {"commit": NEXT, "version": "0.6.0", "summary": "说明"})
        self.assertEqual(self.cli("status"), release)
        self.assertEqual(self.cli("check")["active"], NEXT)
        path = self.root / "versions" / NEXT
        self.assertFalse((path / "unrelated.py").exists())
        with self.assertRaisesRegex(update.UpdateError, "不能覆盖"):
            self.cli("install", NEXT)
        self.assertEqual((path / MODULE).read_bytes(), FILES[MODULE])
        with self.assertRaisesRegex(update.UpdateError, "上一个版本"):
            self.cli("rollback")

    def test_backup_and_rollback_preserve_live_data(self):
        first = self.cli("install", FIRST)
        self.assertFalse((self.root / "backups").exists())
        self.db.parent.mkdir(parents=True)
        with closing(sqlite3.connect(self.db)) as live:
            live.execute("PRAGMA journal_mode=WAL")
            live.execute("CREATE TABLE memory(value)")
            live.execute("INSERT INTO memory VALUES (1)")
            live.commit()
            self.commit = NEXT
            second = self.cli("install", NEXT)
            self.assertEqual(second["previous"], FIRST)
            live.execute("INSERT INTO memory VALUES (2)")
            live.commit()
            self.requests.clear()
            result = self.cli("rollback")
            self.assertEqual(result, {**first, "previous": NEXT})
            self.assertEqual(live.execute("SELECT * FROM memory").fetchall(), [(1,), (2,)])
            self.assertEqual(self.requests, [])
        backups = list((self.root / "backups").iterdir())
        self.assertEqual(len(backups), 2)
        for old, count in ((first, 1), (second, 2)):
            directory, = [b for b in backups if old["commit"][:8] in b.name]
            self.assertEqual(json.loads((directory / "active.json").read_text(encoding="utf-8")), old)
            with closing(sqlite3.connect(directory / self.db.relative_to(self.root))) as copy:
                self.assertEqual(copy.execute("SELECT count(*) FROM memory").fetchone(), (count,))

    def test_failure_does_not_change_active_or_block_retry(self):
        first = self.cli("install", FIRST)
        self.commit = NEXT
        flag = self.root / "fail"
        flag.touch()
        with self.assertRaisesRegex(update.UpdateError, "兼容性"):
            self.cli("install", NEXT)
        self.assertEqual(self.cli("status"), first)
        flag.unlink()
        self.db.parent.mkdir(parents=True)
        self.db.write_bytes(b"corrupt database" * 30)
        with self.assertRaisesRegex(update.UpdateError, "备份"):
            self.cli("install", NEXT)
        self.assertEqual(self.cli("status"), first)
        self.assertFalse((self.root / "versions" / NEXT).exists())
        self.db.unlink()
        second = self.cli("install", NEXT)
        flag.touch()
        with self.assertRaisesRegex(update.UpdateError, "兼容性"):
            self.cli("rollback")
        self.assertEqual(self.cli("status"), second)

    def test_backup_refuses_links_and_rollback_rejects_invalid_pointer(self):
        first = self.cli("install", FIRST)
        self.commit = NEXT
        self.db.parent.mkdir(parents=True)
        sidecar = self.db.with_name("brain.sqlite3-wal")
        sidecar.hardlink_to(self.root / "active.json")
        with self.assertRaisesRegex(update.UpdateError, "辅助文件"):
            self.cli("install", NEXT)
        self.assertEqual(self.cli("status"), first)
        self.assertEqual(list((self.root / "backups").iterdir()), [])
        sidecar.unlink()
        active = self.root / "active.json"
        active.write_text(json.dumps({**first, "previous": "../../injected"}))
        with self.assertRaisesRegex(update.UpdateError, "SHA"):
            self.cli("rollback")

    def test_download_or_atomic_replace_failure_allows_retry(self):
        first = self.cli("install", FIRST)
        self.commit = NEXT
        with patch.object(update, "archive_bytes", side_effect=TimeoutError), \
                self.assertRaises(TimeoutError):
            self.cli("install", NEXT)
        self.assertFalse((self.root / "versions" / NEXT).exists())
        with patch("os.replace", side_effect=OSError), self.assertRaises(OSError):
            self.cli("install", NEXT)
        self.assertEqual(self.cli("status"), first)
        self.assertEqual(self.cli("install", NEXT)["previous"], FIRST)

    def test_concurrent_install_fails_before_downloading(self):
        self.root.mkdir()
        with update.update_lock(self.root), self.assertRaisesRegex(update.UpdateError, "正在进行"):
            self.cli("install", FIRST)
        self.assertFalse(self.requests)
        self.assertEqual(self.cli("install", FIRST)["commit"], FIRST)

    def test_windows_nonblocking_lock_and_python_path(self):
        msvcrt = Mock(LK_NBLCK=1, LK_UNLCK=0)
        python = self.root / "python/python.exe"
        python.parent.mkdir(parents=True)
        python.touch()
        with patch.object(update, "WINDOWS", True), patch.dict(sys.modules, msvcrt=msvcrt), \
                patch.object(update.subprocess, "run") as run:
            self.cli("install", FIRST)
            self.assertEqual(run.call_args.args[0][:3], [python, "-I", "-B"])
            acquire, release = msvcrt.locking.call_args_list
            self.assertEqual(acquire.args[1:], (msvcrt.LK_NBLCK, 1))
            self.assertEqual(release.args, (acquire.args[0], msvcrt.LK_UNLCK, 1))
            msvcrt.locking.side_effect = PermissionError
            with self.assertRaisesRegex(update.UpdateError, "更新锁"):
                self.cli("rollback")
            self.assertEqual(self.cli("status")["commit"], FIRST)

    def test_windows_devices_alternate_streams_and_trailing_dots(self):
        for name in ("CON.py", "source.py:other", ".. /escape", "aux/subdir"):
            self.files = {"src/companion_engine/" + name: b"bad"}
            with self.subTest(name=name), patch.object(update, "WINDOWS", True), \
                    self.assertRaisesRegex(update.UpdateError, "Windows"):
                update.extract(update.archive_bytes(self.root, None, FIRST), FIRST, self.base)

    def test_invalid_package_and_paths(self):
        for name, content in (
            ("src/companion_engine/../../../../outside", b"bad"),
            ("src/companion_engine/link", None),
            ("pyproject.toml", MANIFEST.replace(b"companion-engine", b"other")),
            ("pyproject.toml", MANIFEST.replace(b"0.6.0", b"../bad")),
        ):
            with self.subTest(name=name), self.assertRaises(update.UpdateError):
                self.files = {**FILES, name: content}
                self.cli("install", FIRST)
        self.assertFalse((self.root / "outside").exists())
        self.assertIsNone(self.cli("status"))
        with self.assertRaisesRegex(update.UpdateError, "大小限制"):
            update.limited(io.BytesIO(b"12345"), 4)
        with self.assertRaisesRegex(update.UpdateError, "官方仓库"):
            update.download(self.root, update.CODELOAD + "../other", 1024)

    @unittest.skipUnless(shutil.which("git"), "离线检出测试需要 Git")
    def test_offline_source_ignores_local_changes_and_rejects_other_remotes(self):
        checkout = self.base / "source"
        checkout.mkdir()

        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=test", "-c",
                "user.email=test@example.org", *args], cwd=checkout).decode().strip()

        git("init", "-q", "-b", "main")
        git("remote", "add", "origin", update.ORIGIN + ".git")
        for name, content in FILES.items():
            path = checkout / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        git("add", ".")
        git("commit", "-qm", "official")
        git("update-ref", "refs/remotes/origin/main", "HEAD")
        commit = git("rev-parse", "HEAD")
        (checkout / MODULE).write_bytes(b"local")
        git("commit", "-qam", "local")
        args = ["--source", str(checkout)]
        self.assertEqual(self.cli("check", *args)["commit"], commit)
        self.assertEqual(self.cli("install", commit, *args)["summary"], "official")
        git("remote", "set-url", "origin", update.ORIGIN + "-other")
        with self.assertRaisesRegex(update.UpdateError, "官方仓库"):
            self.cli("install", commit, *args)
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
