"""Self-check for the Phase 0 reference implementation.

    python tools/refimpl/selfcheck.py

Every expectation below is derived by hand from the profile's rules (balances,
order statuses, codes, executed lists, delta counts) or from byte strings typed
out by hand and hashed with hashlib directly.  Nothing here is pasted from the
implementation's own output.
"""
import hashlib
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import mwref as m                                   # noqa: E402
from run_scenario import load_scenario, run_scenario, dump_golden  # noqa: E402

CHECKS = 0
FAILURES = []


def check(cond, label):
    global CHECKS
    CHECKS += 1
    if not cond:
        FAILURES.append(label)
        print("FAIL: " + label)


def eq(actual, expected, label):
    check(actual == expected, "%s: expected %r, got %r" % (label, expected, actual))


def sha(b):
    return hashlib.sha256(b).hexdigest()


def rejects(data, label):
    try:
        m.strict_parse(data)
    except m.StrictError:
        check(True, label)
    else:
        check(False, "strict_parse should reject: " + label)


def accepts(data, expected, label):
    try:
        eq(m.strict_parse(data), expected, label)
    except m.StrictError as e:
        check(False, "strict_parse should accept: %s (%s)" % (label, e))


NA, INS, EXP = "NOT_AVAILABLE", "INSUFFICIENT", "EXPIRED"
INV, ACC, DUP, REUSED, BUSY, TICKED = ("INVALID_DECLARATION", "ACCEPTED", "DUPLICATE",
                                       "KEY_REUSED", "BUSY", "TICKED")

K1_TEXT = (b'{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":['
           b'{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},'
           b'{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}')
K1_DIGEST = "5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9"

G1_PARAMS_CANON = (
    b'{"balances":{"A":"10","B":"0","G":"0"},"height":"2","lifespanEnd":"1000",'
    b'"limits":{"maxAdmissionsPerTick":"16","maxCommandBytes":"8192",'
    b'"maxLiveOrdersPerPrincipal":"16","maxLiveOrdersWorld":"256","maxOpsPerStage":"8",'
    b'"maxSpanTicks":"64","maxStages":"8","rootBudget":"128","tickBudget":"128"},'
    b'"principals":{"pA":["A"],"pB":["B"]},"resource":"grain","schema":"g1-params-v1",'
    b'"width":"3"}')
GEN_CANON = b'{"id":"g1","version":"1"}'
RULES_CANON = b'{"id":"r1","version":"1"}'


# ---------------------------------------------------------------------------
# (a) canon / parser / R1 unit checks
# ---------------------------------------------------------------------------

def unit_checks():
    k1 = m.strict_parse(K1_TEXT)
    eq(m.payload_digest(k1), K1_DIGEST, "known vector payloadDigest(k1)")
    eq(sha(b'["request-v1",' + m.c1(k1) + b']'), K1_DIGEST, "known vector via raw sha256")
    reordered = m.strict_parse(
        b' {"plan":[{"ops":[{"qty":"3","to":"B","kind":"TRANSFER","resource":"grain"}],'
        b'"after":"0"},{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain",'
        b'"qty":"2"}]}],"expiresTick":"9","actor":"A","key":"k\\u0031",'
        b'"schema":"command-v1"}\r\n')
    eq(m.payload_digest(reordered), K1_DIGEST, "field order / whitespace / escapes do not matter")
    changed = m.strict_parse(K1_TEXT.replace(b'"qty":"3"', b'"qty":"4"'))
    check(m.payload_digest(changed) != K1_DIGEST, "changing qty changes the digest")

    # C1 serialisation (S1.3)
    eq(m.c1({"b": [None, True, False, ""], "a": {}, "B": []}),
       b'{"B":[],"a":{},"b":[null,true,false,""]}', "c1 key order and literals")
    eq(m.c1("\x00\x1f\"\\\b\t\n\f\r\x7f" + chr(0x2028) + chr(0x2029) + "\xe9/"),
       b'"\\u0000\\u001f\\"\\\\\\b\\t\\n\\f\\r\x7f\xe2\x80\xa8\xe2\x80\xa9\xc3\xa9/"',
       "c1 string escaping")
    eq(m.c1(" ~"), b'" ~"', "c1 printable ASCII untouched")
    for bad, label in ((1, "int"), (1.5, "float"), ({"k": 0}, "nested int"),
                       ("e" + chr(0x301), "non-NFC"), ("\ud800", "lone surrogate"),
                       ({"": "x"}, "empty key"), ({"\xe9": "x"}, "non-ASCII key"),
                       ({"a\tb": "x"}, "control char in key")):
        try:
            m.c1(bad)
            check(False, "c1 should reject " + label)
        except m.StrictError:
            check(True, "c1 rejects " + label)
    eq(m.H("x"), sha(b'["x"]'), "H with no items")
    eq(m.H("row", "clock", "clock", {"id": "clock", "tick": "0"}),
       sha(b'["row","clock","clock",{"id":"clock","tick":"0"}]'), "H row example")

    # strict parsing (S1.2)
    rejects(b'{"a":1}', "number token")
    rejects(b'{"a":-1}', "negative number token")
    rejects(b'[0]', "number in array")
    rejects(b'1', "top-level number")
    rejects(b'{"a":"x","a":"x"}', "duplicate key, equal values")
    rejects(b'{"a":"x","\\u0061":"y"}', "duplicate key after unescaping")
    rejects(b'\xef\xbb\xbf{"a":"x"}', "BOM")
    rejects(b'{"a":"e\xcc\x81"}', "non-NFC raw bytes")
    rejects(b'{"a":"e\\u0301"}', "non-NFC via escape")
    rejects(b'{"a":"\\ud800"}', "lone high surrogate escape")
    rejects(b'{"a":"\\udc00"}', "lone low surrogate escape")
    rejects(b'{"a":"\\ud800x"}', "high surrogate followed by non-escape")
    rejects(b'{"a":"\\udc00\\ud800"}', "reversed surrogate pair")
    rejects(b'{"a":"\xed\xa0\x80"}', "UTF-8 encoded surrogate")
    rejects(b'{"a":"\xff"}', "invalid UTF-8")
    rejects(b'{"a":"\xc0\xaf"}', "overlong UTF-8")
    rejects(b'{"\xc3\xa9":"x"}', "non-ASCII key")
    rejects(b'{"":"x"}', "empty key")
    rejects(b'{"a\\tb":"x"}', "control character in key")
    rejects(b'{"a":"x"} x', "trailing data")
    rejects(b'{"a":"x",}', "trailing comma")
    rejects(b'{"a":"\x01"}', "unescaped control character")
    rejects(b'{"a":"\\x"}', "bad escape")
    rejects(b"{'a':'x'}", "single quotes")
    rejects(b'', "empty input")
    rejects(b'{"a":NaN}', "NaN")
    rejects(b'[' * 17 + b']' * 17, "depth 17")
    nested = []
    for _ in range(15):
        nested = [nested]
    accepts(b'[' * 16 + b']' * 16, nested, "depth 16")
    accepts(b'{"a":"\\ud83d\\ude00"}', {"a": "\U0001F600"}, "escaped surrogate pair")
    accepts(b' \t\r\n{ "a" : [ true , false , null , "\\u00e9\\/" ] } \n',
            {"a": [True, False, None, "\xe9/"]}, "whitespace and escapes")
    accepts(b'"x"', "x", "top-level string")
    accepts(b'{"a":"\xc3\xa9"}', {"a": "\xe9"}, "NFC non-ASCII value")

    # scalar types (S1.1)
    for s, ok in (("0", True), ("10", True), ("01", False), ("", False), ("-1", False),
                  ("+1", False), ("1\n", False), ("9223372036854775807", True),
                  ("9223372036854775808", False), (chr(0x663), False)):
        eq(m.is_int_string(s), ok, "IntString %r" % s)
    for s, ok in (("0", True), ("-0", False), ("-1", True), ("-01", False),
                  ("-9223372036854775808", True), ("-9223372036854775809", False),
                  ("9223372036854775808", False)):
        eq(m.is_signed_int_string(s), ok, "SignedIntString %r" % s)
    for s, ok in (("A", True), ("o/1", True), ("sys/router", True), ("a" * 64, True),
                  ("a" * 65, False), (".a", False), ("", False), ("a b", False),
                  ("a\n", False), ("k-dup", True), ("\xe9", False)):
        eq(m.is_id(s), ok, "Id %r" % s)

    # cost (S6.3)
    plan = k1["plan"]
    eq((m.stage_cost(plan, 0), m.stage_cost(plan, 1), m.root_cost(plan)), (7, 2, 9), "k1 cost")

    # digests and R1 from hand-typed canonical bytes (S2, S3)
    gen = sha(b'["gen-v1",' + GEN_CANON + b']')
    rules = sha(b'["rules-v1",' + RULES_CANON + b']')
    eq(m.GEN_DIGEST, gen, "genDigest")
    eq(m.RULES_DIGEST, rules, "rulesDigest")
    draw = sha(('["draw-v1","' + "0" * 64 + '","' + gen + '","terrain","1,1","0","0"]').encode())
    eq(m.draw_hex("0" * 64, gen, "terrain", "1,1", "0", "0"), draw, "drawHex")
    eq(m.draw64("0" * 64, gen, "terrain", "1,1", "0", "0"), int(draw[:16], 16), "draw64")
    eq(m.draw_bit("0" * 64, gen, "terrain", "1,1", "0", "0"), int(draw[15], 16) & 1, "bit")


