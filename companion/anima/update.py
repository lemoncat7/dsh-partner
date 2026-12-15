"""手动管理 Anima Brain 原版源码。只安装信任的代码，更新前请备份状态库。回滚不恢复数据库。"""

import argparse
from contextlib import closing, contextmanager
import gzip
import http.client
import io
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import sqlite3
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
import zlib


REPO = "spearsheep/anima-brain"
ORIGIN = f"https://github.com/{REPO}"
API = f"https://api.github.com/repos/{REPO}/commits/main"
CODELOAD = f"https://codeload.github.com/{REPO}/tar.gz/"
PACKAGE = "src/companion_engine"
FILES = ("LICENSE", "THIRD_PARTY_NOTICES.md", "pyproject.toml")
MIB = 1024 * 1024
WINDOWS = sys.platform == "win32"


class UpdateError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def linked(path):
    if not WINDOWS:
        return path.is_symlink()
    try:
        return bool(getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    except FileNotFoundError:
        return False


@contextmanager
def update_lock(root):
    if WINDOWS:
        import msvcrt

        lock = root / ".update.lock"
        if linked(lock):
            raise UpdateError("更新锁不能是链接")
        # Windows 允许锁定超出文件末尾的字节。保留同一个空文件，避免释放后删除的竞态。
        with lock.open("a+b") as stream:
            stream.seek(0)
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise UpdateError("无法取得更新锁，请确认没有其他版本切换正在进行") from exc
            try:
                yield
            finally:
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fd = os.open(root, os.O_RDONLY)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise UpdateError("另一次版本切换正在进行") from exc
            yield
        finally:
            os.close(fd)


def sha(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", value):
        raise UpdateError("请指定完整的 40 位提交 SHA")
    return value.lower()


def limited(stream, limit, timeout=12):
    deadline = time.monotonic() + timeout
    data = io.BytesIO()
    while chunk := stream.read1(128 * 1024):
        if time.monotonic() > deadline:
            raise UpdateError("读取更新文件超时")
        if data.tell() + len(chunk) > limit:
            raise UpdateError("更新文件超过大小限制")
        data.write(chunk)
    return data.getvalue()


def download(root, url, limit):
    if url != API and not re.fullmatch(re.escape(CODELOAD) + r"[0-9a-f]{40}", url):
        raise UpdateError("仅允许从官方仓库获取更新")
    context = ssl.create_default_context()
    ca = root / "deps/certifi/cacert.pem"
    if ca.is_file():
        # OpenSSL 在 Windows 下不一定能直接打开带非 ASCII 字符的路径。
        context.load_verify_locations(cadata=ca.read_text(encoding="ascii"))
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
    req = urllib.request.Request(url, headers={"User-Agent": "DSH-Companions"})
    try:
        with opener.open(req, timeout=12) as response:
            return limited(response, limit, 12 if url == API else 200)
    except urllib.error.HTTPError as exc:
        raise UpdateError(f"GitHub 请求失败，HTTP {exc.code}") from exc
    except (OSError, http.client.HTTPException) as exc:
        raise UpdateError("无法连接 GitHub，请稍后重试") from exc


def git(source, *args, stdout=subprocess.PIPE):
    # 只读本地 Git 对象，禁用替换对象、远程补取和用户级 Git 配置。
    env = dict(PATH=os.environ.get("PATH", os.defpath), GIT_CONFIG_NOSYSTEM="1",
               GIT_CONFIG_GLOBAL=os.devnull,
               GIT_NO_REPLACE_OBJECTS="1", GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")
    if WINDOWS:
        for name in ("SystemRoot", "TEMP", "TMP"):
            if name in os.environ:
                env[name] = os.environ[name]
    try:
        return subprocess.run(
            ["git", "-c", f"core.hooksPath={os.devnull}", *args], cwd=source, env=env,
            check=True, timeout=15, stdout=stdout, stderr=subprocess.DEVNULL,
        ).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise UpdateError("无法读取本地 Git 检出的 origin/main") from exc


def latest(root, source):
    if source is None:
        data = json.loads(download(root, API, 2 * MIB))
        commit, message = data["sha"], data["commit"]["message"]
    else:
        if not (source / ".git").is_dir() or linked(source / ".git"):
            raise UpdateError("请指定官方仓库的本地 Git 检出目录")
        urls = git(source, "config", "--local", "--get-all", "remote.origin.url")
        if (urls.decode().splitlines() not in ([ORIGIN], [ORIGIN + ".git"])
                or git(source, "remote", "get-url", "--all", "origin") != urls):
            raise UpdateError("本地检出的 origin 必须是 Anima Brain 官方仓库")
        head = git(source, "log", "-1", "--format=%H%n%B", "refs/remotes/origin/main", "--")
        commit, _, message = head.decode().replace("\r\n", "\n").partition("\n")
    return {"commit": sha(commit), "summary": message.partition("\n")[0].strip()[:300]}


def archive_bytes(root, source, commit):
    if source is None:
        data = download(root, CODELOAD + commit, 24 * MIB)
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as compressed:
            return limited(compressed, 64 * MIB)
    with tempfile.TemporaryFile() as output:
        git(source, "archive", "--format=tar", f"--prefix=anima-brain-{commit}/", commit,
            "--", PACKAGE, *FILES, stdout=output)
        output.seek(0)
        return limited(output, 64 * MIB)


def extract(archive, commit, destination):
    prefix = f"anima-brain-{commit}/"
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as package:
        if package.pax_headers.get("comment", commit) != commit:
            raise UpdateError("更新包与已确认的提交不符")
        for item in package:
            if item.isdir():
                continue
            name = item.name.removeprefix(prefix)
            if (not item.name.startswith(prefix) or not item.isfile() or item.issparse()
                    or "\\" in name or not 0 <= item.size <= len(archive)
                    or any(part in ("", ".", "..") for part in name.split("/"))):
                raise UpdateError("更新包中存在不安全的路径或链接")
            if name not in FILES and not name.startswith(PACKAGE + "/"):
                continue
            if WINDOWS and any(":" in part or part.endswith((".", " "))
                               or PureWindowsPath(part).is_reserved() for part in name.split("/")):
                raise UpdateError("更新包中存在无效的 Windows 路径")
            path = destination / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with package.extractfile(item) as reader, path.open("xb") as writer:
                shutil.copyfileobj(reader, writer)


def version(path):
    if (not path.is_dir() or linked(path) or any(linked(p) for p in path.rglob("*"))
            or not all((path / f).is_file() for f in (*FILES, PACKAGE + "/__init__.py"))):
        raise UpdateError("版本目录不完整或包含链接")
    with (path / "pyproject.toml").open("rb") as manifest:
        project = tomllib.load(manifest)["project"]
    v = project["version"]
    if (project["name"] != "companion-engine" or not isinstance(v, str)
            or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+(?:[-.+]?[a-zA-Z][\w.+-]*)?", v)):
        raise UpdateError("原版包名或版本号无效")
    return v


def read_release(file):
    if linked(file):
        raise UpdateError("版本记录不能是链接")
    release = json.loads(file.read_text(encoding="utf-8"))
    release["commit"] = sha(release["commit"])
    if "previous" in release:
        release["previous"] = sha(release["previous"])
    if not all(isinstance(release[k], str) for k in ("version", "summary")):
        raise UpdateError("版本记录无效")
    return release


def active(root):
    try:
        return read_release(root / "active.json")
    except FileNotFoundError:
        return None


def databases(data):
    def children(folder):
        for path in folder.iterdir():
            if linked(path):
                raise UpdateError("状态库目录不能包含链接，未切换版本")
            if path.is_dir():
                yield path

    if not data.exists():
        return
    for namespace in children(data):
        for folder in children(namespace):
            for ext in ("", "-wal", "-shm", "-journal"):
                try:
                    info = (folder / ("brain.sqlite3" + ext)).lstat()
                except FileNotFoundError:
                    continue
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                        or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    raise UpdateError("状态库或辅助文件异常，未切换版本")
            db = folder / "brain.sqlite3"
            if db.exists():
                yield db


def backup(root, current):
    """只读在线备份，包含 WAL 中尚未写回主文件的已提交事务。"""
    deadline = time.monotonic() + 25

    def progress(*_):
        if time.monotonic() > deadline:
            raise UpdateError("状态库备份超时，未切换版本")

    data, backups = root / "data", root / "backups"
    if linked(data) or linked(backups):
        raise UpdateError("数据或备份目录不能是链接，未切换版本")
    try:
        backups.mkdir(mode=0o700, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=backups, prefix=".pending-") as tmp:
            staging = Path(tmp)
            shutil.copyfile(root / "active.json", staging / "active.json")
            for db in databases(data):
                target = staging / db.relative_to(root)
                target.parent.mkdir(parents=True)
                with (
                    closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as src,
                    closing(sqlite3.connect(target)) as dst,
                ):
                    src.backup(dst, pages=256, progress=progress)
                    if dst.execute("PRAGMA quick_check").fetchone() != ("ok",):
                        raise UpdateError("状态库备份校验失败，未切换版本")
            stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
            suffix = staging.name.removeprefix(".pending-")
            staging.rename(backups / f"{stamp}-{current['commit'][:8]}-{suffix}")
    except (OSError, sqlite3.Error) as exc:
        raise UpdateError("状态库备份失败，未切换版本") from exc


def activate(root, candidate, current):
    python = root / ("python/python.exe" if WINDOWS else "python/bin/python3")
    worker = Path(__file__).with_name("worker.py")
    try:
        subprocess.run(
            [python if python.exists() else sys.executable, "-I", "-B", worker,
             "--check", root, candidate["commit"]],
            check=True, timeout=30, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except (subprocess.SubprocessError, OSError) as exc:
        raise UpdateError("原版兼容性检查失败，未切换版本") from exc
    if current:
        backup(root, current)
        candidate["previous"] = current["commit"]
    tmp = tempfile.NamedTemporaryFile(dir=root, delete=False)
    try:
        with tmp:
            tmp.write(json.dumps(candidate, ensure_ascii=False).encode("utf-8"))
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, root / "active.json")
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return candidate


def change(root, commit=None, source=None):
    current = active(root)
    versions = root / "versions"
    if linked(versions):
        raise UpdateError("版本目录不能是链接")
    if commit is None:
        if not current or "previous" not in current:
            raise UpdateError("尚无可回滚的上一个版本")
        previous = current["previous"]
        path = versions / previous
        v = version(path)
        candidate = read_release(path / "release.json")
        if candidate["commit"] != previous or candidate["version"] != v:
            raise UpdateError("上一版本与安装记录不符")
        return activate(root, candidate, current)

    candidate = latest(root, source)
    if candidate["commit"] != commit:
        raise UpdateError("提交与当前 main 不符，请重新检查后确认完整 SHA")
    path = versions / commit
    if path.exists() or linked(path) or (current and current["commit"] == commit):
        raise UpdateError("此版本目录已存在，不能覆盖")
    archive = archive_bytes(root, source, commit)
    path.mkdir(mode=0o700, parents=True)
    try:
        extract(archive, commit, path)
        candidate["version"] = version(path)
        (path / "release.json").write_text(json.dumps(candidate), encoding="utf-8")
        return activate(root, candidate, current)
    except BaseException:
        if active(root) == current:
            shutil.rmtree(path)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status", help="查看当前版本")
    commands.add_parser("rollback", help="切换至上一个版本，不恢复数据库")
    check = commands.add_parser("check", help="查看官方 main 最新提交")
    install = commands.add_parser("install", help="检查并启用已确认的受信源码")
    install.add_argument("commit", type=sha)
    for command in (check, install):
        command.add_argument("--source", type=Path, help="离线读取可信官方检出的 origin/main")
    args = parser.parse_args()
    root = args.root.resolve()
    if args.command == "status":
        return active(root)
    if args.command == "check":
        return {**latest(root, args.source), "active": (active(root) or {}).get("commit")}

    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with update_lock(root):
        if args.command == "rollback":
            return change(root)
        return change(root, args.commit, args.source)


if __name__ == "__main__":
    if WINDOWS:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except UpdateError as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, EOFError, tarfile.TarError,
            zlib.error):
        sys.exit("无法处理更新文件，请检查目录、版本记录和源码包")
