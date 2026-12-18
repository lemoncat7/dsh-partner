"""Isolated JSON-lines adapter for the local Anima Brain host SDK."""

import json
import os
import re
import sqlite3
import stat
import sys
import tempfile
import time
import unicodedata
import zoneinfo
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4


def require(condition):
    if not condition:
        raise ValueError


def offline(event, args):
    if event in {"socket.connect", "socket.bind", "socket.getaddrinfo", "socket.sendto"}:
        raise PermissionError


def load_sdk():
    require(len(sys.argv) == 4 and sys.argv[1] in ("--check", "--serve"))
    root = Path(sys.argv[2]).resolve(strict=True)
    sha = sys.argv[3]
    require(re.fullmatch("[0-9a-f]{40}", sha))
    source = root / "versions" / sha / "src"
    deps = root / "deps"
    require((source / "companion_engine" / "__init__.py").is_file() and deps.is_dir())
    sys.addaudithook(offline)
    sys.path[:] = [p for p in sys.path if not p.endswith(("site-packages", "dist-packages"))]
    sys.path.extend((str(source), str(deps)))
    # Prefer the packaged UTC data on all hosts, including those without a system tzdb.
    zones = deps / "tzdata/zoneinfo"
    if zones.parent.is_dir():
        require((zones / "UTC").is_file())
        zoneinfo.reset_tzpath((str(zones), *zoneinfo.TZPATH))
    return root


os.umask(0o077)
output = sys.stdout.buffer
sys.stderr = sys.stdout = open(os.devnull, "w")
ROOT = load_sdk()
from companion_engine import BrainConfig, CharacterSpec, CommitRequest, Conflict, Engine, MemoryAutomation, NotFound
from companion_engine.runtime import Runtime, Settings


def uuid(value):
    require(isinstance(value, str) and str(UUID(value)) == value)
    return value


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def database(root, namespace, character, create):
    require(re.fullmatch("[a-z0-9-]{1,80}", character))
    if sys.platform == "win32":
        require(not Path(character).is_reserved())
    folder = root
    for component in ("data", uuid(namespace), character):
        folder /= component
        if create:
            folder.mkdir(mode=0o700, exist_ok=True)
        try:
            info = folder.lstat()
        except FileNotFoundError:
            continue
        require(stat.S_ISDIR(info.st_mode) and not reparse_point(info))
    # SQLite opens its own sidecars. Refuse links and special files before opening any.
    files = [folder / ("brain.sqlite3" + ext) for ext in ("", "-wal", "-shm", "-journal")]
    for path in files:
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not reparse_point(info))
    return files


def reparse_point(info):
    return getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


KINDS = {"fact": "identity", "preference": "preference", "relationship": "relationship",
         "event": "event", "boundary": "boundary"}
UI_KIND = {"identity": "fact", "emotional": "fact", "style": "preference",
           "goal": "event", "date": "event"}
STYLE_LIMIT = 16
STYLE_KINDS = ("prefer", "avoid", "perception", "response", "intensity", "example")
ZONE = timezone(timedelta(hours=8))
try:
    SDK_ZONE = zoneinfo.ZoneInfo("Asia/Shanghai").key
except zoneinfo.ZoneInfoNotFoundError:
    # Older portable runtimes ship only UTC. Keep the journal and visible
    # local date on UTC+8 even if the host has no timezone database.
    SDK_ZONE = "UTC"
REPLY_STYLE = BrainConfig().reply_instructions
CHANNELS = ("qq", "wechat", "matrix", "mattermost")


def reply_guidance(guidance, data):
    instructions = REPLY_STYLE
    if "replyInstructions" in data:
        extra = data["replyInstructions"]
        require(isinstance(extra, str) and extra.strip() and len(extra) <= 2000)
        # Request-local only. A private preference must never change the
        # shared runtime or the defaults used by public conversations.
        instructions = BrainConfig(reply_instructions=REPLY_STYLE + "\n" + extra).reply_instructions
    return guidance + "\n" + instructions


def init_journal(db):
    # Each DB is already scoped to one namespace and character. Index the
    # original SDK turns in place. A confirmed channel exchange has no pending
    # SDK turn, and must never reserve or interrupt the host conversation.
    db.execute("CREATE TABLE IF NOT EXISTS dsh_days("
               "day TEXT PRIMARY KEY,status TEXT NOT NULL,text TEXT NOT NULL,"
               "version INTEGER NOT NULL,count INTEGER NOT NULL,visible INTEGER NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS dsh_events("
               "key TEXT PRIMARY KEY,day TEXT NOT NULL,at INTEGER NOT NULL,source TEXT NOT NULL,"
               "turn_id TEXT UNIQUE REFERENCES turns(id) ON DELETE CASCADE,"
               "prompt TEXT,reply TEXT,visible INTEGER NOT NULL)")
    db.execute("CREATE INDEX IF NOT EXISTS dsh_day_events ON dsh_events(day,at,key) WHERE visible=1")
    db.execute("CREATE INDEX IF NOT EXISTS dsh_recent ON dsh_events(at,key) WHERE visible=1")
    # Seek directly past a busy room. Keep room traffic out of this index.
    db.execute("CREATE INDEX IF NOT EXISTS dsh_private_recent ON dsh_events(source,at,key) "
               "WHERE visible=1 AND (source='main' OR source='direct')")
    db.execute("CREATE INDEX IF NOT EXISTS dsh_pending ON dsh_days(day) WHERE status='pending'")
    # Keep the event layout compatible with older workers. Only new channel
    # events have a display label. No account identifiers or transcript copy.
    db.execute("CREATE TABLE IF NOT EXISTS dsh_event_channels("
               "event_key TEXT PRIMARY KEY REFERENCES dsh_events(key) ON DELETE CASCADE,"
               "channel TEXT NOT NULL) WITHOUT ROWID")
    db.execute("CREATE INDEX IF NOT EXISTS dsh_note_sources ON memories(source_turn_id,owner,character_id) "
               "WHERE source_turn_id IS NOT NULL")