# ---------------------------------------------------------------------------
# independent (naive) hash tree, serialising with the stdlib encoder
# ---------------------------------------------------------------------------

def jcs(v):
    """Independent canonical form; valid for the ASCII-only records used here."""
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def h2(*items):
    return sha(jcs(list(items)))


def naive_root(domain, tables, shuffle_seed=None):
    names = list(tables.t)
    pairs = []
    for name in sorted(names):
        rows = list(tables.t[name].values())
        if shuffle_seed is not None:
            random.Random(shuffle_seed).shuffle(rows)
        buckets = {"%02x" % i: [] for i in range(256)}
        for key, row in rows:
            buckets[h2("bucket", name, key)[:2]].append((jcs(key), key, h2("row", name, key, row)))
        hashes = []
        for b in sorted(buckets):
            members = sorted(buckets[b], key=lambda t: t[0])
            hashes.append(h2("bucket-v1", name, b, [[k, rh] for _, k, rh in members]))
        pairs.append([name, h2("table-v1", name, hashes)])
    return h2("root-v1", domain, pairs)


def shuffled_copy(tables, seed):
    rnd = random.Random(seed)
    other = m.Tables(())
    names = list(tables.t)
    rnd.shuffle(names)
    for name in names:
        items = list(tables.t[name].items())
        rnd.shuffle(items)
        other.t[name] = dict(items)
    return other


# ---------------------------------------------------------------------------
# scenario harness
# ---------------------------------------------------------------------------

def scenario_path(name):
    return os.path.join(ROOT, "fixtures", "scenarios", name + ".json")


def bal(world):
    res = world.params["resource"]
    return tuple(int(world.state.get("balance", [a, res])["qty"]) for a in ("A", "B", "G"))


def pos(world):
    out = []
    for a in ("A", "B"):
        b = world.state.get("body", a)
        out.append((int(b["x"]), int(b["y"])))
    return tuple(out)


def run(name):
    """Run a scenario; returns (golden, world, trace) with one trace entry per step."""
    scn = load_scenario(scenario_path(name))
    trace = []

    def observe(index, kind, result, world):
        entry = {"kind": kind, "code": result["code"], "bal": bal(world), "pos": pos(world),
                 "deltas": len(world.deltas), "head": world.head()}
        if kind == "tick":
            entry["executed"] = [(e["jobId"], e["outcome"], e["reason"], e["deltaSeq"])
                                 for e in result["executed"]]
        trace.append(entry)

    golden, world = run_scenario(scn, observe)
    return scn, golden, world, trace


