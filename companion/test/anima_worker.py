"""Offline integration tests. Run python3 -I -B test/anima_worker.py ROOT SHA."""

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

WORKER = Path(__file__).resolve().parents[1] / "anima/worker.py"
MIDNIGHT = 1797264000000  # 2026-12-15 00:00:00 +0800


def uid():
    return str(uuid4())


def draft(text, key="drink"):
    return dict(key=key, text=text, source_quote=text, category="preference")


class WorkerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        source, sha = Path(sys.argv[1]).resolve(), sys.argv[2]
        if not re.fullmatch("[a-f0-9]{40}", sha):
            raise ValueError("Expected a full commit SHA")
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name) / "相伴 test"
        # Copy just the release and dependencies. Tests can perturb packaged data
        # without touching the supplied runtime or requiring Windows symlink privileges.
        for relative in (Path("deps"), Path("versions") / sha):
            shutil.copytree(source / relative, cls.root / relative)
        python = source / ("python/python.exe" if sys.platform == "win32" else "python/bin/python3")
        cls.command = [python if python.is_file() else sys.executable,
                       "-I", "-B", WORKER, "--serve", cls.root, sha]
        cls.start()
        cls.addClassCleanup(cls.stop)

    @classmethod
    def start(cls):
        cls.worker = subprocess.Popen(cls.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True, encoding="utf-8")

    @classmethod
    def stop(cls):
        out, err = cls.worker.communicate(timeout=10)
        if cls.worker.returncode or out or err:
            raise AssertionError("Worker failed or leaked output")

    def setUp(self):
        self.scope = {"id": "new-fixture", "namespace": uid()}

    def call(self, op, *, ok=True, scoped=True, **data):
        payload = {**(self.scope if scoped else {}), "op": op, **data}
        self.worker.stdin.write(json.dumps(payload) + "\n")
        self.worker.stdin.flush()
        result = json.loads(self.worker.stdout.readline())
        self.assertEqual(result["ok"], ok, result)
        if not ok:
            self.assertEqual(set(result), {"ok", "error"})
            self.assertRegex(result["error"], "^[a-z_]{1,20}$")
        return result

    def prepare(self, text, **options):
        args = dict(request=uid(), input=text, notes=[], name="Anima", persona="Personality",
                    emotion=True, policy="automatic")
        return self.call("prepare", **{**args, **options})

    def rows(self, sql, *args):
        path = self.root / "data" / self.scope["namespace"] / self.scope["id"] / "brain.sqlite3"
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql, args).fetchall()

    def journal(self, i, **options):
        values = dict(at=MIDNIGHT + i, source="direct", key=f"{i:064x}",
                      prompt=f"问题{i}", reply=f"答复{i}")
        return self.call("record", **{**values, **options})

    def test_journal_reads_do_not_take_a_writer_lock(self):
        self.journal(1)
        path = self.root / "data" / self.scope["namespace"] / self.scope["id"] / "brain.sqlite3"
        with closing(sqlite3.connect(path)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute("UPDATE dsh_events SET visible=0")
            self.assertEqual(len(self.call("history")["turns"]), 1)
            self.assertEqual(len(self.call("days")["days"]), 1)
            self.assertEqual(len(self.call("recall")["recent"]), 1)
            writer.rollback()

    def test_idle_snapshot_preselects_authorized_main_prompts_and_keeps_last_contact_time(self):
        now = MIDNIGHT + 200
        empty = {"ok": True, "recent": []}
        self.assertEqual(self.call("idle-context", now=now), empty)
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        for invalid in (0, True, 1.1, "1", 253402272000000):
            self.call("idle-context", now=invalid, ok=False)
        self.call("idle-context", now=now, input="不能模拟用户发言", ok=False)
        self.journal(1, source="main", at=now - 7 * 86400000)
        self.journal(2, source="main", prompt="长" * 241)
        self.journal(3, source="main", at=now + 1)
        self.assertEqual(self.call("idle-context", now=now), {**empty, "lastPrivateAt": MIDNIGHT + 2})
        self.call("invalidate", text="问题3")
        for i in range(4, 8):
            self.journal(i, source="main")
        native = self.prepare("本人私聊的主会话原话")
        self.call("commit", turn=native["turn"], reply="助手内容", channel="qq", journalAt=MIDNIGHT+8)
        self.journal(9, channel="wechat")
        for i in range(10, 80):
            self.journal(i, source="group", reply="", channel="qq")
        self.assertEqual(self.call("idle-context", now=now, namespace=uid()), empty)
        self.assertEqual(self.call("idle-context", now=now, id="other"), empty)
        self.assertTrue(all(r["source"] == "group" for r in self.call("recall")["recent"]))
        private = self.prepare("还在生成中")
        before = self.rows("SELECT state FROM characters")
        path = self.root / "data" / self.scope["namespace"] / self.scope["id"] / "brain.sqlite3"
        with closing(sqlite3.connect(path)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute("UPDATE dsh_events SET visible=0")
            snapshot = self.call("idle-context", now=now)
        self.assertEqual(self.rows("SELECT state FROM characters"), before)
        self.assertEqual(self.rows("SELECT id FROM turns WHERE status='pending'"), [(private["turn"],)])
        self.assertEqual(set(snapshot), {"ok", "recent", "lastPrivateAt", "state", "guidance"})
        self.assertEqual(snapshot["lastPrivateAt"], MIDNIGHT+9)
        self.assertEqual(snapshot["recent"], [
            dict(at=MIDNIGHT+6, source="main", prompt="问题6"),
            dict(at=MIDNIGHT+7, source="main", prompt="问题7"),
            dict(at=MIDNIGHT+8, source="main", prompt="本人私聊的主会话原话"),
        ])
        self.assertIn("Character relationship context", snapshot["guidance"])
        self.call("commit", turn=private["turn"], reply="没有记录授权")
        self.call("invalidate", text="本人私聊")
        self.assertEqual(self.call("idle-context", now=now)["recent"][-1]["prompt"], "问题7")
        self.call("invalidate")
        disabled = self.prepare("暂停情绪", emotion=False)
        self.assertEqual(self.call("idle-context", now=now), empty)
        self.call("abort", turn=disabled["turn"])

    def test_history_paging_and_cursor_revocation(self):
        self.assertEqual(self.call("history"), {"ok": True, "turns": []})
        self.assertEqual(self.call("history", before=1, ok=False)["error"], "conflict")
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        for value in (0, 5, 33, True, 4.0, "4", None):
            self.assertEqual(self.call("history", limit=value, ok=False)["error"], "invalid")
        # Insert out of order, including tied timestamps across page boundaries.
        for i in [*range(1, 35, 2), *range(2, 35, 2)]:
            self.journal(i, at=MIDNIGHT + i//7)
        page = self.call("history")
        expected = [f"问题{i}" for i in range(34, 0, -1)]
        self.assertEqual([r["prompt"] for r in page["turns"]], expected[:32])
        self.assertEqual(page["before"], page["turns"][-1]["seq"])
        self.assertEqual(self.call("history", limit=4)["turns"], page["turns"][:4])
        self.assertNotIn("channel", page["turns"][0])
        self.assertNotIn("noteIds", page["turns"][0])
        self.stop()
        self.start()
        self.journal(35, at=MIDNIGHT-1)
        self.journal(36)
        older = self.call("history", before=page["before"])
        self.assertEqual([r["prompt"] for r in older["turns"]], expected[32:] + ["问题35"])
        self.assertNotIn("before", older)
        seqs = [r["seq"] for r in page["turns"] + older["turns"]]
        self.assertEqual(len(set(seqs)), 35)
        self.assertTrue(all(type(n) is int and n > 0 for n in seqs))
        self.call("invalidate", text="问题3")
        for cursor in (page["before"], 0, -1, True, 1.0, "1", None, 99, 2**64):
            self.assertEqual(self.call("history", before=cursor, ok=False)["error"], "conflict")
        self.assertNotIn("问题3", [r["prompt"] for r in self.call("history")["turns"]])

    def test_history_sources_ownership_and_excerpt_limits(self):
        self.journal(1, source="group", reply="", channel="qq")
        self.journal(1, channel="matrix")  # a replay cannot change the first grant
        self.journal(2, prompt="水"*601, reply="答"*600, channel="matrix")
        self.journal(3, prompt="我喜欢云", reply="星"*900, channel="mattermost")
        self.journal(4, channel="unknown", ok=False)
        native = self.prepare("我喜欢云")
        args = dict(turn=native["turn"], reply="好", journalAt=MIDNIGHT+3)
        self.call("commit", **args, channel="other", ok=False)
        fact, = self.call("commit", **args, channel="wechat", memories=[draft("我喜欢云")])["facts"]
        result = self.call("history")
        by_channel = {r["channel"]: r for r in result["turns"]}
        main, direct = by_channel["wechat"], by_channel["mattermost"]
        long, group = by_channel["matrix"], by_channel["qq"]
        self.assertNotIn("before", result)
        self.assertEqual(len(result["turns"]), 4)
        self.assertEqual((group["source"], group["reply"]), ("group", ""))
        self.assertEqual((main["source"], main["noteIds"]), ("main", [fact["id"]]))
        self.assertEqual((direct["source"], direct["prompt"]), ("direct", main["prompt"]))
        self.assertNotIn("noteIds", direct)  # same prompt and timestamp, different origin
        self.assertEqual((long["prompt"], long["reply"]), ("水"*599 + "…", "答"*600))
        self.assertEqual(direct["reply"], "星"*599 + "…")
        for hidden in (native["turn"], f"{1:064x}", "turn_id", "event_key", "key"):
            self.assertNotIn(hidden, json.dumps(result))
        self.assertEqual(self.call("history", namespace=uid())["turns"], [])
        self.assertEqual(self.call("history", id="new-other")["turns"], [])
        # Channel and note metadata are for the owner UI, not model input.
        for context in (self.call("recall"), self.call("sources", date="2026-12-15", version=4)):
            self.assertNotIn("channel", json.dumps(context))
            self.assertNotIn("noteIds", json.dumps(context))

    def test_history_alias_correction_and_deletion(self):
        note = dict(id=uid(), text="喜欢红茶", kind="preference")
        native = self.prepare("喜欢绿茶", notes=[note])
        fact, = native["context"]["current_facts"]
        change = dict(memory_id=note["id"], expected_revision=1, kind="superseded",
                      draft=draft("喜欢绿茶", fact["key"]))
        self.call("commit", turn=native["turn"], reply="好", journalAt=MIDNIGHT, corrections=[change])
        item, = self.call("history")["turns"]
        self.assertEqual(item["noteIds"], [note["id"]])
        self.assertNotEqual(self.rows("SELECT memory_id FROM dsh_alias")[0][0], note["id"])
        self.call("save", date="2026-12-15", version=1, status="deleted", text="")
        self.assertEqual(self.call("history")["turns"], [])
        self.assertEqual(self.call("history", before=item["seq"], ok=False)["error"], "conflict")
        self.assertEqual(self.rows("SELECT status FROM turns"), [("committed",)])

    def test_history_upgrade_preserves_old_grants_without_guessing_channel(self):
        self.journal(1)
        self.journal(2)
        self.call("invalidate", text="问题2")
        self.stop()
        try:
            path = self.root / "data" / self.scope["namespace"] / self.scope["id"] / "brain.sqlite3"
            with closing(sqlite3.connect(path)) as db:
                db.executescript("DROP TABLE dsh_event_channels; DROP INDEX dsh_note_sources;")
        finally:
            self.start()
        self.journal(3, channel="qq")
        recent, old = self.call("history")["turns"]
        self.assertEqual(recent["channel"], "qq")
        self.assertEqual(old["prompt"], "问题1")
        self.assertNotIn("channel", old)
        self.assertEqual(self.rows("SELECT count(*) FROM dsh_event_channels"), [(1,)])

    def test_journal_combines_host_and_authorized_channels(self):
        self.assertFalse(self.call("recall")["recent"])
        self.assertFalse(self.call("days")["days"])
        self.call("invalidate")
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        self.journal(1, at=MIDNIGHT-1)
        self.journal(1, at=MIDNIGHT-1)
        first = self.prepare("主会话？")
        self.assertNotIn("recent", first["context"])
        self.assertNotIn(f"{1:064x}", json.dumps(first))
        self.journal(2, source="group", reply="")
        self.journal(3)
        self.assertEqual(self.rows("SELECT status FROM turns"), [("pending",)])
        args = dict(turn=first["turn"], reply="在的", transient=True, journalAt=MIDNIGHT)
        self.call("commit", **args)
        self.call("commit", **args)
        # The main transcript lives once, as an original Anima Brain turn.
        self.assertEqual(self.rows("SELECT turn_id,prompt,reply FROM dsh_events WHERE source='main'"),
                         [(first["turn"], None, None)])
        self.assertEqual(self.rows("SELECT * FROM dsh_visible"), [])
        self.stop()
        self.start()
        rows = self.call("days")["days"]
        self.assertEqual([(r["date"], r["count"], r["status"]) for r in rows],
                         [("2026-12-15", 3, "pending"), ("2026-12-14", 1, "pending")])
        self.assertEqual(self.call("days", before=rows[0]["date"])["days"], rows[1:])
        items = self.call("sources", date=rows[0]["date"], version=3)["items"]
        self.assertEqual([v["source"] for v in items], ["main","group","direct"])
        self.assertEqual(items[0]["prompt"], "主会话？")
        self.assertEqual(items[1]["reply"], "")
        self.assertNotIn("key", items[-1])
        self.assertEqual(self.call("recall")["recent"][-1]["key"], f"{3:064x}")
        self.assertFalse(self.call("recall", namespace=uid())["recent"])
        self.assertFalse(self.call("days", id="new-other")["days"])
        for i in range(4, 10):
            self.journal(i)
        recent = self.prepare("再问")["context"]["recent"]
        self.assertEqual([v["source"] for v in recent], ["main", "group"])
        self.assertEqual([v["prompt"] for v in self.call("recall")["recent"]],
                         [f"问题{i}" for i in range(4, 10)])
        self.assertFalse(any("key" in item for item in recent))

    def test_main_clock_survives_a_busy_group_only_while_granted(self):
        at = int(datetime.now().timestamp() * 1000) - 50000
        self.journal(1, at=at-1)
        one = self.prepare("这轮已授权")
        self.assertNotIn("lastMainAt", one)
        self.call("commit", turn=one["turn"], reply="只显示在原会话", journalAt=at, channel="qq")
        ordinary = self.prepare("再聊")
        self.assertNotIn("lastMainAt", ordinary)
        self.assertEqual(ordinary["context"]["recent"][-1]["at"], at)
        self.call("abort", turn=ordinary["turn"])
        for i in range(2, 52):
            self.journal(i, at=at+i, source="group", reply="")
        self.journal(52, at=at+52, channel="wechat")
        self.journal(53, at=at+86400000, source="main")
        muted = self.prepare("再聊", policy="review")
        self.assertNotIn("lastMainAt", muted)
        self.call("abort", turn=muted["turn"])
        full = self.prepare("再聊")
        self.assertEqual(full["lastMainAt"], at)
        self.assertNotIn("lastMainAt", full["context"])
        self.assertNotIn("只显示在原会话", json.dumps(full, ensure_ascii=False))
        self.call("abort", turn=full["turn"])
        self.call("invalidate", text="这轮已授权")
        self.assertNotIn("lastMainAt", self.prepare("再聊"))

    def test_main_clock_does_not_regress_when_the_newest_pair_is_too_large(self):
        now = int(datetime.now().timestamp() * 1000)
        self.journal(1, at=now-86400000, source="main", prompt="旧", reply="好")
        self.journal(2, at=now-180000, source="main", prompt="话"*210, reply="答"*200)
        notes = [dict(id=uid(), text=f"第{i}条" + "笔"*250, kind="boundary") for i in range(10)]
        result = self.prepare("你好", notes=notes)
        seen = result["context"].get("recent", [])
        self.assertEqual(result.get("lastMainAt") or seen[-1]["at"], now-180000)
        if result.get("lastMainAt"):
            self.assertEqual(seen, [])

    def test_native_familiarity_moves_by_disclosure_and_cannot_be_seeded_by_the_role(self):
        persona = "哥哥是我最亲近的人"
        greeting = self.prepare("嗨", persona=persona)
        initial = greeting["context"]["axes"]["familiarity"]
        self.assertIn("barely acquainted", greeting["context"]["relationship_note"])
        self.call("commit", turn=greeting["turn"], reply="嗨",
                  appraisal=dict(source_quote="嗨", emotion="warm", intensity=1, disclosure=0))
        prompt = "我从小就喜欢收集旧车票"
        turn = self.prepare(prompt, persona=persona)
        self.assertEqual(turn["context"]["axes"]["familiarity"], initial)
        args = dict(turn=turn["turn"], reply="攒了很久啦。",
                    appraisal=dict(source_quote=prompt, emotion="curious", intensity=2, disclosure=2))
        once = self.call("commit", **args)
        self.assertGreater(once["axes"]["familiarity"], initial)
        self.assertTrue(self.call("commit", **args)["assessment"]["replayed"])
        next_turn = self.prepare("嗯", persona="认识好多年了")
        self.assertAlmostEqual(next_turn["context"]["axes"]["familiarity"], once["axes"]["familiarity"])

    def test_journal_explicit_grant_and_rollover(self):
        # Upgrading does not opt in review/legacy/transient conversations.
        for mode, grant in (("automatic", {}), ("review", {"journalAt": MIDNIGHT})):
            turn = self.prepare("我喜欢橘子", policy=mode)
            self.call("commit", turn=turn["turn"], reply="好的", **grant)
        self.assertFalse(self.call("days")["days"])
        self.assertFalse(self.call("recall")["recent"])
        self.assertEqual(self.call("history")["turns"], [])
        for i in range(8):
            result = self.prepare(f"主问题{i}？")
            self.call("commit", turn=result["turn"], reply=f"第{i}次回复", journalAt=MIDNIGHT+i,
                      transient=True)
        review = self.prepare("查看", policy="review")
        self.assertNotIn("recent", review["context"])
        self.call("abort", turn=review["turn"])
        final = self.prepare("继续")
        self.assertEqual([v["prompt"] for v in final["context"]["recent"]],
                         [f"主问题{i}？" for i in range(2, 8)])
        self.call("abort", turn=final["turn"])
        self.assertEqual(self.call("days")["days"][0]["count"], 8)
        self.assertEqual([r["prompt"] for r in self.call("history")["turns"]],
                         [f"主问题{i}？" for i in reversed(range(8))])

    def test_journal_claim_retry_edit_delete_and_replay(self):
        self.journal(1)
        params = dict(date="2026-12-15", version=1)
        self.assertEqual(self.call("sources", claim=True, **params)["version"], 2)
        self.assertEqual(self.call("sources", claim=True, ok=False, **params)["error"], "conflict")
        self.stop()
        self.start()
        self.assertEqual(self.call("days")["days"][0]["status"], "failed")
        self.assertEqual(self.call("days", pending=True)["days"], [])
        params["version"] = 2
        params["version"] = self.call("sources", claim=True, **params)["version"]
        self.journal(2)
        self.call("save", status="ready", text="失败的旧版本", ok=False, **params)
        params["version"] += 1
        self.call("save", status="ready", text="初次汇总", **params)
        self.assertEqual(self.call("recall")["summaries"][0]["text"], "初次汇总")
        self.call("save", status="edited", text="不用旧说法", ok=False, **params)
        params["version"] += 1
        self.call("save", status="edited", text="更新汇总", **params)
        params["version"] += 1
        self.assertEqual(self.call("days")["days"][0]["status"], "ready")
        self.assertFalse(self.call("sources", **params)["items"])
        self.assertFalse(self.call("recall")["recent"])
        self.assertEqual(self.call("history")["turns"], [])
        self.assertEqual(self.prepare("看看")["context"]["summaries"][0]["text"], "更新汇总")
        self.call("save", status="deleted", text="", **params)
        self.journal(2)
        self.assertFalse(self.call("days")["days"])
        self.assertFalse(self.call("recall")["summaries"])
        self.assertEqual(self.rows("SELECT prompt,reply FROM dsh_events"), [(None, None)]*2)
        self.journal(3)
        day, = self.call("days")["days"]
        self.assertEqual(day["count"], 1)
        self.assertGreater(day["version"], params["version"])

    def test_journal_history_corrections_do_not_revive_facts(self):
        phrase = "我喜欢木雕"
        old = self.prepare(phrase)
        fact, = self.call("commit", turn=old["turn"], reply="木雕特别好看",
                          journalAt=MIDNIGHT-1, memories=[draft(phrase)])["facts"]
        self.call("save", date="2026-12-14", status="ready", version=1, text="喜欢木雕")
        note = dict(id=fact["id"], text=phrase, kind="preference")
        new = self.prepare("现在我喜欢瓷器", notes=[note])
        self.assertIn("木雕", json.dumps(new, ensure_ascii=False))
        change = dict(memory_id=fact["id"], expected_revision=1, kind="superseded",
                      draft=draft("现在我喜欢瓷器"))
        self.call("commit", turn=new["turn"], reply="瓷器也好看", journalAt=MIDNIGHT, corrections=[change])
        self.assertNotIn("木雕", json.dumps(self.call("recall"), ensure_ascii=False))
        self.assertEqual([r["prompt"] for r in self.call("history")["turns"]], ["现在我喜欢瓷器"])
        note["text"] = "现在我喜欢瓷器"
        projected = self.prepare("木雕", notes=[note])
        self.assertNotIn("木雕", json.dumps(projected, ensure_ascii=False))
        self.call("abort", turn=projected["turn"])
        self.call("save", date="2026-12-15", version=1, status="ready", text="喜欢瓷器")
        self.journal(1, at=MIDNIGHT + 86400000)
        self.call("invalidate")
        self.assertEqual([v["text"] for v in self.call("days")["days"]], ["喜欢瓷器","喜欢木雕"])
        self.assertFalse(self.call("recall")["summaries"])
        self.assertFalse(self.call("recall")["recent"])
        self.assertNotIn("瓷器", json.dumps(self.prepare("瓷器"), ensure_ascii=False))

    def test_journal_bounded_busy_day_and_validation(self):
        for invalid in ({"source":"guest"}, {"source":"group"}, {"key":"123"}, {"at":False},
                        {"prompt":" "}, {"prompt":"a"*16001}, {"reply":""}):
            self.journal(1, ok=False, **invalid)
        self.assertFalse(self.call("days")["days"])
        for i in range(100):
            self.journal(i, prompt=f"问题{i}，"+"茶"*300, reply="春"*800)
        query = dict(date="2026-12-15", version=100)
        first = self.call("sources", **query)["items"]
        self.assertEqual(len(first), 60)
        self.assertEqual((first[0]["at"], first[-1]["at"]), (MIDNIGHT, MIDNIGHT+99))
        self.assertLessEqual(sum(len(v["prompt"])+len(v["reply"]) for v in first),12000)
        self.assertLessEqual(len(json.dumps(self.prepare("你好")["context"],ensure_ascii=False)),3600)
        self.call("save", status="ready", text="x"*601, ok=False, **query)
        self.call("days", before="2026-02-29", ok=False)
        self.call("sources", date="2026-12-15", version=False, ok=False)

    def test_journal_revocation_keeps_unrelated_sources_and_old_summary(self):
        self.journal(1, at=MIDNIGHT-86400001, prompt="喜欢猫")
        self.call("save", date="2026-12-13", version=1, text="喜欢猫", status="ready")
        self.journal(2, at=MIDNIGHT-1, prompt="喝什么茶？")
        self.call("save", date="2026-12-14", version=1, text="爱喝 Ａ 茶！", status="ready")
        self.journal(3, prompt="朋友送我一份礼物")
        self.journal(4, reply="我会记住你爱喝a茶。")
        self.journal(5, prompt="想出去散步")
        host = self.prepare("爱喝 A 茶")
        self.call("commit", turn=host["turn"], reply="好", journalAt=MIDNIGHT+6)
        self.call("invalidate", text="爱喝a茶", at=MIDNIGHT+3)
        rows = self.call("days")["days"]
        self.assertEqual([row["version"] for row in rows], [5, 3, 2])
        self.assertEqual(rows[0]["count"], 1)
        self.assertEqual(rows[1]["text"], "爱喝 Ａ 茶！")
        self.assertEqual(self.call("sources", date=rows[0]["date"], version=5)["items"][0]["prompt"],
                         "想出去散步")
        self.call("save", date=rows[0]["date"], version=4, text="过期", status="ready", ok=False)
        recent = self.call("recall")
        self.assertEqual([v["text"] for v in recent["summaries"]], ["喜欢猫"])
        self.assertEqual([v["prompt"] for v in recent["recent"]], ["喜欢猫","喝什么茶？","想出去散步"])
        self.assertNotIn("爱喝", json.dumps(self.prepare("茶"), ensure_ascii=False))
        self.journal(3)
        self.assertEqual(self.call("days")["days"][0]["count"], 1)
        self.call("invalidate", text="   ", ok=False)

    def test_late_arrival_after_retraction_counts_only_visible_sources(self):
        self.journal(1, prompt="松鼠")
        self.journal(2, prompt="兔子")
        self.call("save", date="2026-12-15", version=2, status="ready", text="聊起了小动物")
        self.call("invalidate", text="松鼠")
        self.journal(3, prompt="刺猬")
        day, = self.call("days", pending=True)["days"]
        self.assertEqual(day["count"], 2)
        self.assertEqual([s["prompt"] for s in self.call("sources", date=day["date"], version=day["version"])["items"]],
                         ["兔子", "刺猬"])

    def style(self):
        (revision, data), = self.rows("SELECT revision,data FROM response_styles")
        return revision, json.loads(data)["rules"]

    def run_check(self):
        command = [*self.command]
        command[4] = "--check"
        env = os.environ.copy()
        if (self.root / "deps/tzdata/zoneinfo/UTC").is_file():
            env["PYTHONTZPATH"] = ""
        return subprocess.run(command, env=env, capture_output=True, timeout=30)

    def test_check(self):
        done = self.run_check()
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, b"", b""))

    def test_check_rejects_broken_portable_data(self):
        for relative in ("certifi/cacert.pem", "tzdata/zoneinfo/UTC"):
            path = self.root / "deps" / relative
            if not path.is_file():
                continue  # Legacy installations can use system data.
            with self.subTest(relative=relative):
                before = path.read_bytes()
                try:
                    path.write_bytes(b"invalid")
                    self.assertNotEqual(self.run_check().returncode, 0)
                finally:
                    path.write_bytes(before)

    def test_commit_and_policy(self):
        text, req = "我喜欢白茶", uid()
        first = self.prepare(text, request=req)
        self.assertEqual(first["turn"], self.prepare(text, request=req)["turn"])
        self.assertNotIn("Personality", json.dumps(first))
        self.assertEqual(len(first["context"]["pad"]), 3)
        args = dict(turn=first["turn"], reply="明白了")
        self.call("commit", **args, memories=[draft("不存在的引文")], ok=False)
        self.call("commit", **args, appraisal=dict(source_quote=text, romance=1), ok=False)
        args.update(memories=[draft(text)], appraisal=dict(source_quote=text, emotion="happy",
                    intensity=2, warmth=2), attunement=dict(source_quote=text, intent="listen",
                    user_cue="白茶偏好"))
        response = self.call("commit", **args)
        self.assertGreater(response["axes"]["warmth"], 0.1)
        self.assertEqual(response["mood"], "happy")
        self.assertEqual(response["facts"], self.call("commit", **args)["facts"])
        fact, = response["facts"]
        notes = [dict(id=fact["id"], text=text, kind="preference")]
        turn = self.prepare("白茶", notes=notes)
        self.assertEqual(turn["context"]["evidence"][0]["text"], text)
        self.assertEqual(turn["context"]["recent_attunement"][0]["user_cue"], text)
        self.assertNotEqual(first["context"]["pad"], turn["context"]["pad"])
        self.call("commit", turn=turn["turn"], reply="好")
        review = self.prepare("白茶和岩茶", notes=notes, policy="review", emotion=False)
        context = review["context"]
        self.assertFalse({"relationship_note", "axes", "pad"} & context.keys())
        self.assertFalse(context["evidence"])
        self.assertNotIn("白茶偏好", json.dumps(context, ensure_ascii=False))
        self.assertEqual(context["current_facts"][0]["id"], fact["id"])
        self.call("commit", turn=review["turn"], reply="好", memories=[draft("岩茶")], ok=False)
        self.call("commit", turn=review["turn"], reply="好", appraisal=dict(source_quote="白茶"), ok=False)
        self.call("commit", turn=review["turn"], reply="好")
        again = self.prepare("岩茶", notes=notes)["context"]
        self.assertNotIn("岩茶", json.dumps(again, ensure_ascii=False))

    def test_public_guidance_is_unscoped_and_leaves_private_turn_pending(self):
        public = self.call("public-guidance", scoped=False)
        self.assertEqual(set(public), {"ok", "guidance"})
        self.assertIn("Never store an assistant's invention", public["guidance"])
        self.assertEqual(public["guidance"].count("conversational language"), 1)
        self.call("public-guidance", input="群消息", ok=False)
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        private = self.prepare("私人问题", persona="私人设定")
        self.assertEqual(self.call("public-guidance", scoped=False), public)
        self.assertEqual(self.rows("SELECT id,status FROM turns"), [(private["turn"], "pending")])
        self.call("commit", turn=private["turn"], reply="私聊回答")
        self.assertEqual(self.rows("SELECT id,status FROM turns"), [(private["turn"], "committed")])
        self.assertEqual(self.call("public-guidance", scoped=False), public)

    def test_trial_and_private_reply_instructions_are_request_local(self):
        public = self.call("public-guidance", scoped=False)
        self.assertEqual(self.call("trial-guidance", scoped=False), public)
        extra = "和我聊书时用短句。"
        trial = self.call("trial-guidance", scoped=False, replyInstructions=extra)
        self.assertEqual(trial, dict(ok=True, guidance=public["guidance"] + "\n" + extra))
        self.call("trial-guidance", replyInstructions=extra, ok=False)
        self.call("trial-guidance", scoped=False, input="没有会话", ok=False)
        self.call("public-guidance", scoped=False, replyInstructions=extra, ok=False)
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        private = self.prepare("私人提问", replyInstructions=extra)
        self.assertEqual(private["guidance"], trial["guidance"])
        self.assertNotIn(extra, json.dumps(private["context"], ensure_ascii=False))
        self.assertEqual(self.call("public-guidance", scoped=False), public)
        full = "短" * 2000
        self.assertTrue(self.call("trial-guidance", scoped=False, replyInstructions=full)["guidance"].endswith(full))
        for invalid in ("", "  ", full + "句", 0, None, {}):
            self.call("trial-guidance", scoped=False, replyInstructions=invalid, ok=False)
            self.prepare("无效", replyInstructions=invalid, ok=False)
        self.assertEqual(self.rows("SELECT id,status FROM turns"), [(private["turn"], "pending")])
        self.assertEqual(self.prepare("恢复默认")["guidance"], public["guidance"])

    def test_result_reads_latest_relationship_without_opening_or_writing_a_turn(self):
        now = int(datetime.now(timezone.utc).timestamp() * 1000)
        self.assertEqual(self.call("delivery-context", now=now)["context"], {})
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        self.call("delivery-context", now=now, input="不能模拟用户发言", ok=False)
        turn = self.prepare("只留在私聊的内容")
        self.call("commit", turn=turn["turn"], reply="私聊答复")
        pending = self.prepare("仍未说完")
        state = self.rows("SELECT state FROM characters")
        turns = self.rows("SELECT id,status FROM turns")
        view = self.call("delivery-context", now=now+60000, replyInstructions="别客套")
        self.assertIn("别客套", view["guidance"])
        self.assertEqual(set(view["context"]), {"axes","pad","relationship_note"})
        self.assertNotIn("私聊", str(view["context"]))
        self.assertEqual(self.call("delivery-context", now=now, id="another")["context"], {})
        self.assertEqual(self.rows("SELECT state FROM characters"), state)
        self.assertEqual(self.rows("SELECT id,status FROM turns"), turns)
        self.call("commit", turn=pending["turn"], reply="聊完了")

    def test_group_state_is_read_only_scoped_and_never_exports_private_data(self):
        self.assertEqual(self.call("public-state"), {"ok": True})
        self.assertFalse((self.root / "data" / self.scope["namespace"]).exists())
        self.call("public-state", input="不能注入群消息", ok=False)
        private = self.prepare("私聊内容", persona="私人设定")
        path = self.root / "data" / self.scope["namespace"] / self.scope["id"] / "brain.sqlite3"
        self.assertEqual(self.call("public-state", namespace=uid()), {"ok": True})
        self.assertEqual(self.call("public-state", id="another"), {"ok": True})
        with closing(sqlite3.connect(path)) as writer:
            initial = json.loads(writer.execute("SELECT state FROM characters").fetchone()[0])
            for pleasure, activity, hours, expected in [
                (0, 0, 0, "steady"), (0.5, 0.5, 0, "energized"), (-0.5, 0, 0, "subdued"),
                (-0.5, 0.5, 0, "tense"), (-0.5, 0.5, 48, "steady"),
            ]:
                raw = json.dumps(dict(initial, pad=[pleasure, activity, 0], at=initial["at"] - hours*3600))
                writer.execute("UPDATE characters SET state=?", (raw,))
                writer.commit()
                writer.execute("BEGIN IMMEDIATE")
                self.assertEqual(self.call("public-state"), {"ok": True, "state": expected})
                idle = self.call("idle-context", now=int(initial["at"] * 1000))
                self.assertEqual(idle["state"], expected)
                self.assertIn("subdued" if expected in ("subdued", "tense") else "steady", idle["guidance"])
                writer.rollback()
                self.assertEqual(self.rows("SELECT state FROM characters"), [(raw,)])
        self.assertEqual(self.rows("SELECT id,status FROM turns"), [(private["turn"], "pending")])
        self.call("commit", turn=private["turn"], reply="私聊回复")
        disabled = self.prepare("已暂停", emotion=False)
        self.assertEqual(self.call("public-state"), {"ok": True})
        self.call("abort", turn=disabled["turn"])

    def test_author_guidance_date_and_private_backlog(self):
        hidden = self.prepare("未授权的旧消息", policy="review")
        commit = self.call("commit", turn=hidden["turn"], reply="上次的私密回答")
        self.assertEqual(commit["assessment"], dict(appraisal="missing", attuned=False, replayed=False))
        self.assertNotIn("pending_analysis", json.dumps(commit))
        zone = timezone(timedelta(hours=8))
        before = datetime.now(zone).date().isoformat()
        turn = self.prepare("你好")
        self.assertIn(turn["context"]["current_date"], (before, datetime.now(zone).date().isoformat()))
        self.assertIn("Never store an assistant's invention", turn["guidance"])
        self.assertIn("conversational language", turn["guidance"])
        self.assertNotIn("guidance", turn["context"])
        for field in ("未授权", "私密回答", "pending_analysis", hidden["turn"]):
            self.assertNotIn(field, json.dumps(turn, ensure_ascii=False))
        # A host without a system zone database must still work with UTC-only
        # portable builds. If present, the SDK must use the journal's zone.
        sdk_zone = json.loads(self.rows("SELECT spec FROM characters")[0][0])["timezone"]
        import zoneinfo
        try:
            zoneinfo.ZoneInfo("Asia/Shanghai")
        except zoneinfo.ZoneInfoNotFoundError:
            self.assertIn(sdk_zone, ("UTC", "Asia/Shanghai"))
        else:
            self.assertEqual(sdk_zone, "Asia/Shanghai")

    def test_assessment_is_per_turn_not_a_default_mood(self):
        prompt = "累"
        turn = self.prepare(prompt)
        args = dict(turn=turn["turn"], reply="我听着。", attunement=dict(intent="listen",
            user_cue="一起去过冰岛", source_quote=prompt, uncertainty="陌生的猜测"),
            appraisal=dict(source_quote=prompt, emotion="tender", intensity=1))
        response = self.call("commit", **args)
        self.assertEqual(response["assessment"], dict(attuned=True, appraisal="applied", replayed=False))
        self.assertEqual(response["mood"], "tender")
        replay = self.call("commit", **args)
        self.assertTrue(replay["assessment"]["replayed"])
        self.assertNotIn("mood", replay)
        self.assertEqual(self.rows("SELECT count(*) FROM emotion_transitions"), [(1,)])
        next_turn = self.prepare("嗯")
        self.assertEqual(next_turn["context"]["recent_attunement"], [dict(intent="listen", user_cue=prompt)])
        self.assertNotIn("冰岛", json.dumps(next_turn, ensure_ascii=False))
        self.assertNotIn("猜测", json.dumps(next_turn, ensure_ascii=False))
        neutral = self.call("commit", turn=next_turn["turn"], reply="嗯。", appraisal=dict(source_quote="嗯"))
        self.assertEqual(neutral["assessment"], dict(attuned=False, appraisal="neutral", replayed=False))
        self.assertFalse({"mood", "axes"} & neutral.keys())
        move = self.prepare("放心")
        axis = self.call("commit", turn=move["turn"], reply="好", appraisal=dict(source_quote="放心", trust=1))
        self.assertEqual(axis["assessment"]["appraisal"], "applied")
        self.assertIn("axes", axis)
        self.assertNotIn("mood", axis)
        disabled = self.prepare("你好", emotion=False)
        receipt = self.call("commit", turn=disabled["turn"], reply="你好")
        self.assertEqual(receipt["assessment"], dict(attuned=False, appraisal="disabled", replayed=False))
        self.assertFalse({"mood", "axes"} & receipt.keys())

    def test_manual_sync_and_revisions(self):
        note = dict(id=uid(), text="我喜欢红茶", kind="preference")
        second = "我现在喜欢青茶"
        turn = self.prepare(second, notes=[note])
        current, = turn["context"]["current_facts"]
        self.assertEqual(current["id"], note["id"])
        change = dict(memory_id=note["id"], expected_revision=1, kind="superseded",
                      draft=draft(second, current["key"]))
        args = dict(turn=turn["turn"], reply="明白了")
        self.call("commit", **args, corrections=[dict(change, expected_revision=2)], ok=False)
        fact, = self.call("commit", **args, corrections=[change])["facts"]
        self.assertEqual((fact["id"], fact["revision"]), (note["id"], 2))
        note["text"] = second
        third = "以后喜欢喝黑茶"
        turn = self.prepare(third, notes=[note])
        change.update(expected_revision=2, draft=draft(third, current["key"]))
        self.call("commit", turn=turn["turn"], reply="好的", corrections=[change])
        note["text"] = third
        context = self.prepare("青茶", notes=[note])["context"]
        self.assertTrue(any(e.get("invalidated") for e in context["evidence"] if e["text"] == second))
        note["text"] = "我喝水"
        edited = self.prepare("青茶和黑茶", notes=[note])["context"]
        self.assertEqual(edited["current_facts"][0]["revision"], 4)
        self.assertNotIn("茶", json.dumps(edited, ensure_ascii=False))
        empty = self.prepare("我喝水")["context"]
        self.assertFalse(empty["current_facts"] or empty["evidence"])

    def test_current_feedback_only(self):
        first = self.prepare("别再提", policy="review")
        self.assertNotIn("reaction_feedback", first["context"])
        self.call("abort", turn=first["turn"])
        prior = self.prepare("这次懂我了，私密片段", policy="review")
        self.assertNotIn("reaction_feedback", prior["context"])
        self.call("commit", turn=prior["turn"], reply="私密回复", attunement=dict(
            intent="listen", source_quote="私密片段", user_cue="私密解读"))
        for text, label in (("别再提", "boundary"), ("别给我建议", "rejected_strategy"),
                            ("你理解错了", "correction"), ("谢谢你听我说", "acceptance")):
            with self.subTest(label=label):
                req = uid()
                response = self.prepare(text, request=req, policy="review")
                context = response["context"]
                self.assertEqual(context["reaction_feedback"], label)
                self.assertEqual(context["recent_attunement"], [{"intent": "listen"}])
                payload = json.dumps(context, ensure_ascii=False)
                for value in ("私密", prior["turn"], text, "source_quote", "previous_turn_id"):
                    self.assertNotIn(value, payload)
                self.assertEqual(self.prepare(text, request=req, policy="review")["turn"],
                                 response["turn"])
                self.assertEqual(self.rows("SELECT previous_turn_id,label FROM reaction_links"),
                                 [(prior["turn"], label)])
                self.call("abort", turn=response["turn"])
                self.assertEqual(self.rows("SELECT * FROM reaction_links"), [])
        self.stop()
        self.start()
        feedback = self.prepare("你误会了")
        self.assertEqual(feedback["context"]["reaction_feedback"], "correction")
        self.assertNotIn("私密", json.dumps(feedback, ensure_ascii=False))
        self.call("commit", turn=feedback["turn"], reply="了解")
        follow = self.prepare("继续", policy="review")["context"]
        self.assertNotIn("reaction_feedback", follow)
        self.assertNotIn("你误会了", json.dumps(follow, ensure_ascii=False))
        for scope in ({"id": "new-other"}, {"namespace": uid()}):
            self.assertNotIn("reaction_feedback", self.prepare("你误会了", **scope)["context"])

    def test_response_style_sources_and_revocation(self):
        habit = dict(id=uid(), text="先听我说完", kind="boundary", style=True)
        ordinary = dict(id=uid(), text="不要透露我的住址", kind="boundary")
        notes = [ordinary, habit]
        req = uid()
        first = self.prepare("聊天", notes=notes, request=req)
        self.assertEqual(first["context"]["response_style"], [habit["text"]])
        (source,), = self.rows("SELECT memory_id FROM dsh_alias WHERE note_id=?", habit["id"])
        self.assertNotEqual(source, habit["id"])
        self.assertNotIn(source, json.dumps(first))

        def expected(revision):
            return [dict(kind="prefer", when="", text=habit["text"],
                         sources=[dict(memory_id=source, revision=revision)])]

        self.assertEqual(self.style(), (1, expected(1)))
        self.stop()
        self.start()
        retried = self.prepare("聊天", notes=notes, request=req)
        self.assertEqual(retried["turn"], first["turn"])
        self.assertEqual(retried["context"]["response_style"], [habit["text"]])
        self.call("commit", turn=first["turn"], reply="好")
        review = self.prepare("继续", notes=notes, policy="review")["context"]
        self.assertEqual(review["response_style"], [habit["text"]])
        self.assertEqual(self.style(), (1, expected(1)))
        for scope in ({"id": "new-other"}, {"namespace": uid()}):
            self.assertNotIn("response_style", self.prepare("继续", **scope)["context"])
        habit["text"] = "先说结论"
        changed = self.prepare("继续", notes=notes)["context"]
        self.assertEqual(changed["response_style"], [habit["text"]])
        self.assertNotIn("先听我说完", json.dumps(changed, ensure_ascii=False))
        self.assertEqual(self.style(), (2, expected(2)))
        # Revoking the habit leaves a plain boundary, with no active style rule.
        habit.pop("style")
        self.assertNotIn("response_style", self.prepare("继续", notes=notes)["context"])
        self.assertEqual(self.style(), (3, []))
        habit["style"] = True
        self.prepare("继续", notes=notes)
        self.assertEqual(self.style(), (4, expected(2)))
        # Deleted or expired notes are omitted by the authoritative host snapshot.
        cleared = self.prepare("继续", notes=[ordinary])["context"]
        self.assertNotIn("response_style", cleared)
        self.assertNotIn(habit["text"], json.dumps(cleared, ensure_ascii=False))
        self.assertEqual(self.style(), (5, []))
        self.stop()
        self.start()
        self.assertNotIn("response_style", self.prepare("继续", notes=[ordinary])["context"])
        self.assertEqual(self.style(), (5, []))

    def test_conditional_style_changes_without_rewriting_source(self):
        habit = dict(id=uid(), text="接着追问", kind="boundary", style=True)
        for version, kind in enumerate(("prefer", "avoid", "perception", "response", "intensity", "example"), 1):
            habit.update(styleKind=kind, styleWhen="我在倾诉时")
            context = self.prepare("你好", notes=[habit])["context"]
            value = dict(kind=kind, when=habit["styleWhen"], text=habit["text"])
            self.assertEqual(context["response_style"], [value])
            self.assertEqual(context["current_facts"], [])
            (source,), = self.rows("SELECT memory_id FROM dsh_alias WHERE note_id=?", habit["id"])
            self.assertEqual(self.style(), (version, [dict(value, sources=[dict(memory_id=source, revision=1)])]))
        habit["styleWhen"] = "我有疑问时"
        result = self.prepare("再聊", notes=[habit], policy="review")
        self.assertEqual(result["context"]["response_style"][0]["when"], habit["styleWhen"])
        self.assertNotIn("我在倾诉时", json.dumps(result, ensure_ascii=False))
        self.assertEqual(self.style()[0], 7)
        habit.pop("styleWhen")
        context = self.prepare("再聊", notes=[habit])["context"]
        self.assertEqual(context["response_style"], [dict(kind="example", when="", text=habit["text"])])
        self.assertEqual(self.style()[0], 8)

    def test_response_style_limits_and_validation(self):
        notes = [dict(id=uid(), text=f"相处习惯{i}", kind="boundary", style=True)
                 for i in range(16)]
        context = self.prepare("聊天", notes=notes)["context"]
        self.assertEqual(context["response_style"], [note["text"] for note in notes])
        for change in (dict(kind="preference"), dict(style="true"), dict(style=False, styleWhen="倾诉时"),
                       dict(styleKind="unknown"), dict(styleWhen=None), dict(styleWhen="长" * 121),
                       dict(text="长" * 121)):
            self.prepare("聊天", notes=[dict(notes[0], **change)], ok=False)
        self.prepare("聊天", notes=notes + [dict(notes[0], id=uid())], ok=False)
        revision, rules = self.style()
        self.assertEqual((revision, len(rules)), (1, 16))
        text = "我喜欢白茶"
        turn = self.prepare(text, notes=notes)
        fact, = self.call("commit", turn=turn["turn"], reply="好", journalAt=MIDNIGHT, memories=[draft(text)])["facts"]
        for i, note in enumerate(notes):
            note.update(text=f"{i:02}" + '"云' * 59, styleKind="avoid", styleWhen="听歌" * 60)
        ordinary = dict(id=fact["id"], kind="preference", text=text)
        context = self.prepare("白茶", notes=[*notes, ordinary])["context"]
        payload = json.dumps(context, ensure_ascii=False, separators=(",", ":"))
        self.assertLessEqual(len(payload), 3600)
        self.assertTrue(0 < len(context["response_style"]) < 16)
        for i, rule in enumerate(context["response_style"]):
            self.assertEqual(rule, dict(kind="avoid", when=notes[i]["styleWhen"], text=notes[i]["text"]))
        self.assertEqual(context["evidence"][0]["text"], text)
        self.assertEqual([item["text"] for item in context["current_facts"]], [text])

    def test_pending_recovery_and_isolation(self):
        req = uid()
        old = self.prepare("上一次", request=req)["turn"]
        self.stop()
        self.start()
        self.assertEqual(self.prepare("上一次", request=req)["turn"], old)
        new = self.prepare("新一轮")["turn"]
        self.call("commit", turn=old, reply="不应提交", ok=False)
        self.call("abort", turn=new, id="new-other", ok=False)
        self.call("abort", turn=new, namespace=uid(), ok=False)
        self.call("abort", turn=new)
        self.call("commit", turn=new, reply="不应提交", ok=False)
        self.prepare("新一轮", id="new-other")
        self.call("delete")
        self.call("delete")
        folder = self.root / "data" / self.scope["namespace"]
        self.assertFalse((folder / self.scope["id"]).exists())
        self.assertTrue((folder / "new-other/brain.sqlite3").is_file())

    def test_missing_projection_and_budget(self):
        text = "我的代号是 O'Brien"
        change = draft(text, "name'; DROP TABLE characters; --")
        turn = self.prepare(text)
        fact, = self.call("commit", turn=turn["turn"], reply="好", memories=[change])["facts"]
        note = dict(id=fact["id"], text=text, kind="preference")
        same = self.prepare(text, notes=[note])
        repeated = self.call("commit", turn=same["turn"], reply="好", memories=[change])
        self.assertEqual(repeated["facts"], [])
        # An interrupted host write leaves the SDK ahead of the authoritative roster.
        self.stop()
        self.start()
        notes = [dict(id=uid(), text=f"第{i}条" + "云朵" * 190, kind="event") for i in range(256)]
        context = self.prepare("我的代号和云朵", notes=notes)["context"]
        payload = json.dumps(context, ensure_ascii=False, separators=(",", ":"))
        self.assertNotIn("O'Brien", payload)
        self.assertLessEqual(len(payload), 3600)
        self.assertTrue(context["current_facts"])
        expected = {note["id"]: note["text"] for note in notes}
        for fact in context["current_facts"]:
            self.assertEqual(fact["text"], expected[fact["id"]])
            self.assertEqual(fact["category"], "event")

    def test_reject_hardlinks_and_path_escape(self):
        for bad in ({"id": "../x"}, {"id": "q" * 120}, {"namespace": "../x"}, {"request": "x"}):
            self.prepare("test", ok=False, **bad)
        if sys.platform == "win32":
            self.prepare("test", id="con", ok=False)
        folder = self.root / "data" / self.scope["namespace"] / "new-hardlink"
        folder.mkdir(parents=True)
        sentinel = self.root / uid()
        sentinel.write_text("untouched")
        os.link(sentinel, folder / "brain.sqlite3")
        self.call("delete", id=folder.name, ok=False)
        self.assertEqual(sentinel.read_text(), "untouched")

    def test_reject_symlinks(self):
        target = self.root / uid()
        target.mkdir()
        folder = self.root / "data" / self.scope["namespace"]
        folder.mkdir(parents=True, exist_ok=True)
        link = folder / "new-linked"
        try:
            link.symlink_to(target, target_is_directory=True)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Creating symlinks needs Windows Developer Mode")
            raise
        self.prepare("test", id=link.name, ok=False)
        self.call("delete", id=link.name, ok=False)
        self.assertFalse(list(target.iterdir()))
        link.unlink()
        link.mkdir()
        sentinel = target / "file"
        sentinel.write_text("untouched")
        (link / "brain.sqlite3-wal").symlink_to(sentinel)
        self.prepare("test", id=link.name, ok=False)
        self.assertEqual(sentinel.read_text(), "untouched")


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0], "-v"])