def day(value):
    require(isinstance(value, str) and date.fromisoformat(value).isoformat() == value)
    return value


def record(db, key, at, source, prompt=None, reply=None, turn=None, channel=None):
    require(type(at) is int and 0 < at < 253402272000000)
    when = datetime.fromtimestamp(at // 1000, ZONE).date().isoformat()
    if turn is None:
        require(isinstance(key, str) and re.fullmatch("[a-f0-9]{64}", key))
        require(source in ("main", "direct", "group"))
        require(isinstance(prompt, str) and prompt.strip() and len(prompt) <= 16000)
        require(isinstance(reply, str) and len(reply) <= 16000 and
                (reply == "" if source == "group" else reply.strip()))
    added = db.execute(
        "INSERT INTO dsh_events VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(key) DO NOTHING",
        (key, when, at, source, turn, prompt, reply),
    )
    if not added.rowcount:
        return  # The digest also survives a user-requested deletion.
    if channel is not None:
        db.execute("INSERT INTO dsh_event_channels VALUES(?,?)", (key, channel))
    db.execute(
        "INSERT INTO dsh_days VALUES(?,'pending','',1,1,1) ON CONFLICT(day) DO UPDATE SET "
        "status=CASE WHEN status='edited' AND visible THEN status ELSE 'pending' END,"
        "text=CASE WHEN status='edited' AND visible THEN text ELSE '' END,"
        "version=version+1,count=CASE WHEN visible=0 THEN "
        "(SELECT count(*) FROM dsh_events WHERE day=excluded.day AND visible=1) ELSE count+1 END,visible=1",
        (when,),
    )


def normalized(text):
    value = unicodedata.normalize("NFKC", text).casefold()
    return "".join(c for c in value if c.isalnum()) or value.strip()


def invalidate(db, texts=(), at=None, turns=()):
    """Forget the matching evidence, not the rest of the day's conversation."""
    require(at is None or (type(at) is int and 0 < at < 2**53))
    for text in texts:
        require(isinstance(text, str) and text.strip() and len(text) <= 16000)
    patterns = {normalized(text) for text in texts}
    reset = not (patterns or turns or at)

    def matches(text):
        if reset:
            return True
        if not patterns or not text:
            return False
        value = normalized(text)
        return any(p in value for p in patterns)

    # Only explicit changes need a text scan. References may occur later
    # than the source, even in a different conversation.
    revoked = [(r["day"], r["key"], r["turn_id"]) for r in db.execute(EVENTS)
               if reset or r["at"] == at or r["turn_id"] in turns or
               matches(r["prompt"]) or matches(r["reply"])]
    affected = {r["day"] for r in db.execute("SELECT day,text FROM dsh_days WHERE visible=1")
                if matches(r["text"])}
    affected.update(when for when, _, _ in revoked)
    db.executemany("UPDATE dsh_events SET visible=0,prompt=NULL,reply=NULL WHERE key=?",
                   ((key,) for _, key, _ in revoked))
    db.executemany("DELETE FROM dsh_visible WHERE turn_id=?", ((t,) for _, _, t in revoked if t))
    for when in affected:
        # Bump version even when sources remain, fencing an in-flight
        # summary. Already generated text stays in the owner's history.
        left = db.execute("SELECT count(*) FROM dsh_events WHERE day=? AND visible=1", (when,)).fetchone()[0]
        db.execute(
            "UPDATE dsh_days SET version=version+1,"
            "visible=CASE WHEN status IN ('pending','failed') AND ?>0 THEN 1 ELSE 0 END,"
            "count=CASE WHEN status IN ('pending','failed') THEN ? ELSE count END,"
            "status=CASE WHEN status IN ('pending','failed') AND ?=0 THEN 'deleted' ELSE status END WHERE day=?",
            (left, left, left, when),
        )


def listed_days(db, before, pending=False):
    upper = day(before) if before is not None else "9999-12-31"
    require(type(pending) is bool)
    condition = "status='pending'" if pending else "status!='deleted'"
    return [dict(row) for row in db.execute(
        "SELECT day AS date,CASE WHEN status='edited' THEN 'ready' ELSE status END AS status,"
        "text,count,version FROM dsh_days WHERE " + condition + " AND day<? ORDER BY day DESC LIMIT 60",
        (upper,),
    )]


def check_version(db, data):
    when = day(data["date"])
    require(type(data["version"]) is int and 0 < data["version"] < 2**53)
    row = db.execute("SELECT version,status,visible,count FROM dsh_days WHERE day=?", (when,)).fetchone()
    if not row or row["status"] == "deleted" or row["version"] != data["version"]:
        raise Conflict
    return when, row


def save_day(db, data):
    when, row = check_version(db, data)
    status, text = data["status"], data["text"]
    require(status in ("ready", "failed", "edited", "deleted"))
    require(isinstance(text, str) and len(text) <= 600 and
            (text.strip() if status in ("ready", "edited") else text == ""))
    if status in ("deleted", "edited"):
        db.execute("DELETE FROM dsh_visible WHERE turn_id IN "
                   "(SELECT turn_id FROM dsh_events WHERE day=? AND visible=1)", (when,))
        db.execute("UPDATE dsh_events SET visible=0,prompt=NULL,reply=NULL "
                   "WHERE day=? AND visible=1", (when,))
    elif not row["visible"] or row["status"] not in ("pending", "failed"):
        raise Conflict
    db.execute("UPDATE dsh_days SET status=?,text=?,version=version+1,visible=? WHERE day=?",
               (status, text.strip(), int(status != "deleted"), when))


def excerpt(text, size):
    if len(text) <= size:
        return text
    return text[:size - 1] + "…"


def pair(row, size):
    prompt, reply = row["prompt"], row["reply"]
    split = max(size // 2, size - len(reply))
    prompt = excerpt(prompt, split)
    return dict(at=row["at"], source=row["source"], prompt=prompt,
                reply=excerpt(reply, size - len(prompt)))


# The explicit day grant is separate from long-term fact evidence. A
# question can appear in a day's conversation without becoming a user fact.
VISIBLE_EVENTS = (
    "FROM dsh_events e "
    "LEFT JOIN turns t ON t.id=e.turn_id "
    "WHERE e.visible=1 AND (e.turn_id IS NULL OR t.status='committed') "
)
EVENTS = (
    "SELECT e.key,e.day,e.at,e.source,e.turn_id,coalesce(t.user_message,e.prompt) AS prompt,"
    "coalesce(t.assistant_reply,e.reply) AS reply " + VISIBLE_EVENTS
)


def history(engine, character, data):
    """Owner-only journal excerpts, independent of the current DSH session."""
    limit = data.get("limit", 32)
    require(type(limit) is int and limit in (4, 32))
    boundary, params = "", ()
    if "before" in data:
        # Never send the channel digest or native SDK turn id to the client.
        # A late delivery can have a larger rowid but an earlier timestamp.
        before = data["before"]
        if not engine or type(before) is not int or not 0 < before < 2**53:
            raise Conflict
        cursor = engine.db.execute("SELECT e.at,e.key " + VISIBLE_EVENTS + "AND e.rowid=?",
                                   (before,)).fetchone()
        if not cursor:
            raise Conflict
        boundary, params = "AND (e.at,e.key)<(?,?) ", tuple(cursor)
    if not engine:
        return {"turns": []}

    rows = engine.db.execute(
        "SELECT e.rowid AS seq,e.at,e.source,"
        "substr(coalesce(t.user_message,e.prompt),1,601) AS prompt,"
        "substr(coalesce(t.assistant_reply,e.reply),1,601) AS reply,"
        "(SELECT channel FROM dsh_event_channels WHERE event_key=e.key) AS channel,"
        "(SELECT json_group_array(coalesce(a.note_id,m.id)) FROM memories m "
        "LEFT JOIN dsh_alias a ON a.memory_id=m.id "
        "WHERE m.source_turn_id=e.turn_id AND m.owner=? AND m.character_id=?) AS ids "
        + VISIBLE_EVENTS + boundary + "ORDER BY e.at DESC,e.key DESC LIMIT ?",
        (engine.owner, character, *params, limit + 1),
    )
    turns = []
    for row in rows:
        if len(turns) == limit:
            return {"turns": turns, "before": turns[-1]["seq"]}
        item = dict(seq=row["seq"], at=row["at"], source=row["source"],
                    prompt=excerpt(row["prompt"], 600),
                    reply="" if row["source"] == "group" else excerpt(row["reply"], 600))
        if row["channel"] in CHANNELS:
            item["channel"] = row["channel"]
        ids = json.loads(row["ids"])
        if ids:
            item["noteIds"] = ids
        turns.append(item)
    return {"turns": turns}


def sources(db, data):
    when, row = check_version(db, data)
    version = row["version"]
    require(type(data.get("claim", False)) is bool)
    if data.get("claim"):
        # A crash after dispatch has an unknown model charge. Require a
        # manual retry, and reject duplicate dispatches on the same version.
        save_day(db, dict(date=when, version=version, status="failed", text=""))
        version += 1
    if not row["visible"] or row["status"] == "edited":
        return {"items": [], "version": version}
    # Sample by position across busy days, including both endpoints. Select
    # the keys first so even a very large day fetches at most 60 transcripts.
    rows = db.execute(
        "WITH ranked AS (SELECT key,row_number() OVER (ORDER BY at,key)-1 AS n "
        "FROM dsh_events WHERE day=? AND visible=1) " + EVENTS +
        "AND e.key IN (SELECT key FROM ranked WHERE n=0 OR n*59/? > (n-1)*59/?) "
        "ORDER BY e.at,e.key LIMIT 60",
        (when, max(1, row["count"] - 1), max(1, row["count"] - 1)),
    ).fetchall()
    return {"items": [pair(item, 12000 // len(rows)) for item in rows], "version": version}


def recall(engine, context=None):
    db = engine.db
    recent = []
    # Raw private messages can cross into DSH only through its separately
    # authorized, time-limited continuity window. Summaries are per character.
    scope = "AND e.source!='direct' AND e.at<=? " if context is not None else ""
    params = (int(time.time() * 1000),) if context is not None else ()
    for row in db.execute(EVENTS + scope + "ORDER BY e.at DESC,e.key DESC LIMIT ?", (*params, engine.recent_turns)):
        # Cross-check the SDK's actual recent window for native turns. Its
        # public recent_turns entries omit IDs, so text alone cannot grant access.
        if context is not None and row["turn_id"] and not any(
            (r["user_message"], r["assistant_reply"]) == (row["prompt"], row["reply"])
            for r in context.recent_turns
        ):
            continue
        item = pair(row, 300)
        if context is None and row["source"] == "direct":
            item["key"] = row["key"]  # for the channel binding check only
        recent.append(item)
    summaries = [dict(row) for row in db.execute(
        "SELECT day AS date,text FROM dsh_days WHERE visible=1 AND status IN ('ready','edited') "
        "ORDER BY day DESC LIMIT 2"
    )]
    return {"recent": recent[::-1], "summaries": summaries[::-1]}


def sync(engine, character, notes):
    """The roster is authoritative even after an interrupted projection or expiry."""
    require(isinstance(notes, list) and len(notes) <= 256)
    for note in notes:
        require(note["kind"] in KINDS and isinstance(note["text"], str)
                and 1 <= len(note["text"]) <= 400 and note["text"].strip() == note["text"])
        require(type(note.get("style", False)) is bool)
        if note.get("style"):
            when = note.get("styleWhen", "")
            require(note["kind"] == "boundary" and len(note["text"]) <= 120
                    and note.get("styleKind", "prefer") in STYLE_KINDS
                    and isinstance(when, str) and len(when) <= 120 and when.strip() == when)
        else:
            require("styleKind" not in note and "styleWhen" not in note)
    require(sum(note.get("style", False) for note in notes) <= STYLE_LIMIT)
    active = {uuid(note["id"]): note for note in notes}
    require(len(active) == len(notes))
    aliases, retired, origins = {}, [], set()
    rows = engine.db.execute(
        "SELECT m.id,m.key,m.revision,m.category,m.text,m.source_turn_id,coalesce(a.note_id,m.id) AS ui "
        "FROM memories m LEFT JOIN dsh_alias a ON m.id=a.memory_id "
        "WHERE m.owner=? AND m.character_id=?", (engine.owner, character)
    ).fetchall()
    for row in rows:
        note = active.pop(row["ui"], None)
        if note is not None:
            kind = UI_KIND.get(row["category"], row["category"])
            if (note["text"], note["kind"]) == (row["text"], kind):
                aliases[row["id"]] = (row["ui"], row["category"], row["revision"])
                continue
            revised = engine.correct_memory(character, row["id"], {
                "key": row["key"], "text": note["text"], "source_quote": note["text"],
                "category": KINDS[note["kind"]],
            }, expected_revision=row["revision"])
            aliases[revised.id] = (row["ui"], revised.category, revised.revision)
        else:
            engine.delete_memory(character, row["id"], expected_revision=row["revision"])
        retired.append(row["text"])
        if row["source_turn_id"]:
            origins.add(row["source_turn_id"])
    if retired:
        # Older installations have no per-source day grant. Maintain their
        # original conservative revocation semantics for unindexed evidence.
        engine.db.execute("DELETE FROM dsh_visible WHERE NOT EXISTS "
                          "(SELECT 1 FROM dsh_events e WHERE e.turn_id=dsh_visible.turn_id)")
        invalidate(engine.db, retired, turns=origins)
    for ui, note in active.items():
        memory = engine.remember(character, {
            "key": "dsh." + ui, "text": note["text"], "source_quote": note["text"],
            "category": KINDS[note["kind"]],
        })
        engine.db.execute("INSERT INTO dsh_alias VALUES(?,?)", (memory.id, ui))
        aliases[memory.id] = (ui, memory.category, memory.revision)
    return aliases, sync_style(engine, character, aliases, notes)


def sync_style(engine, character, aliases, notes):
    # Only confirmed habits in the current roster snapshot can authorize a rule.
    # A manual note's UI id can differ from the SDK memory id required by set_style.
    sources = {ui: {"memory_id": mid, "revision": revision}
               for mid, (ui, category, revision) in aliases.items() if category == "boundary"}
    rules = []
    for note in notes:
        if note.get("style"):
            rules.append({"kind": note.get("styleKind", "prefer"), "when": note.get("styleWhen", ""),
                          "text": note["text"], "sources": [sources[note["id"]]]})
    current = engine.continuity.style(character)
    # The SDK hides stale sources when reading. Remove them from storage as well.
    if current["stale_rules"] or current["rules"] != rules:
        engine.continuity.set_style(character, {"rules": rules}, expected_revision=current["revision"])
    return rules


def axes(state):
    return {k: state["axes"][k] for k in ("trust", "warmth", "familiarity", "tension")}


def compact(engine, ctx, aliases, rules):
    local_date = ctx.current_date if SDK_ZONE == "Asia/Shanghai" else datetime.now(ZONE).date().isoformat()
    result = {"current_date": local_date, "current_facts": [], "recent_attunement": [], "evidence": []}
    if ctx.character_state:
        result.update(relationship_note=ctx.relationship_note, axes=axes(ctx.character_state),
                      pad=ctx.character_state["pad"])

    def add(field, item, limit, budget=3600):
        items = result[field]
        if len(items) < limit:
            items.append(item)
            if len(encode(result)) > budget:
                items.pop()

    # The SDK links explicit feedback in this message to the last committed turn.
    # Never copy its quote, previous turn id or historical feedback into the prompt.
    label = ctx.reaction_feedback.get("label")
    if label in ("boundary", "rejected_strategy", "correction", "acceptance"):
        result["reaction_feedback"] = label
    if rules and ctx.response_style.get("rules") == rules:
        result["response_style"] = []
        # Leave room for evidence and facts. Keep a condition attached to its
        # rule, and never forward the SDK's memory IDs or source revisions.
        for rule in ctx.response_style["rules"]:
            value = rule["text"] if rule["kind"] == "prefer" and not rule["when"] else {
                key: rule[key] for key in ("kind", "when", "text")
            }
            add("response_style", value, STYLE_LIMIT, budget=2400)

    # SDK order prioritizes pinned boundaries, corrections and lexical matches.
    facts = {m.id: {"key": m.key, "text": m.text, "revision": m.revision} for m in ctx.memories}
    for fact in ctx.continuity.get("current_facts", []):
        facts.setdefault(fact["id"], {k: fact[k] for k in ("key", "text", "revision")})
    style_ids = {source["memory_id"] for rule in rules for source in rule["sources"]}
    items = [{**item, "id": aliases[mid][0], "category": aliases[mid][1]}
             for mid, item in facts.items() if mid in aliases and mid not in style_ids]
    for item in items[:4]:
        add("current_facts", item, 10)

    def visible(item):
        return engine.db.execute("SELECT 1 FROM dsh_visible WHERE turn_id=?",
                                 (item["turn_id"],)).fetchone()

    automatic = ctx.character.memory_policy == "automatic"
    invalid = {update["source_id"] for update in ctx.continuity.get("knowledge_updates", [])}
    for item in ctx.recent_attunement:
        interpretation = item["interpretation"]
        prior = {"intent": interpretation["intent"]}
        if automatic and visible(item) and item["turn_id"] + ":user" not in invalid:
            # Only source_quote is checked by the SDK against the speaker's
            # own text. Older user_cue fields can contain model inventions.
            prior["user_cue"] = interpretation["source_quote"]
        add("recent_attunement", prior, 2)
        if len(result["recent_attunement"]) == 2:
            break
    if automatic:
        for item in ctx.evidence:
            if item["speaker"] != "user" or item.get("partial_source") or not visible(item):
                continue
            evidence = {"speaker": "user", "text": item["text"]}
            if item.get("knowledge_updates"):
                evidence.update(invalidated=True, knowledge_updates=item["knowledge_updates"])
            add("evidence", evidence, 3)
    for item in items[4:]:
        add("current_facts", item, 10)
    if automatic:
        # Newest items receive the remaining budget after confirmed facts,
        # cited evidence and attunement. Present them in chronological order.
        for key, values in recall(engine, ctx).items():
            result[key] = []
            for value in reversed(values):
                size = len(result[key])
                add(key, value, len(values))
                # Keep a chronological suffix. An older, shorter answer
                # cannot take a newer, omitted answer's place on the clock.
                if key == "recent" and len(result[key]) == size:
                    break
            if result[key]:
                result[key].reverse()
            else:
                del result[key]
    return result


def abort(engine, character, turn):
    # Keep the official aborted marker for idempotency without keeping a
    # transcript of a cancelled request in the partner's active database.
    engine.abort_turn(character, turn)
    engine.db.execute("DELETE FROM reaction_links WHERE turn_id=?", (turn,))
    engine.db.execute("UPDATE turns SET user_message='' WHERE owner=? AND character_id=? "
                      "AND id=? AND status='aborted'", (engine.owner, character, turn))


def last_visible_time(db, source, now):
    row = db.execute("SELECT e.at " + VISIBLE_EVENTS +
                     "AND e.source=? AND e.at<=? ORDER BY e.at DESC,e.key DESC LIMIT 1",
                     (source, now)).fetchone()
    return row[0] if row else 0


def prepare(runtime, character, data):
    engine = runtime.engine
    request = uuid(data["request"])
    require(data["policy"] in ("automatic", "review") and type(data["emotion"]) is bool)
    spec = CharacterSpec(id=character, name=data["name"], persona=data["persona"],
                         memory_policy=data["policy"], relationship_enabled=data["emotion"],
                         romance_enabled=False, timezone=SDK_ZONE)
    existing = engine.characters()
    if not existing:
        runtime.create_character(spec)
    else:
        require(len(existing) == 1 and existing[0].id == character)
        pending = engine.pending_turn(character)
        if pending and pending["request_id"] != request:
            abort(engine, character, pending["id"])
        elif pending and existing[0] != spec:
            raise Conflict
        if existing[0] != spec:
            engine.update_character(spec)
    aliases, rules = sync(engine, character, data["notes"])
    ctx = runtime.prepare(character, data["input"], request)
    # SDK guidance and reply preferences do not compete with the bounded evidence
    # budget. Never forward the full context (including pending_analysis).
    context = compact(engine, ctx, aliases, rules)
    result = {"turn": ctx.turn_id, "context": context, "guidance": reply_guidance(ctx.response_guidance, data)}
    # A busy group or the context budget can displace the main conversation.
    # Recover its clock only, never a transcript outside the SDK window.
    if spec.memory_policy == "automatic" and not any(
            r["source"] == "main" for r in context.get("recent", ())):
        at = last_visible_time(engine.db, "main", int(time.time() * 1000))
        if at:
            result["lastMainAt"] = at
    return result


def commit(runtime, character, data):
    engine = runtime.engine
    turn = uuid(data["turn"])
    spec = engine.characters()[0]
    request = CommitRequest(assistant_reply=data["reply"], appraisal=data.get("appraisal"),
                            attunement=data.get("attunement"), memories=data.get("memories", []),
                            corrections=data.get("corrections", []))
    if request.memories or request.corrections:
        require(spec.memory_policy == "automatic")
    prior, obsolete = {}, set()
    for correction in request.corrections:
        ui = uuid(correction.memory_id)
        prior[correction.draft.key] = ui
        alias = engine.db.execute("SELECT memory_id FROM dsh_alias WHERE note_id=?", (ui,)).fetchone()
        if alias:
            correction.memory_id = alias[0]
        old = engine.db.execute("SELECT source_turn_id FROM memories WHERE id=?",
                                (correction.memory_id,)).fetchone()
        if old and old[0]:
            obsolete.add(old[0])
    receipt = runtime.commit(character, turn, request)
    if not receipt["replayed"] and spec.memory_policy == "automatic":
        if obsolete:
            invalidate(engine.db, turns=obsolete)
        if not data.get("transient"):
            engine.db.execute("INSERT INTO dsh_visible VALUES(?)", (turn,))
        if "journalAt" in data:
            record(engine.db, turn, data["journalAt"], "main", turn=turn, channel=data.get("channel"))
    facts = []
    # A reinforcement also gets a receipt but retains its original source turn.
    for row in engine.db.execute(
        "SELECT coalesce(a.note_id,m.id) AS id,m.key,m.revision,m.text,m.category,m.source_quote "
        "FROM memories m LEFT JOIN dsh_alias a ON m.id=a.memory_id "
        "WHERE m.owner=? AND m.character_id=? AND m.source_turn_id=?",
        (engine.owner, character, turn),
    ):
        fact = dict(row)
        if fact["key"] in prior and prior[fact["key"]] != fact["id"]:
            fact["previousId"] = prior[fact["key"]]
        facts.append(fact)
    status = receipt["continuity_status"]
    appraisal = request.appraisal if status["character_appraisal_recorded"] else None
    outcome = "missing" if status["relationship_enabled"] else "disabled"
    if appraisal:
        changed = any((appraisal.intensity, appraisal.trust, appraisal.warmth,
                       appraisal.tension, appraisal.disclosure))
        outcome = "applied" if changed else "neutral"
    result = {"facts": facts, "assessment": {"attuned": status["attunement_recorded"],
              "appraisal": outcome, "replayed": receipt["replayed"]}}
    if outcome == "applied" and not receipt["replayed"]:
        result["axes"] = axes(engine.relationship(character)["state"])
        # Zero intensity carries no PAD movement, even when an axis moved.
        if appraisal.intensity:
            result["mood"] = appraisal.emotion
    return result


def state_snapshot(db, namespace, character, now, private, delivery=False):
    from companion_engine import emotion
    row = db.execute(
        "SELECT state FROM characters WHERE owner=? AND id=? "
        "AND json_extract(spec,'$.relationship_enabled')=1 "
        "AND json_extract(spec,'$.memory_policy') IN ('automatic','review')",
        (namespace, character),
    ).fetchone()
    if not row:
        return {}
    raw = json.loads(row[0])
    current = emotion.decayed(raw, now)
    pad = current["pad"]
    if pad[0] < -0.15:
        state = "tense" if pad[1] > 0.25 else "subdued"
    else:
        state = "energized" if pad[1] > 0.25 else "steady"
    result = {"state": state}
    if private:
        guidance = emotion.note(raw, now, romance_enabled=False)
        if len(guidance) <= 640:
            result["guidance"] = guidance
        if delivery:
            return {"axes": axes(current), "pad": pad, "relationship_note": result.get("guidance", "")}
    return result


def read_snapshot(path, namespace, character, idle_at=None, *, delivery=False):
    # Neither a group nor an idle moment is a user turn. Do not open an SDK
    # Engine, run migrations, switch the live conversation or advance state.
    private = idle_at is not None
    if not path.exists():
        return {"recent": []} if private and not delivery else {}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.1)) as db:
        db.execute("BEGIN")
        result = state_snapshot(db, namespace, character, idle_at / 1000 if private else time.time(), private, delivery)
        if delivery or not private:
            return result
        result["recent"] = []
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dsh_events'").fetchone():
            return result
        # Only a timestamp can cross from a channel-only exchange. Native
        # private turns with a main journal grant are eligible as main.
        latest = max(last_visible_time(db, source, idle_at) for source in ("main", "direct"))
        if latest:
            result["lastPrivateAt"] = latest
        rows = db.execute(
            "SELECT e.at,coalesce(t.user_message,e.prompt) AS prompt " + VISIBLE_EVENTS +
            "AND e.source='main' AND e.at>? AND e.at<=? AND length(coalesce(t.user_message,e.prompt)) BETWEEN 1 AND 240 "
            "ORDER BY e.at DESC,e.key DESC LIMIT 3",
            (idle_at - 7 * 86400000, idle_at),
        ).fetchall()
        result["recent"] = [dict(source="main", at=at, prompt=prompt) for at, prompt in reversed(rows)]
        return result


class Worker:
    def __init__(self, root):
        self.root = root
        self.runtime = None

    def close(self):
        if self.runtime:
            self.runtime.engine.close()
            self.runtime = None

    def handle(self, data):
        if data == {"op": "public-guidance"} or data["op"] == "trial-guidance":
            # Trial allows only this draft's preferences. Neither operation
            # opens a database or looks at another pending, private turn.
            require(set(data) <= {"op", "replyInstructions"})
            from companion_engine.guidance import RESPONSE_GUIDANCE
            return {"guidance": reply_guidance(RESPONSE_GUIDANCE, data)}
        op, character, namespace = data["op"], data["id"], data["namespace"]
        if op == "public-state":
            require(set(data) == {"op", "id", "namespace"})
            return read_snapshot(database(self.root, namespace, character, False)[0], namespace, character)
        if op == "delivery-context":
            # No user input or journal read. A receipt must not reserve a
            # turn, re-score a relationship or replay a private transcript.
            from companion_engine.guidance import RESPONSE_GUIDANCE
            require(set(data) <= {"op", "id", "namespace", "now", "replyInstructions"})
            now = data.get("now")
            require(type(now) is int and 0 < now < 253402272000000)
            path = database(self.root, namespace, character, False)[0]
            return {"context": read_snapshot(path, namespace, character, now, delivery=True),
                    "guidance": reply_guidance(RESPONSE_GUIDANCE, data)}
        if op == "idle-context":
            require(set(data) == {"op", "id", "namespace", "now"})
            require(type(data["now"]) is int and 0 < data["now"] < 253402272000000)
            return read_snapshot(database(self.root, namespace, character, False)[0], namespace, character, data["now"])
        require(op in ("prepare", "commit", "abort", "delete", "days", "sources", "save",
                       "invalidate", "recall", "record", "history"))
        if op in ("record", "commit") and "channel" in data:
            require(data["channel"] in CHANNELS)
        create = op in ("prepare", "record")
        files = database(self.root, namespace, character, create)
        path = files[0]
        if op == "delete":
            self.close()
            for file in files:
                file.unlink(missing_ok=True)
            if path.parent.exists():
                path.parent.rmdir()
            return {}
        if not create and not path.exists():
            if op == "history":
                return history(None, character, data)
            if op == "days":
                return {"days": []}
            if op == "recall":
                return {"recent": [], "summaries": []}
            if op == "invalidate":
                return {}
            raise NotFound
        if not self.runtime or self.runtime.engine.database != path or not path.exists():
            self.close()
            engine = Engine(path, owner=namespace, recent_turns=6, context_chars=80000)
            try:
                engine.db.execute("CREATE TABLE IF NOT EXISTS dsh_alias(memory_id TEXT PRIMARY KEY "
                                  "REFERENCES memories(id) ON DELETE CASCADE,note_id TEXT UNIQUE)")
                engine.db.execute("CREATE TABLE IF NOT EXISTS dsh_visible(turn_id TEXT PRIMARY KEY "
                                  "REFERENCES turns(id) ON DELETE CASCADE)")
                init_journal(engine.db)
                self.runtime = Runtime(engine, Settings(reader_enabled=False),
                                       default_automation=MemoryAutomation())
            except Exception:
                engine.close()
                raise
        engine = self.runtime.engine
        # The worker processes one request at a time. A deferred read
        # transaction keeps pagination consistent without reserving the
        # writer lock while another process commits a conversation.
        if op in ("history", "days", "recall"):
            with engine.db:
                engine.db.execute("BEGIN")
                if op == "history":
                    return history(engine, character, data)
                if op == "days":
                    return {"days": listed_days(engine.db, data.get("before"), data.get("pending", False))}
                return recall(engine)
        # SDK operations nest with savepoints. Project and commit the whole request atomically.
        with engine._transaction():
            if op == "record":
                record(engine.db, data["key"], data["at"], data["source"], data["prompt"], data["reply"],
                       channel=data.get("channel"))
                return {}
            if op == "sources":
                return sources(engine.db, data)
            if op == "save":
                save_day(engine.db, data)
                return {}
            if op == "invalidate":
                invalidate(engine.db, [data["text"]] if "text" in data else [], data.get("at"))
                return {}
            if op == "prepare":
                return prepare(self.runtime, character, data)
            if op == "commit":
                return commit(self.runtime, character, data)
            abort(engine, character, uuid(data["turn"]))
            return {}


def check():
    from datetime import timedelta
    import ssl
    import httpx

    require(zoneinfo.ZoneInfo("UTC").utcoffset(None) == timedelta(0))
    # Verify the bundled CA independently of any certificates on this development host.
    ca = ROOT / "deps/certifi/cacert.pem"
    tls = ssl.create_default_context(cadata=ca.read_text(encoding="ascii") if ca.parent.is_dir() else None)
    require(tls.cert_store_stats()["x509_ca"] > 0)
    # Check lazily imported transport modules too. No outbound request.
    with httpx.Client(verify=tls, trust_env=False):
        pass
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE VIRTUAL TABLE search USING fts5(text)")
        db.execute("INSERT INTO search VALUES ('anima')")
        require(db.execute("SELECT text FROM search WHERE search MATCH 'anima'").fetchone())
    with tempfile.TemporaryDirectory() as root:
        worker = Worker(Path(root).resolve())
        scope = {"namespace": str(uuid4()), "id": "new-check"}

        def start(text, notes):
            return worker.handle(dict(scope, op="prepare", request=str(uuid4()), name="Check",
                                      persona="Test", policy="automatic", emotion=True,
                                      input=text, notes=notes))

        try:
            notes = []
            for revision, text in enumerate(("我喜欢红茶", "现在我喜欢绿茶"), 1):
                turn = start(text, notes)
                if revision == 1:
                    snapshot = worker.handle(dict(scope, op="idle-context", now=int(time.time() * 1000)))
                    require(snapshot["guidance"] and snapshot["recent"] == [])
                draft = dict(key="tea", text=text, source_quote=text, category="preference")
                changes = {"memories": [draft]}
                if notes:
                    changes = {"corrections": [dict(memory_id=notes[0]["id"], expected_revision=1,
                                                     kind="superseded", draft=draft)]}
                response = worker.handle(dict(scope, op="commit", turn=turn["turn"], reply="好",
                                              attunement=dict(intent="listen", user_cue="偏好",
                                                              source_quote=text),
                                              appraisal=dict(emotion="warm", intensity=2, warmth=1,
                                                             source_quote=text), **changes))
                fact, = response["facts"]
                require(fact["revision"] == revision and response["axes"]["warmth"] > 0.1)
                notes = [dict(id=fact["id"], kind="preference", text=text)]
            worker.close()
            reopened = start("我喜欢什么茶", notes)
            recalled, = reopened["context"]["current_facts"]
            require(recalled["id"] == fact["id"] and recalled["revision"] == 2
                    and recalled["text"] == text and len(reopened["context"]["pad"]) == 3)
            require(any(e["text"] == text for e in reopened["context"]["evidence"])
                    and reopened["context"]["recent_attunement"][0]["intent"] == "listen")
            worker.handle(dict(scope, op="abort", turn=reopened["turn"]))
            require(worker.runtime.engine.pending_turn(scope["id"]) is None)
            require(worker.runtime.engine.db.execute("SELECT user_message FROM turns WHERE id=?",
                                                     (reopened["turn"],)).fetchone()[0] == "")
            habit = dict(id=str(uuid4()), kind="boundary", style=True, text="先说结论")
            feedback = start("你理解错了", [*notes, habit])
            require(feedback["context"]["reaction_feedback"] == "correction"
                    and feedback["context"]["response_style"] == [habit["text"]])
            worker.handle(dict(scope, op="abort", turn=feedback["turn"]))
            cleared = start("继续", notes)
            require("response_style" not in cleared["context"]
                    and "reaction_feedback" not in cleared["context"])
            worker.handle(dict(scope, op="abort", turn=cleared["turn"]))
        finally:
            worker.close()


def serve():
    worker = Worker(ROOT)
    stream = sys.stdin.buffer
    limit = 1024 * 1024
    try:
        while line := stream.readline(limit + 1):
            try:
                if len(line) > limit:
                    while line and not line.endswith(b"\n"):
                        line = stream.readline(limit)
                    raise ValueError
                result = {"ok": True, **worker.handle(json.loads(line))}
            except Conflict:
                result = {"ok": False, "error": "conflict"}
            except NotFound:
                result = {"ok": False, "error": "missing"}
            except (ValueError, KeyError, TypeError):
                result = {"ok": False, "error": "invalid"}
            except Exception:
                result = {"ok": False, "error": "engine"}
            output.write(encode(result).encode("utf-8") + b"\n")
            output.flush()
    finally:
        worker.close()


if sys.argv[1] == "--check":
    check()
else:
    serve()