def generic_checks(name, scn, golden, world, trace):
    """Invariants that hold for every scenario, whatever its content."""
    g = golden["genesis"]
    eq(len(golden["steps"]), len(trace), name + ": one output element per expanded step")
    prev = {"commitNo": "0", "tick": "0", "stateRoot": g["stateRoot"],
            "controlRoot": g["controlRoot"], "logHead": g["logHead"]}
    total0 = sum(int(v) for v in scn["params"]["balances"].values())
    for i, (out, tr) in enumerate(zip(golden["steps"], trace)):
        cur = {k: out[k] for k in prev}
        if out["code"] in (ACC, TICKED):
            eq(int(cur["commitNo"]), int(prev["commitNo"]) + 1, "%s[%d] commitNo +1" % (name, i))
            check(cur["logHead"] != prev["logHead"], "%s[%d] logHead advances" % (name, i))
            check(cur["controlRoot"] != prev["controlRoot"], "%s[%d] controlRoot changes" % (name, i))
        else:
            eq(cur, prev, "%s[%d] rejected/duplicate input leaves the head untouched" % (name, i))
        if out["code"] == TICKED:
            eq(int(cur["tick"]), int(prev["tick"]) + 1, "%s[%d] tick +1" % (name, i))
        else:
            eq(cur["tick"], prev["tick"], "%s[%d] tick unchanged" % (name, i))
            eq(cur["stateRoot"], prev["stateRoot"], "%s[%d] accept never touches state" % (name, i))
        eq(sum(tr["bal"]), total0, "%s[%d] resource total conserved" % (name, i))
        check(min(tr["bal"]) >= 0, "%s[%d] no negative balance" % (name, i))
        prev = cur
    # commit chain, record shape, independent serialisation
    head = m.ZERO64
    for no, rec in enumerate(world.commits):
        eq(rec["commitNo"], str(no), "%s commit %d numbering" % (name, no))
        eq(m.c1(rec), jcs(rec), "%s commit %d: c1 == independent serialiser" % (name, no))
        head = sha(b'["commit-v1","' + head.encode() + b'",' + jcs(rec) + b']')
        eq(world.commit_hashes[no], head, "%s commit %d hash chain" % (name, no))
        eq(set(rec), {"commitNo", "kind", "tickBefore", "tickAfter", "cutoff", "input",
                      "executed", "deltas", "control", "stateRoot", "controlRoot", "rules"},
           "%s commit %d field set" % (name, no))
    eq(world.log_head, head, name + " logHead is the last commitHash")
    eq(world.commits[0]["control"], [], name + " genesis commit lists no control rows")
    # deltas
    listed = [d for rec in world.commits for d in rec["deltas"]]
    eq(listed, [sha(b'["delta-v1",' + jcs(d) + b']') for d in world.deltas],
       name + " deltaDigests in commit order")
    for n, d in enumerate(world.deltas):
        eq(d["deltaSeq"], str(n + 1), name + " deltaSeq is gapless")
        eq((d["class"], d["rng"], d["rules"]), ("V", [], m.RULES_DIGEST), name + " delta constants")
        for ch in d["changes"]:
            check(ch["table"] in m.STATE_TABLES and ch["before"] != ch["after"],
                  name + " delta change is a real state-row change")
    # roots: independent tree, insertion-order insensitivity
    eq(world.state_root(), naive_root("state", world.state, 7), name + " stateRoot vs naive tree")
    eq(world.control_root(), naive_root("control", world.control, 11),
       name + " controlRoot vs naive tree")
    eq(m.domain_root("state", shuffled_copy(world.state, 3)), world.state_root(),
       name + " stateRoot insensitive to row insertion order")
    eq(m.domain_root("control", shuffled_copy(world.control, 5)), world.control_root(),
       name + " controlRoot insensitive to row insertion order")
    # determinism and golden file
    golden2, _, = run_scenario(load_scenario(scenario_path(name)))
    eq(dump_golden(golden2), dump_golden(golden), name + " is deterministic")
    gpath = os.path.join(ROOT, "fixtures", "golden", name + ".json")
    if os.path.exists(gpath):
        with open(gpath, "rb") as f:
            eq(f.read(), dump_golden(golden).encode("utf-8"), name + " golden file is current")
    else:
        print("note: %s has no golden file yet" % name)


def expect_steps(name, trace, expected):
    """expected: list of (code, tick, (A,B,G), executed-or-None)."""
    eq(len(trace), len(expected), name + ": number of steps")
    for i, (tr, ex) in enumerate(zip(trace, expected)):
        code, tick, balances, executed = ex
        eq(tr["code"], code, "%s[%d] code" % (name, i))
        eq(tr["head"]["tick"], str(tick), "%s[%d] tick" % (name, i))
        eq(tr["bal"], balances, "%s[%d] balances A/B/G" % (name, i))
        if executed is not None:
            eq(tr["executed"], executed, "%s[%d] executed" % (name, i))


def expect_orders(name, golden, expected):
    """expected: {orderId: (status, pc, reason)}."""
    actual = {k: (v["status"], v["pc"], v["reason"]) for k, v in golden["final"]["orders"].items()}
    eq(actual, expected, name + ": final orders")


def ok(job, seq):
    return (job, "ok", None, str(seq))


def failed(job, reason):
    return (job, "failed", reason, None)


def expired(job):
    return (job, "expired", EXP, None)


def cjob(job, outcome):
    return (job, outcome, None, None)


# ---------------------------------------------------------------------------
# scenarios
# ---------------------------------------------------------------------------

def check_s1():
    name = "s1-genesis"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(golden["steps"], [], name + ": no steps")
    eq(scn["seed"], "0" * 64, name + ": G1 seed")
    eq(m.c1(scn["params"]), G1_PARAMS_CANON, name + ": G1 params canonical bytes")
    g = golden["genesis"]
    gen = sha(b'["gen-v1",' + GEN_CANON + b']')
    rules = sha(b'["rules-v1",' + RULES_CANON + b']')
    pdig = sha(b'["params-v1",' + G1_PARAMS_CANON + b']')
    eq((g["genDigest"], g["rulesDigest"], g["paramsDigest"]), (gen, rules, pdig),
       name + ": digests from hand-typed bytes")
    eq({t: len(world.state.t[t]) for t in world.state.t},
       {"actor": 3, "balance": 3, "body": 2, "cell": 6}, name + ": state row counts")
    eq({t: len(world.control.t[t]) for t in world.control.t},
       {"authority": 2, "clock": 1, "counters": 1, "decision": 0, "inbox": 0, "job": 0,
        "order": 0, "rules": 1}, name + ": control row counts")
    for x in range(3):
        eq(world.state.get("cell", "%d,0" % x), {"x": str(x), "y": "0", "passable": True},
           name + ": upper row passable")
        key = "%d,1" % x
        d = sha(('["draw-v1","' + "0" * 64 + '","' + gen + '","terrain","' + key + '","0","0"]').encode())
        eq(world.state.get("cell", key), {"x": str(x), "y": "1", "passable": int(d[15], 16) % 2 == 0},
           name + ": lower cell %s from an independent draw" % key)
    eq(world.state.get("actor", "G"),
       {"actorId": "G", "kind": "org", "status": "active", "capabilities": ["transfer"]},
       name + ": actor G")
    eq(world.state.get("actor", "A")["capabilities"], ["move", "transfer"], name + ": caps sorted")
    eq(world.state.get("body", "B"),
       {"actorId": "B", "x": "1", "y": "0", "born": "0", "end": "1000"}, name + ": body B")
    eq(world.state.get("body", "G"), None, name + ": G has no body")
    eq(world.state.get("balance", ["G", "grain"]),
       {"actorId": "G", "resource": "grain", "qty": "0"}, name + ": zero balance row kept")
    eq(world.control.get("authority", ["pA", "A"]),
       {"principalId": "pA", "actorId": "A", "ops": ["cancel", "command"], "fromTick": "0",
        "untilTick": None, "revision": "0"}, name + ": authority row")
    eq(world.control.get("authority", ["pA", "B"]), None, name + ": no cross authority")
    eq(world.control.get("rules", "rules"),
       {"id": "rules", "gen": gen, "rules": rules, "params": pdig, "canon": "c1", "rng": "r1",
        "effectiveTick": "0"}, name + ": rules row")
    rec = world.commits[0]
    eq((rec["kind"], rec["tickBefore"], rec["tickAfter"], rec["cutoff"], rec["executed"],
        rec["deltas"], rec["rules"]), ("genesis", "0", "0", "0", [], [], rules),
       name + ": genesis commit fields")
    eq(rec["input"], {"seed": "0" * 64, "params": scn["params"], "gen": gen, "rules": rules},
       name + ": genesis commit input")
    eq(world.head()["commitNo"], "0", name + ": head commitNo")
    # AC-01: cell evaluation order reversed -> identical world
    coords = [(x, y) for y in range(2) for x in range(3)]
    rev = m.World(scn["seed"], scn["params"], cell_order=list(reversed(coords)))
    eq((rev.state_root(), rev.control_root(), rev.log_head),
       (g["stateRoot"], g["controlRoot"], g["logHead"]), name + ": reversed cell order")
    other = m.World("0" * 63 + "1", scn["params"])
    check(other.log_head != g["logHead"], name + ": another seed gives another genesis commit")
    eq(other.control_root(), g["controlRoot"], name + ": seed is not part of the control domain")


