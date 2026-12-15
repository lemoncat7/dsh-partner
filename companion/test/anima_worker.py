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

    def call(self, op, *, ok=True, **data):
        payload = {**self.scope, "op": op, **data}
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

    def test_journal_explicit_grant_and_rollover(self):
        # Upgrading does not opt in review/legacy/transient conversations.
        for mode, grant in (("automatic", {}), ("review", {"journalAt": MIDNIGHT})):
            turn = self.prepare("我喜欢橘子", policy=mode)
            self.call("commit", turn=turn["turn"], reply="好的", **grant)
        self.assertFalse(self.call("days")["days"])
        self.assertFalse(self.call("recall")["recent"])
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
        self.assertEqual(turn["context"]["recent_attunement"][0]["user_cue"], "白茶偏好")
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

    def test_response_style_limits_and_validation(self):
        notes = [dict(id=uid(), text=f"相处习惯{i}", kind="boundary", style=True)
                 for i in range(12)]
        context = self.prepare("聊天", notes=notes)["context"]
        self.assertEqual(context["response_style"], [note["text"] for note in notes[:8]])
        for invalid in (dict(notes[0], kind="preference"), dict(notes[0], style="true")):
            self.prepare("聊天", notes=[invalid], ok=False)
        revision, rules = self.style()
        self.assertEqual((revision, len(rules)), (1, 8))
        for note in notes:
            note["text"] += '"云"' * 130
        context = self.prepare("聊天", notes=notes)["context"]
        payload = json.dumps(context, ensure_ascii=False, separators=(",", ":"))
        self.assertLessEqual(len(payload), 3600)
        self.assertTrue(0 < len(context["response_style"]) < 8)
        for i, rule in enumerate(context["response_style"]):
            self.assertEqual(rule, notes[i]["text"])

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