def check_s2():
    name = "s2-baseline"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    expect_steps(name, trace, [
        (ACC, 0, (10, 0, 0), None),
        (ACC, 0, (10, 0, 0), None),
        (TICKED, 1, (7, 3, 0), [ok("j/1/0", 1), failed("j/2/0", INS)]),
        (TICKED, 2, (7, 3, 0), []),
        (TICKED, 3, (7, 3, 0), []),
        (TICKED, 4, (7, 3, 0), []),
        (TICKED, 5, (5, 3, 2), [ok("j/1/1", 2)]),
        (TICKED, 6, (5, 3, 2), []),
    ])
    expect_orders(name, golden, {"o/1": ("completed", "2", None), "o/2": ("failed", "0", INS)})
    eq([s["commitNo"] for s in golden["steps"]], [str(i) for i in range(1, 9)], name + ": commitNo")
    eq(trace[-1]["deltas"], 2, name + ": two deltas")
    eq(golden["final"]["balances"], {"A": "5", "B": "3", "G": "2"}, name + ": final balances")
    eq(golden["final"]["bodies"], {"A": ["0", "0"], "B": ["1", "0"]}, name + ": final bodies")
    eq(world.control.get("inbox", ["pA", "k1"])["payloadDigest"], K1_DIGEST, name + ": inbox digest")
    eq(world.control.get("job", "j/1/1"),
       {"jobId": "j/1/1", "kind": "stage", "orderId": "o/1", "stage": "1", "issuer": ["pA", "k1"],
        "dueTick": "5", "enqueueSeq": "3", "status": "done", "outcome": "ok"}, name + ": job j/1/1")
    eq(world.control.get("order", "o/1"),
       {"orderId": "o/1", "issuer": ["pA", "k1"], "actorId": "A", "pc": "2", "stageCount": "2",
        "status": "completed", "reason": None, "expiresTick": "9", "budgetUsed": "9",
        "resultTick": "5", "deltaSeqs": ["1", "2"]}, name + ": order o/1")
    eq(world.control.get("order", "o/2"),
       {"orderId": "o/2", "issuer": ["pA", "k2"], "actorId": "A", "pc": "0", "stageCount": "1",
        "status": "failed", "reason": INS, "expiresTick": "9", "budgetUsed": "4",
        "resultTick": "1", "deltaSeqs": []}, name + ": order o/2")
    eq(world.counters(), {"id": "counters", "acceptSeq": "2", "enqueueSeq": "3", "deltaSeq": "2"},
       name + ": counters")
    # accept commit (k1) and first tick commit, field by field
    a = world.commits[1]
    eq((a["kind"], a["tickBefore"], a["tickAfter"], a["cutoff"], a["executed"], a["deltas"]),
       ("accept", "0", "0", "1", [], []), name + ": accept commit fields")
    eq(a["input"], {"principalId": "pA", "payload": m.strict_parse(K1_TEXT)}, name + ": accept input")
    eq([(c["table"], c["key"], c["before"] is None) for c in a["control"]],
       [("counters", "counters", False), ("inbox", ["pA", "k1"], True), ("job", "j/1/0", True),
        ("order", "o/1", True)], name + ": accept commit control rows, sorted")
    t1 = world.commits[3]
    eq((t1["kind"], t1["tickBefore"], t1["tickAfter"], t1["cutoff"], t1["input"]),
       ("tick", "0", "1", "2", None), name + ": tick commit fields")
    eq([(c["table"], c["key"]) for c in t1["control"]],
       [("clock", "clock"), ("counters", "counters"), ("job", "j/1/0"), ("job", "j/1/1"),
        ("job", "j/2/0"), ("order", "o/1"), ("order", "o/2")], name + ": tick commit control rows")
    eq([(c["table"], c["key"]) for c in world.commits[4]["control"]], [("clock", "clock")],
       name + ": empty tick changes only the clock")
    d1 = world.deltas[0]
    eq(d1, {"deltaSeq": "1", "tick": "1", "execIndex": "0", "class": "V",
            "cause": {"jobId": "j/1/0", "orderId": "o/1", "stage": "0"},
            "rules": m.RULES_DIGEST,
            "ops": [{"kind": "TRANSFER", "to": "B", "resource": "grain", "qty": "3"}],
            "changes": [
                {"table": "balance", "key": ["A", "grain"],
                 "before": {"actorId": "A", "resource": "grain", "qty": "10"},
                 "after": {"actorId": "A", "resource": "grain", "qty": "7"}},
                {"table": "balance", "key": ["B", "grain"],
                 "before": {"actorId": "B", "resource": "grain", "qty": "0"},
                 "after": {"actorId": "B", "resource": "grain", "qty": "3"}}],
            "rng": []}, name + ": delta 1 record")
    eq(world.deltas[1]["execIndex"], "0", name + ": delta 2 execIndex")
    roots = [s["stateRoot"] for s in golden["steps"]]
    g = golden["genesis"]["stateRoot"]
    check(roots[0] == roots[1] == g and roots[2] == roots[3] == roots[4] == roots[5]
          and roots[6] == roots[7] and len({g, roots[2], roots[6]}) == 3,
          name + ": stateRoot changes exactly at tick 1 and tick 5")
    return golden


def check_s3(s2_golden):
    name = "s3-reversed"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    expect_steps(name, trace, [
        (ACC, 0, (10, 0, 0), None),
        (ACC, 0, (10, 0, 0), None),
        (TICKED, 1, (2, 8, 0), [ok("j/1/0", 1), failed("j/2/0", INS)]),
        (TICKED, 2, (2, 8, 0), []),
        (TICKED, 3, (2, 8, 0), []),
        (TICKED, 4, (2, 8, 0), []),
        (TICKED, 5, (2, 8, 0), []),
        (TICKED, 6, (2, 8, 0), []),
    ])
    expect_orders(name, golden, {"o/1": ("completed", "1", None), "o/2": ("failed", "0", INS)})
    eq(trace[-1]["deltas"], 1, name + ": one delta")
    eq(world.control.get("order", "o/1")["issuer"], ["pA", "k2"], name + ": o/1 is k2")
    eq(world.control.get("job", "j/2/1"), None, name + ": failed k1 schedules nothing")
    eq(golden["genesis"], s2_golden["genesis"], name + ": same genesis as s2")
    check(golden["steps"][0]["logHead"] != s2_golden["steps"][0]["logHead"],
          name + ": acceptance order is part of history")


def check_s4():
    name = "s4-overdraw"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    expect_steps(name, trace, [
        (ACC, 0, (10, 0, 0), None),                                   # ka -> o/1
        (ACC, 0, (10, 0, 0), None),                                   # kb -> o/2
        (TICKED, 1, (10, 0, 0), [failed("j/1/0", INS), failed("j/2/0", INS)]),
        (TICKED, 2, (10, 0, 0), []),
        (INV, 2, (10, 0, 0), None),                                   # unknown kind
        (INV, 2, (10, 0, 0), None),                                   # qty 2^63
        (INV, 2, (10, 0, 0), None),                                   # qty -1
        (INV, 2, (10, 0, 0), None),                                   # qty 0
        (INV, 2, (10, 0, 0), None),                                   # qty 01
        (ACC, 2, (10, 0, 0), None),                                   # kmax -> o/3
        (ACC, 2, (10, 0, 0), None),                                   # kc -> o/4
        (TICKED, 3, (0, 6, 4), [failed("j/3/0", INS), ok("j/4/0", 1)]),
        (TICKED, 4, (0, 6, 4), []),
    ])
    expect_orders(name, golden, {"o/1": ("failed", "0", INS), "o/2": ("failed", "0", INS),
                                 "o/3": ("failed", "0", INS), "o/4": ("completed", "1", None)})
    g = golden["genesis"]["stateRoot"]
    check(all(s["stateRoot"] == g for s in golden["steps"][:11]),
          name + ": state untouched until kc executes")
    eq(trace[10]["deltas"], 0, name + ": overdraws produce no delta")
    eq(world.control.get("job", "j/2/1"), None, name + ": (b) creates no child job")
    eq(world.control.get("order", "o/2")["budgetUsed"], "7", name + ": (b) charged cost(0) once")
    eq(world.control.get("order", "o/1")["budgetUsed"], "6", name + ": (a) charged cost(0)")
    eq(len(world.deltas), 1, name + ": one delta in total")
    eq([(c["key"], c["before"]["qty"], c["after"]["qty"]) for c in world.deltas[0]["changes"]],
       [(["A", "grain"], "10", "0"), (["B", "grain"], "0", "6"), (["G", "grain"], "0", "4")],
       name + ": kc delta has one entry per row (first before, final after)")
    eq(world.deltas[0]["execIndex"], "1", name + ": execIndex counts failed jobs too")


def check_s5():
    name = "s5-budget"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["params"]["limits"]["tickBudget"], "12", name + ": tickBudget variant")
    expect_steps(name, trace, [
        (ACC, 0, (10, 10, 0), None),                                  # a1 -> o/1
        (ACC, 0, (10, 10, 0), None),                                  # b1 -> o/2
        (ACC, 0, (10, 10, 0), None),                                  # a2 -> o/3
        (INV, 0, (10, 10, 0), None),                                  # big: cost(0) = 14
        (TICKED, 1, (9, 11, 0), [ok("j/1/0", 1)]),
        (ACC, 1, (9, 11, 0), None),                                   # b2 -> o/4
        (TICKED, 2, (10, 10, 0), [ok("j/2/0", 2), expired("j/3/0")]),
        (TICKED, 3, (9, 8, 3), [ok("j/1/1", 3), ok("j/4/0", 4), ok("j/2/1", 5)]),
        (ACC, 3, (9, 8, 3), None),                                    # a3 -> o/5
        (ACC, 3, (9, 8, 3), None),                                    # b3 -> o/6
        (TICKED, 4, (4, 13, 3), [ok("j/5/0", 6)]),
        (TICKED, 5, (5, 12, 3), [ok("j/6/0", 7)]),
        (TICKED, 6, (5, 12, 3), [expired("j/6/1")]),
        (TICKED, 7, (5, 12, 3), []),
        (ACC, 7, (5, 12, 3), None),                                   # a4 -> o/7
        (ACC, 7, (5, 12, 3), None),                                   # b4 -> o/8
        (ACC, 7, (5, 12, 3), None),                                   # ca4 -> c/9
        (TICKED, 8, (4, 12, 4), [ok("j/7/0", 8)]),
        (TICKED, 9, (4, 10, 6), [ok("j/8/0", 9), cjob("c/9", "cancelled")]),
        (TICKED, 10, (4, 10, 6), []),
    ])
    expect_orders(name, golden, {
        "o/1": ("completed", "2", None), "o/2": ("completed", "2", None),
        "o/3": ("expired", "0", EXP), "o/4": ("completed", "1", None),
        "o/5": ("completed", "1", None), "o/6": ("expired", "1", EXP),
        "o/7": ("cancelled", "1", "CANCELLED"), "o/8": ("completed", "1", None)})
    eq(len(world.deltas), 9, name + ": nine deltas")
    used = {k: world.control.get("order", k)["budgetUsed"] for k in
            ("o/1", "o/2", "o/3", "o/4", "o/5", "o/6", "o/7", "o/8")}
    eq(used, {"o/1": "9", "o/2": "9", "o/3": "4", "o/4": "4", "o/5": "12", "o/6": "9",
              "o/7": "7", "o/8": "6"}, name + ": budgetUsed (deferral and cancel charge nothing)")
    eq((world.control.get("job", "j/7/1")["status"], world.control.get("job", "j/7/1")["outcome"],
        world.control.get("job", "j/7/1")["dueTick"]), ("cancelled", None, "9"),
       name + ": stage job cancelled by the overtaking cancel job")
    eq(world.control.get("job", "j/6/1")["dueTick"], world.control.get("order", "o/6")["expiresTick"],
       name + ": dueTick == expiresTick case")
    eq(world.control.get("order", "o/3")["resultTick"], "2", name + ": a2 expired at tick 2")
    # state right after tick 1: the deferred order is untouched
    scn2 = dict(scn, steps=scn["steps"][:5])
    _, w1 = run_scenario(scn2)
    eq(w1.control.get("order", "o/2"),
       {"orderId": "o/2", "issuer": ["pB", "b1"], "actorId": "B", "pc": "0", "stageCount": "2",
        "status": "pending", "reason": None, "expiresTick": "9", "budgetUsed": "0",
        "resultTick": None, "deltaSeqs": []}, name + ": deferral consumes nothing")
    eq(w1.control.get("job", "j/2/0"),
       {"jobId": "j/2/0", "kind": "stage", "orderId": "o/2", "stage": "0", "issuer": ["pB", "b1"],
        "dueTick": "1", "enqueueSeq": "2", "status": "pending", "outcome": None},
       name + ": deferred job keeps due and seq")
    eq(w1.control.get("job", "j/3/0")["status"], "pending", name + ": job behind the cut is deferred")
    eq(w1.receipt("pB", "b1")["status"], "deferred", name + ": receipt shows deferred")
    eq(w1.receipt("pA", "a1")["status"], "waiting", name + ": receipt shows waiting")
    eq([(c["table"], c["key"]) for c in w1.commits[-1]["control"]],
       [("clock", "clock"), ("counters", "counters"), ("job", "j/1/0"), ("job", "j/1/1"),
        ("order", "o/1")], name + ": tick 1 control diff excludes deferred jobs")


def check_s6():
    name = "s6-cancel"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    expect_steps(name, trace, [
        (ACC, 0, (10, 0, 0), None),                                   # k1 -> o/1
        (TICKED, 1, (7, 3, 0), [ok("j/1/0", 1)]),
        (NA, 1, (7, 3, 0), None),                                     # pB cancels o/1
        (NA, 1, (7, 3, 0), None),                                     # o/9 does not exist
        (ACC, 1, (7, 3, 0), None),                                    # c1 -> c/2
        (DUP, 1, (7, 3, 0), None),
        (REUSED, 1, (7, 3, 0), None),
        (TICKED, 2, (7, 3, 0), [cjob("c/2", "cancelled")]),
        (DUP, 2, (7, 3, 0), None),
        (ACC, 2, (7, 3, 0), None),                                    # k2 -> o/3
        (TICKED, 3, (6, 4, 0), [ok("j/3/0", 2)]),
        (ACC, 3, (6, 4, 0), None),                                    # c2 -> c/4
        (ACC, 3, (6, 4, 0), None),                                    # c3 -> c/5
        (TICKED, 4, (6, 4, 0), [cjob("c/4", "already_terminal"), cjob("c/5", "already_terminal")]),
        (TICKED, 5, (6, 4, 0), []),
        (TICKED, 6, (6, 4, 0), []),
        (ACC, 6, (6, 4, 0), None),                                    # k3 -> o/6
        (ACC, 6, (6, 4, 0), None),                                    # c4 -> c/7
        (TICKED, 7, (5, 4, 1), [ok("j/6/0", 3), cjob("c/7", "already_terminal")]),
    ])
    expect_orders(name, golden, {"o/1": ("cancelled", "1", "CANCELLED"),
                                 "o/3": ("completed", "1", None), "o/6": ("completed", "1", None)})
    eq(world.control.get("order", "o/1"),
       {"orderId": "o/1", "issuer": ["pA", "k1"], "actorId": "A", "pc": "1", "stageCount": "2",
        "status": "cancelled", "reason": "CANCELLED", "expiresTick": "9", "budgetUsed": "7",
        "resultTick": "2", "deltaSeqs": ["1"]}, name + ": cancelled order keeps its past")
    eq(world.control.get("job", "j/1/1"),
       {"jobId": "j/1/1", "kind": "stage", "orderId": "o/1", "stage": "1", "issuer": ["pA", "k1"],
        "dueTick": "5", "enqueueSeq": "2", "status": "cancelled", "outcome": None},
       name + ": cancelled stage job")
    eq(world.control.get("job", "c/2"),
       {"jobId": "c/2", "kind": "cancel", "orderId": "o/1", "stage": None, "issuer": ["pA", "c1"],
        "dueTick": "2", "enqueueSeq": "3", "status": "done", "outcome": "cancelled"},
       name + ": cancel job row")
    eq(world.control.get("inbox", ["pA", "c1"])["kind"], "cancel", name + ": inbox kind")
    eq(world.control.get("inbox", ["pB", "x1"]), None, name + ": rejected cancel leaves no inbox row")
    eq(len(world.deltas), 3, name + ": three deltas")
    eq(len(world.control.t["inbox"]), 7, name + ": seven accepted inputs")


def check_s7():
    name = "s7-move"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["params"]["lifespanEnd"], "5", name + ": lifespanEnd variant")
    for key in ("0,1", "1,1", "2,1"):
        d = sha(('["draw-v1","' + scn["seed"] + '","' + m.GEN_DIGEST + '","terrain","' + key
                 + '","0","0"]').encode())
        eq(world.state.get("cell", key)["passable"], int(d[15], 16) % 2 == 0,
           name + ": cell %s from an independent draw" % key)
    eq([world.state.get("cell", k)["passable"] for k in ("0,1", "1,1", "2,1")],
       [True, False, True], name + ": the terrain this scenario was designed for")
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (ACC, 0, z, None), (ACC, 0, z, None), (ACC, 0, z, None),
        (ACC, 0, z, None), (ACC, 0, z, None), (ACC, 0, z, None),
        (TICKED, 1, z, [failed("j/1/0", NA), failed("j/2/0", NA), ok("j/3/0", 1),
                        failed("j/4/0", NA), failed("j/5/0", NA), failed("j/6/0", NA)]),
        (ACC, 1, z, None),                                            # m6 -> o/7
        (ACC, 1, z, None),                                            # n1 -> o/8
        (TICKED, 2, z, [ok("j/7/0", 2), ok("j/8/0", 3)]),
        (ACC, 2, z, None),                                            # n2 -> o/9
        (TICKED, 3, z, [failed("j/9/0", NA)]),
        (TICKED, 4, z, [ok("j/7/1", 4)]),
        (TICKED, 5, z, [failed("j/7/2", NA)]),
        (TICKED, 6, z, []),
    ])
    eq([t["pos"] for t in trace],
       [((0, 0), (1, 0))] * 6 + [((1, 0), (1, 0))] * 3 + [((2, 0), (0, 1))] * 6,
       name + ": body positions step by step")
    expect_orders(name, golden, {
        "o/1": ("failed", "0", NA), "o/2": ("failed", "0", NA), "o/3": ("completed", "1", None),
        "o/4": ("failed", "0", NA), "o/5": ("failed", "0", NA), "o/6": ("failed", "0", NA),
        "o/7": ("failed", "2", NA), "o/8": ("completed", "1", None), "o/9": ("failed", "0", NA)})
    eq(golden["final"]["bodies"], {"A": ["2", "0"], "B": ["0", "1"]}, name + ": final bodies")
    eq(len(world.deltas), 4, name + ": four deltas")
    eq(world.deltas[2]["changes"],
       [{"table": "body", "key": "B",
         "before": {"actorId": "B", "x": "1", "y": "0", "born": "0", "end": "5"},
         "after": {"actorId": "B", "x": "0", "y": "1", "born": "0", "end": "5"}}],
       name + ": two moves in one stage give one change entry")
    eq(world.deltas[3]["changes"], [], name + ": round trip gives a delta with no changes")
    eq(golden["steps"][12]["stateRoot"], golden["steps"][11]["stateRoot"],
       name + ": round trip leaves stateRoot unchanged")
    eq(world.control.get("order", "o/7")["resultTick"], "5", name + ": failure at T == body.end")
    eq(world.control.get("order", "o/7")["deltaSeqs"], ["2", "4"], name + ": earlier moves are kept")
    eq(world.control.get("order", "o/7")["budgetUsed"], "16", name + ": m6 budget 10 + 4 + 2")


def check_s8():
    name = "s8-idempotency"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (ACC, 0, z, None),
        (DUP, 0, z, None),                                            # identical
        (DUP, 0, z, None),                                            # reordered raw bytes
        (REUSED, 0, z, None),
        (NA, 0, z, None),                                             # pB has its own key space
        (INV, 0, z, None),                                            # number token
        (INV, 0, z, None),                                            # duplicate key
        (INV, 0, z, None),                                            # duplicate key via escape
        (INV, 0, z, None),                                            # non-NFC
        (INV, 0, z, None),                                            # lone surrogate
        (INV, 0, z, None),                                            # unknown field
        (INV, 0, z, None),                                            # BOM
        (TICKED, 1, (7, 3, 0), [ok("j/1/0", 1)]),
        (TICKED, 2, (7, 3, 0), []),
        (TICKED, 3, (7, 3, 0), []),
        (TICKED, 4, (7, 3, 0), []),
        (TICKED, 5, (5, 3, 2), [ok("j/1/1", 2)]),
        (TICKED, 6, (5, 3, 2), []),
        (DUP, 6, (5, 3, 2), None),
        (INV, 6, (5, 3, 2), None),                                    # 7 + 4 < 9 is false
        (REUSED, 6, (5, 3, 2), None),
    ])
    expect_orders(name, golden, {"o/1": ("completed", "2", None)})
    eq(golden["steps"][-1]["commitNo"], "7", name + ": genesis + 1 accept + 6 ticks")
    eq(len(world.control.t["inbox"]), 1, name + ": one inbox row")
    eq(world.counters()["acceptSeq"], "1", name + ": one acceptSeq issued")
    # the raw texts really are what the comments claim
    raws = [s["utf8"] for s in scn["steps"] if s["op"] == "acceptRaw"]
    eq(len(raws), 8, name + ": eight raw steps")
    eq(m.strict_parse(raws[0].encode("utf-8")), m.strict_parse(K1_TEXT), name + ": raw[0] equals k1")
    check(raws[0].encode("utf-8") != K1_TEXT, name + ": raw[0] has different bytes")
    for i in range(1, 6):
        rejects(raws[i].encode("utf-8"), name + ": raw[%d] fails strict parsing" % i)
    check('"qty":3}' in raws[1] and raws[2].count('"key":"k-dup"') == 2 and "k\\u0065y" in raws[3]
          and "e\\u0301" in raws[4] and "\\ud800" in raws[5], name + ": raw texts as designed")
    unknown = m.strict_parse(raws[6].encode("utf-8"))
    eq(set(unknown) - set(m.strict_parse(K1_TEXT)), {"note"}, name + ": raw[6] only adds a field")
    eq(raws[7].encode("utf-8"), b"\xef\xbb\xbf" + K1_TEXT, name + ": raw[7] is BOM + k1")


def check_x1():
    name = "x1-admission"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    lim = scn["params"]["limits"]
    eq((lim["maxLiveOrdersWorld"], lim["maxLiveOrdersPerPrincipal"], lim["maxAdmissionsPerTick"]),
       ("3", "2", "4"), name + ": limits variant")
    rb = scn["steps"][3]["payload"]
    check(len(m.c1(rb)) <= 8192 and m.stage_cost(rb["plan"], 0) == 82
          and m.root_cost(rb["plan"]) == 151, name + ": rb violates rootBudget only")
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (INV, 0, z, None), (INV, 0, z, None), (INV, 0, z, None), (INV, 0, z, None),
        (ACC, 0, z, None),                                            # w1 -> o/1
        (ACC, 0, z, None),                                            # w2 -> o/2
        (BUSY, 0, z, None),                                           # pA has 2 live orders
        (BUSY, 0, z, None),                                           # ... before reachability
        (ACC, 0, z, None),                                            # v1 -> o/3
        (BUSY, 0, z, None),                                           # world has 3 live orders
        (ACC, 0, z, None),                                            # c1 -> c/4
        (BUSY, 0, z, None),                                           # 4 admissions for tick 1
        (NA, 0, z, None),
        (DUP, 0, z, None),
        (TICKED, 1, (8, 2, 0), [ok("j/1/0", 1), ok("j/2/0", 2), failed("j/3/0", INS),
                                cjob("c/4", "cancelled")]),
        (ACC, 1, (8, 2, 0), None),                                    # u1 -> o/5
        (ACC, 1, (8, 2, 0), None),                                    # w3 -> o/6
        (BUSY, 1, (8, 2, 0), None),
        (BUSY, 1, (8, 2, 0), None),
        (TICKED, 2, (7, 3, 0), [failed("j/5/0", INS), ok("j/6/0", 3)]),
        (ACC, 2, (7, 3, 0), None),                                    # v2 -> o/7
        (TICKED, 3, (8, 2, 0), [ok("j/7/0", 4)]),
    ])
    expect_orders(name, golden, {
        "o/1": ("cancelled", "1", "CANCELLED"), "o/2": ("waiting", "1", None),
        "o/3": ("failed", "0", INS), "o/5": ("failed", "0", INS),
        "o/6": ("waiting", "1", None), "o/7": ("completed", "1", None)})


# ---------------------------------------------------------------------------
# rule checks on small ad-hoc worlds (paths no scenario reaches)
# ---------------------------------------------------------------------------

def adhoc_checks():
    base = m.strict_parse(G1_PARAMS_CANON)

    def world(**over):
        p = json.loads(json.dumps(base))
        for k, v in over.items():
            p[k] = v
        return m.World("0" * 64, p)

    def one(w, principal, actor, ops, key="q"):
        code = w.accept(principal, {"schema": "command-v1", "key": key, "actor": actor,
                                    "expiresTick": "99", "plan": [{"after": "0", "ops": ops}]})["code"]
        if code != ACC:
            return code
        return w.tick()["executed"][-1]

    def tr(to, qty, res="grain"):
        return {"kind": "TRANSFER", "to": to, "resource": res, "qty": qty}

    big = str(m.INT64_MAX)
    w = world(balances={"A": "10", "B": big, "G": "0"})
    e = one(w, "pA", "A", [tr("B", "1")])
    eq((e["outcome"], e["reason"]), ("failed", NA), "receiver overflow is NOT_AVAILABLE")
    w = world()
    eq(one(w, "pA", "A", [tr("A", "1")])["reason"], NA, "transfer to self")
    eq(one(w, "pA", "A", [tr("A", "11")], "q2")["reason"], NA, "self-transfer checked before balance")
    eq(one(w, "pA", "A", [tr("Z", "1")], "q3")["reason"], NA, "unknown receiver")
    eq(one(w, "pA", "A", [tr("Z", "11")], "q4")["reason"], NA, "unknown receiver before balance")
    eq(one(w, "pA", "A", [tr("B", "1", "gold")], "q5")["reason"], INS, "no balance row")
    eq(one(w, "pA", "A", [tr("B", "10")], "q6")["outcome"], "ok", "exact balance is enough")
    eq(w.state.get("balance", ["A", "grain"])["qty"], "0", "zero balance row is kept")
    eq(one(w, "pZ", "A", [tr("B", "1")]), NA, "unknown principal")
    eq(one(w, "pA", "B", [tr("A", "1")], "q7"), NA, "principal without authority over the actor")
    eq(one(w, "pA", "Z", [tr("A", "1")], "q8"), NA, "unknown actor")
    # limits at their boundary values
    lim = base["limits"]
    op = tr("B", "1")

    def structure(plan, expires="1000"):
        try:
            m.check_structure({"schema": "command-v1", "key": "k", "actor": "A",
                               "expiresTick": expires, "plan": plan}, lim)
            return True
        except m.DeclError:
            return False

    eq(structure([{"after": "0", "ops": [op]}] + [{"after": "1", "ops": [op]}] * 7), True, "8 stages")
    eq(structure([{"after": "0", "ops": [op]}] + [{"after": "1", "ops": [op]}] * 8), False, "9 stages")
    eq(structure([{"after": "0", "ops": [op] * 8}]), True, "8 ops")
    eq(structure([{"after": "0", "ops": [op] * 9}]), False, "9 ops")
    eq(structure([{"after": "0", "ops": []}]), False, "empty ops")
    eq(structure([]), False, "empty plan")
    eq(structure([{"after": "1", "ops": [op]}]), False, "first after must be 0")
    eq(structure([{"after": "0", "ops": [op]}, {"after": "0", "ops": [op]}]), False, "later after >= 1")
    eq(structure([{"after": "0", "ops": [op]}, {"after": "64", "ops": [op]}]), True, "span 64")
    eq(structure([{"after": "0", "ops": [op]}, {"after": "65", "ops": [op]}]), False, "span 65")
    eq(structure([{"after": "0", "ops": [op], "x": "y"}]), False, "unknown stage field")
    eq(structure([{"after": "0", "ops": [dict(op, memo="x")]}]), False, "unknown op field")
    eq(structure([{"after": "0", "ops": [{"kind": "MOVE", "toX": "-0", "toY": "0"}]}]), False, "-0")
    eq(structure([{"after": "0", "ops": [{"kind": "MOVE", "toX": "-1", "toY": "0"}]}]), True, "-1")
    # reachability boundary: E + span < expiresTick
    w = world()
    plan = [{"after": "0", "ops": [op]}, {"after": "4", "ops": [op]}]
    eq(w.accept("pA", {"schema": "command-v1", "key": "r5", "actor": "A", "expiresTick": "5",
                       "plan": plan})["code"], INV, "1 + 4 < 5 is false")
    eq(w.accept("pA", {"schema": "command-v1", "key": "r6", "actor": "A", "expiresTick": "6",
                       "plan": plan})["code"], ACC, "1 + 4 < 6")
    # maxCommandBytes applies to the canonical bytes
    small = dict(base, limits=dict(lim, maxCommandBytes=str(len(m.c1(m.strict_parse(K1_TEXT))))))
    w = m.World("0" * 64, small)
    eq(w.accept_raw("pA", b"   " + K1_TEXT + b"   ")["code"], ACC, "byte limit: canonical length fits")
    longer = m.strict_parse(K1_TEXT.replace(b'"k1"', b'"k12"'))
    eq(w.accept("pA", longer)["code"], INV, "byte limit: one byte over")
    # invalid parameters
    for label, bad in (("width 1", dict(base, width="1")), ("height 0", dict(base, height="0")),
                       ("missing balance", dict(base, balances={"A": "1", "B": "1"})),
                       ("empty principal list", dict(base, principals={"pA": []})),
                       ("duplicate actor", dict(base, principals={"pA": ["A", "A"]})),
                       ("foreign actor", dict(base, principals={"pA": ["Z"]})),
                       ("unknown schema", dict(base, schema="g2-params-v1")),
                       ("missing field", {k: v for k, v in base.items() if k != "resource"})):
        try:
            m.World("0" * 64, bad)
            check(False, "params should be rejected: " + label)
        except m.DeclError:
            check(True, "params rejected: " + label)


def main():
    unit_checks()
    check_s1()
    s2 = check_s2()
    check_s3(s2)
    check_s4()
    check_s5()
    check_s6()
    check_s7()
    check_s8()
    check_x1()
    adhoc_checks()
    if FAILURES:
        print("selfcheck: %d of %d checks FAILED" % (len(FAILURES), CHECKS))
        return 1
    print("selfcheck: all %d checks passed" % CHECKS)
    return 0


if __name__ == "__main__":
    sys.exit(main())
