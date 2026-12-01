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
from run_scenario import load_scenario, run_scenario, dump_golden, raw_bytes  # noqa: E402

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
    # the patterns are compiled without anchors: every use must be a full match
    # (Python's "$" and re.match would let a trailing newline through)
    eq(m.is_id("k1\n"), False, "Id with a trailing newline")
    eq(m.is_id("k" * 65), False, "65-character Id")
    eq(m.is_id("k" * 64), True, "64-character Id")
    eq(m.is_int_string("10\n"), False, "IntString with a trailing newline")
    eq(m.is_signed_int_string("-1\n"), False, "SignedIntString with a trailing newline")
    eq(m.is_hex64("0" * 64 + "\n"), False, "Hex64 with a trailing newline")
    eq(m.is_hex64("0" * 63 + "A"), False, "Hex64 is lowercase")
    for pattern in (m.RE_INT, m.RE_SINT, m.RE_ID, m.RE_HEX64):
        check(not pattern.pattern.startswith("^") and not pattern.pattern.endswith("$"),
              "pattern relies on fullmatch, not on anchors")
    with open(os.path.join(HERE, "mwref.py"), "r", encoding="ascii") as f:
        source = f.read()
    for name in ("RE_INT", "RE_SINT", "RE_ID", "RE_HEX64"):
        uses = source.count(name + ".")
        eq((uses, source.count(name + ".fullmatch(")), (1, 1), name + " is only used with fullmatch")
    check("re.match(" not in source and "re.search(" not in source and ".match(" not in source,
          "no other regular-expression matching in mwref.py")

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
        if out["code"] in (ACC, TICKED, "RULES_SWITCHED", "ADOPTED"):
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
    rules_now = sha(b'["rules-v1",' + RULES_CANON + b']')
    delta_rules = []
    for no, rec in enumerate(world.commits):
        if rec["kind"] == "rules":
            rules_now = rec["input"]["rules"]
        eq(rec["rules"], rules_now, "%s commit %d carries the rules digest in effect" % (name, no))
        delta_rules += [rules_now] * len(rec["deltas"])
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
        eq((d["class"], d["rng"], d["rules"]), ("V", [], delta_rules[n]), name + " delta constants")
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

    # Receiver overflow cannot be reached from valid Parameters any more (the
    # balances sum is bounded), so the row is planted directly.
    big = str(m.INT64_MAX)
    w = world()
    w.state.put("balance", ["B", "grain"], {"actorId": "B", "resource": "grain", "qty": big})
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
    # maxCommandBytes applies to the raw bytes (before parsing) and to the canonical bytes
    eq(len(K1_TEXT), len(m.c1(m.strict_parse(K1_TEXT))), "K1_TEXT is already canonical")
    small = dict(base, limits=dict(lim, maxCommandBytes=str(len(K1_TEXT))))
    w = m.World("0" * 64, small)
    eq(w.accept_raw("pA", K1_TEXT + b" ")["code"], INV, "byte limit: raw input one byte over")
    eq(w.accept_raw("pA", K1_TEXT)["code"], ACC, "byte limit: raw input exactly at the cap")
    eq(w.accept_raw("pA", K1_TEXT + b" ")["code"], INV, "byte limit precedes the idempotency lookup")
    longer = m.strict_parse(K1_TEXT.replace(b'"k1"', b'"k12"'))
    eq(w.accept("pA", longer)["code"], INV, "byte limit: canonical form one byte over")

    # Parameters (S4.1): params-level rejections cannot be scenario steps
    def params_ok(p, seed="0" * 64):
        try:
            if not m.is_hex64(seed):
                raise m.DeclError("seed")
            m.validate_params(p)
            return True
        except (m.DeclError, m.StrictError):
            return False

    def with_limit(name, value):
        return dict(base, limits=dict(lim, **{name: value}))

    eq(params_ok(base), True, "G1 params are valid")
    for label, good in (
            ("256 x 256 cells", dict(base, width="256", height="256")),
            ("65536 x 1 cells", dict(base, width="65536", height="1")),
            ("2 x 1 cells", dict(base, width="2", height="1")),
            ("balances sum == 2^63-1", dict(base, balances={"A": str(m.INT64_MAX - 1), "B": "1", "G": "0"})),
            ("lifespanEnd 1", dict(base, lifespanEnd="1")),
            ("empty principals", dict(base, principals={})),
            ("principal with several actors", dict(base, principals={"p/x": ["G", "A"]})),
            ("limit 1", with_limit("tickBudget", "1"))):
        eq(params_ok(good), True, "params accepted: " + label)
    for label, bad in (
            ("width 1", dict(base, width="1")),
            ("height 0", dict(base, height="0")),
            ("65537 x 1 cells", dict(base, width="65537", height="1")),
            ("257 x 256 cells", dict(base, width="257", height="256")),
            ("width with leading zero", dict(base, width="03")),
            ("width with trailing newline", dict(base, width="3\n")),
            ("resource is not an Id", dict(base, resource="gr ain")),
            ("resource with trailing newline", dict(base, resource="grain\n")),
            ("missing balance", dict(base, balances={"A": "1", "B": "1"})),
            ("extra balance", dict(base, balances={"A": "1", "B": "1", "G": "0", "Z": "0"})),
            ("balances sum == 2^63", dict(base, balances={"A": str(m.INT64_MAX), "B": "1", "G": "0"})),
            ("balance not an IntString", dict(base, balances={"A": "-1", "B": "1", "G": "0"})),
            ("lifespanEnd 0", dict(base, lifespanEnd="0")),
            ("principal key with a space", dict(base, principals={"p A": ["A"]})),
            ("principal key with trailing newline", dict(base, principals={"pA\n": ["A"]})),
            ("empty principal list", dict(base, principals={"pA": []})),
            ("duplicate actor", dict(base, principals={"pA": ["A", "A"]})),
            ("foreign actor", dict(base, principals={"pA": ["Z"]})),
            ("principal list is not an array", dict(base, principals={"pA": "A"})),
            ("unknown schema", dict(base, schema="g2-params-v1")),
            ("missing field", {k: v for k, v in base.items() if k != "resource"}),
            ("unknown field", dict(base, note="x")),
            ("unknown limit", dict(base, limits=dict(lim, extra="1"))),
            ("missing limit", dict(base, limits={k: v for k, v in lim.items() if k != "rootBudget"})),
            ("limit 0", with_limit("tickBudget", "0")),
            ("limit 0 (admissions)", with_limit("maxAdmissionsPerTick", "0")),
            ("limit not an IntString", with_limit("maxStages", "8.0"))):
        eq(params_ok(bad), False, "params rejected: " + label)
        try:
            m.World("0" * 64, bad)
            check(False, "no world may be created: " + label)
        except (m.DeclError, m.StrictError):
            check(True, "no world created: " + label)
    for label, seed in (("63 characters", "0" * 63), ("65 characters", "0" * 65),
                        ("uppercase", "0" * 63 + "A"), ("trailing newline", "0" * 64 + "\n")):
        eq(params_ok(base, seed), False, "seed rejected: " + label)
        try:
            m.World(seed, base)
            check(False, "no world may be created with seed: " + label)
        except m.DeclError:
            check(True, "no world created with seed: " + label)

    # receipt shape (S8.3)
    w = world()
    plan2 = [{"after": "0", "ops": [op]}, {"after": "3", "ops": [op]}]
    w.accept("pA", {"schema": "command-v1", "key": "rc", "actor": "A", "expiresTick": "50",
                    "plan": plan2})
    eq(w.receipt("pA", "rc"),
       {"principalId": "pA", "key": "rc", "kind": "command",
        "payloadDigest": w.control.get("inbox", ["pA", "rc"])["payloadDigest"],
        "acceptSeq": "1", "eligibleTick": "1", "status": "accepted", "reason": None,
        "resultTick": None, "orderId": "o/1", "pc": "0", "stageCount": "2", "deltaSeqs": [],
        "outcome": None}, "receipt of a pending command")
    w.tick()
    eq((w.receipt("pA", "rc")["status"], w.receipt("pA", "rc")["pc"],
        w.receipt("pA", "rc")["deltaSeqs"]), ("waiting", "1", ["1"]), "receipt of a waiting command")
    w.accept("pA", {"schema": "cancel-v1", "key": "cc", "orderId": "o/1"})
    eq((w.receipt("pA", "cc")["status"], w.receipt("pA", "cc")["outcome"],
        w.receipt("pA", "cc")["kind"], w.receipt("pA", "cc")["orderId"]),
       ("accepted", None, "cancel", "o/1"), "receipt of a pending cancel")
    w.tick()
    eq((w.receipt("pA", "cc")["status"], w.receipt("pA", "cc")["outcome"]),
       ("completed", "cancelled"), "receipt of a processed cancel")
    eq((w.receipt("pA", "rc")["status"], w.receipt("pA", "rc")["reason"],
        w.receipt("pA", "rc")["resultTick"]), ("cancelled", "CANCELLED", "2"),
       "receipt of a cancelled command")
    eq(set(w.receipt("pA", "cc")), set(w.receipt("pA", "rc")), "both receipt kinds have one shape")
    eq(w.receipt("pB", "rc"), None, "receipts are per principal")

    # world identity and registry (S10, S11)
    w = world()
    eq(w.head()["worldId"], "w-test", "default worldId")
    env = {"schema": "decision-adoption-v1",
           "request": {"schemaVersion": "1", "worldId": "w-test", "requestId": "r1",
                       "use": "nli", "role": "judge", "subject": "A", "observedTick": "0",
                       "input": None, "inputDigest": sha(b'["decision-input-v1",null]'),
                       "allowedResultType": "nli", "deadlineTick": "1"},
           "result": {"worldId": "w-test", "requestId": "r1",
                      "inputDigest": sha(b'["decision-input-v1",null]'),
                      "providerId": "stub", "providerVersion": "1", "policyVersion": "p1",
                      "status": "resolved", "resultType": "nli", "value": "neutral",
                      "evidenceRefs": []}}

    def adopt_with(request=None, result=None):
        e = json.loads(json.dumps(env))
        e["request"].update(request or {})
        e["result"].update(result or {})
        return world().adopt(e)["code"]

    eq(adopt_with(), "ADOPTED", "adoption on the default world")
    eq(adopt_with(result={"value": "maybe"}), INV, "nli value outside the enumeration")
    eq(adopt_with(result={"value": None}), INV, "resolved result needs a value")
    eq(adopt_with(result={"status": "unavailable", "value": "neutral"}), INV,
       "unresolved result must carry null")
    eq(adopt_with(result={"status": "unavailable", "value": None}), "NOT_ADOPTABLE", "unavailable")
    eq(adopt_with(request={"use": "other"}), INV, "unknown use")
    eq(adopt_with(request={"schemaVersion": "2"}), INV, "unknown schemaVersion")
    eq(adopt_with(request={"requestId": "r1\n"}, result={"requestId": "r1\n"}), INV,
       "requestId with a trailing newline")
    eq(adopt_with(result={"evidenceRefs": ["ok", "not ok"]}), INV, "evidenceRefs must be Ids")
    eq(adopt_with(result={"requestId": "r2"}), "DECISION_MISMATCH", "requestId differs")
    eq(adopt_with(request={"observedTick": "1"}), "DECISION_MISMATCH", "observed in the future")
    eq(adopt_with(request={"deadlineTick": "0"}), "EXPIRED", "deadline boundary: 0 + 1 > 0")
    eq(adopt_with(request={"allowedResultType": "choice"},
                  result={"resultType": "choice", "value": "option-a"}), "ADOPTED", "choice value")
    eq(adopt_with(request={"allowedResultType": "choice"},
                  result={"resultType": "choice", "value": "not an id"}), INV, "choice must be an Id")
    eq(adopt_with(request={"allowedResultType": "score"},
                  result={"resultType": "score", "value": "007"}), INV, "score must be an IntString")
    tiny = m.World("0" * 64, dict(base, limits=dict(lim, maxCommandBytes=str(len(m.c1(env)) - 1))))
    eq(tiny.adopt(env)["code"], INV, "adoption envelope over the raw byte cap")
    exact = m.World("0" * 64, dict(base, limits=dict(lim, maxCommandBytes=str(len(m.c1(env))))))
    eq(exact.adopt(env)["code"], "ADOPTED", "adoption envelope exactly at the cap")
    eq(world().adopt_raw(m.c1(env), world_id="w-other")["code"], NA, "router addressed another world")
    v2 = sha(b'["rules-v1",{"id":"r1","version":"2"}]')
    eq(m.RULES_V2_DIGEST, v2, "test alias digest (r1 version 2)")
    eq(m.World("0" * 64, base, registry=(m.RULES_DIGEST,)).switch_rules(v2)["code"],
       "UNSUPPORTED_VERSION", "the alias is only known where it is registered")
    eq(world().switch_rules(v2)["code"], "RULES_SWITCHED", "a fresh world is quiescent")
    eq(world().switch_rules(v2.upper())["code"], INV, "uppercase digest is not Hex64")
    eq(world().switch_rules(v2 + "\n")["code"], INV, "digest with a trailing newline")


def check_x2():
    name = "x2-intake"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["params"]["limits"]["maxCommandBytes"], "300", name + ": maxCommandBytes variant")
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (INV, 0, z, None),                                            # 301 raw bytes
        (ACC, 0, z, None),                                            # 300 raw bytes -> o/1
        (INV, 0, z, None),                                            # cap before idempotency
        (DUP, 0, z, None),
        (INV, 0, z, None),                                            # canonical form too long
        (INV, 0, z, None),                                            # lone 0xFF
        (INV, 0, z, None),                                            # overlong encoding
        (INV, 0, z, None),                                            # encoded surrogate
        (INV, 0, z, None),                                            # raw non-NFC
        (INV, 0, z, None),                                            # BOM
        (INV, 0, z, None),                                            # empty input
        (ACC, 0, z, None),                                            # cancel c1 -> c/2
        (DUP, 0, z, None),
        (INV, 0, z, None),                                            # key "k2\n"
        (INV, 0, z, None),                                            # orderId "o/1\n"
        (INV, 0, z, None),                                            # expiresTick "9\n"
        (INV, 0, z, None),                                            # qty "1\n"
        (INV, 0, z, None),                                            # 65-character key
        (ACC, 0, z, None),                                            # 64-character key -> o/3
        (INV, 0, z, None),                                            # depth 17
        (NA, 0, z, None),                                             # principal "pA\n"
        (TICKED, 1, (6, 4, 0), [ok("j/1/0", 1), cjob("c/2", "cancelled"), ok("j/3/0", 2)]),
        (TICKED, 2, (6, 4, 0), []),
    ])
    expect_orders(name, golden, {"o/1": ("cancelled", "1", "CANCELLED"),
                                 "o/3": ("completed", "1", None)})
    eq(golden["steps"][-1]["commitNo"], "5", name + ": three accepts and two ticks")
    eq(len(world.control.t["inbox"]), 3, name + ": three inbox rows")
    check(world.control.get("inbox", ["pA", "k" * 64]) is not None, name + ": 64-character key stored")
    eq(world.control.get("inbox", ["pA", "k1"])["payloadDigest"], K1_DIGEST,
       name + ": padding does not change the digest")
    # the inputs are what the comments claim
    steps = scn["steps"]
    over, exact = raw_bytes(steps[0]), raw_bytes(steps[1])
    eq((len(over), len(exact)), (301, 300), name + ": raw sizes")
    eq((over.rstrip(b" "), exact.rstrip(b" ")), (K1_TEXT, K1_TEXT), name + ": padding is spaces only")
    eq(m.strict_parse(over), m.strict_parse(K1_TEXT), name + ": the oversize input parses to k1")
    big = steps[4]["payload"]
    g1_limits = m.strict_parse(G1_PARAMS_CANON)["limits"]
    check(len(m.c1(big)) > 300 and m.check_structure(big, g1_limits) == "command",
          name + ": kbig is well-formed and only too long")

    def cancel_bytes(key):
        return b'{"schema":"cancel-v1","key":"' + key + b'","orderId":"o/1"}'

    expected_hex = [cancel_bytes(b"c\xff"), cancel_bytes(b"\xc1\xa31"),
                    cancel_bytes(b"\xed\xa0\x80"), cancel_bytes(b"e\xcc\x81"),
                    b"\xef\xbb\xbf" + cancel_bytes(b"c1"), b"",
                    cancel_bytes(b"c1"), cancel_bytes(b"c1")]
    for i, want in enumerate(expected_hex):
        step = steps[5 + i]
        check("hex" in step and "utf8" not in step, name + ": step %d is a hex step" % (5 + i))
        eq(raw_bytes(step), want, name + ": step %d bytes" % (5 + i))
        if i < 6:
            rejects(want, name + ": step %d fails strict parsing" % (5 + i))
    eq(m.strict_parse(expected_hex[6]), {"schema": "cancel-v1", "key": "c1", "orderId": "o/1"},
       name + ": the well-formed hex input")
    eq([steps[13]["payload"]["key"], steps[14]["payload"]["orderId"],
        steps[15]["payload"]["expiresTick"],
        steps[16]["payload"]["plan"][0]["ops"][0]["qty"]],
       ["k2\n", "o/1\n", "9\n", "1\n"], name + ": trailing-newline fields")
    eq((len(steps[17]["payload"]["key"]), len(steps[18]["payload"]["key"])), (65, 64),
       name + ": key lengths")
    eq(steps[19]["utf8"], "[" * 17 + "]" * 17, name + ": 17-deep input")
    eq(steps[20]["as"], "pA\n", name + ": malformed principal")
    eq(m.check_structure(steps[20]["payload"], scn["params"]["limits"]), "command",
       name + ": the malformed principal sends a well-formed command")


def check_x3(s1_genesis):
    name = "x3-rules-decision"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["worldId"], "w-x3", name + ": explicit worldId")
    eq(world.head()["worldId"], "w-x3", name + ": head worldId")
    eq(golden["genesis"], s1_genesis, name + ": worldId does not influence genesis")
    v1 = sha(b'["rules-v1",' + RULES_CANON + b']')
    v2 = sha(b'["rules-v1",{"id":"r1","version":"2"}]')
    d_in = sha(b'["decision-input-v1",{"actor":"A","qty":"50","question":"may-transfer",'
               b'"resource":"grain","to":"B"}]')
    MIS, NOQ, SW, AD = "DECISION_MISMATCH", "NOT_QUIESCENT", "RULES_SWITCHED", "ADOPTED"
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (AD, 0, z, None),                                             # d1
        (DUP, 0, z, None),
        (DUP, 0, z, None),                                            # other value, same id
        (MIS, 0, z, None),                                            # observedTick 5 > 0
        (NA, 0, z, None),                                             # world w-test
        (NA, 0, z, None),                                             # result world w-test
        (MIS, 0, z, None),                                            # digest != H(input)
        (MIS, 0, z, None),                                            # result digest differs
        (MIS, 0, z, None),                                            # choice vs boolean
        ("NOT_ADOPTABLE", 0, z, None),
        ("NOT_ADOPTABLE", 0, z, None),                                # ... before the deadline test
        (EXP, 0, z, None),                                            # 0 + 1 > 0
        (INV, 0, z, None),                                            # "yes" is not a boolean
        (INV, 0, z, None),                                            # unknown field
        (ACC, 0, z, None),                                            # big -> o/1
        (TICKED, 1, z, [failed("j/1/0", INS)]),
        (INV, 1, z, None),                                            # "zz"
        ("UNSUPPORTED_VERSION", 1, z, None),
        ("NO_CHANGE", 1, z, None),
        (ACC, 1, z, None),                                            # k1 -> o/2
        (NOQ, 1, z, None),                                            # pending
        (TICKED, 2, (7, 3, 0), [ok("j/2/0", 1)]),
        (NOQ, 2, (7, 3, 0), None),                                    # waiting
        (TICKED, 3, (7, 3, 0), []),
        (TICKED, 4, (7, 3, 0), []),
        (TICKED, 5, (7, 3, 0), []),
        (TICKED, 6, (5, 3, 2), [ok("j/2/1", 2)]),
        (SW, 6, (5, 3, 2), None),                                     # -> v2
        ("NO_CHANGE", 6, (5, 3, 2), None),
        (ACC, 6, (5, 3, 2), None),                                    # k3 -> o/3
        (TICKED, 7, (4, 4, 2), [ok("j/3/0", 3)]),
        (AD, 7, (4, 4, 2), None),                                     # d8: 7 + 1 > 8 is false
        (EXP, 7, (4, 4, 2), None),                                    # d9: 7 + 1 > 7
        (SW, 7, (4, 4, 2), None),                                     # -> v1
        (TICKED, 8, (4, 4, 2), []),
    ])
    expect_orders(name, golden, {"o/1": ("failed", "0", INS), "o/2": ("completed", "2", None),
                                 "o/3": ("completed", "1", None)})
    eq(golden["steps"][-1]["commitNo"], "15", name + ": fifteen commits after genesis")
    eq([c["kind"] for c in world.commits],
       ["genesis", "decision", "accept", "tick", "accept", "tick", "tick", "tick", "tick", "tick",
        "rules", "accept", "tick", "decision", "rules", "tick"], name + ": commit kinds")
    eq(scn["steps"][17]["rules"], "1" * 64, name + ": unregistered digest")
    switches = [s["rules"] for s in scn["steps"] if s["op"] == "switchRules"]
    eq(switches, ["zz", "1" * 64, v1, v2, v2, v2, v2, v1],
       name + ": digests used by the switch steps")
    eq(scn["steps"][0]["payload"]["request"]["inputDigest"], d_in, name + ": inputDigest by hand")
    # decision rows
    eq(sorted(k for k, _ in world.control.rows("decision")), ["d1", "d8"], name + ": decision rows")
    eq(world.control.get("decision", "d1"),
       {"requestId": "d1", "use": "exec-condition", "role": "judge", "subject": "A",
        "inputDigest": d_in, "resultType": "boolean", "providerId": "stub",
        "providerVersion": "1", "policyVersion": "p1", "value": True, "evidenceRefs": ["ev/1"],
        "observedTick": "0", "deadlineTick": "5", "adoptedAtTick": "0"}, name + ": decision d1")
    d8 = world.control.get("decision", "d8")
    eq((d8["value"], d8["resultType"], d8["adoptedAtTick"], d8["deadlineTick"]),
       ("42", "score", "7", "8"), name + ": decision d8")
    # decision commit
    c = world.commits[1]
    eq((c["kind"], c["tickBefore"], c["tickAfter"], c["cutoff"], c["executed"], c["deltas"],
        c["rules"]), ("decision", "0", "0", "0", [], [], v1), name + ": decision commit fields")
    eq(c["input"], {"principalId": "sys/router", "payload": scn["steps"][0]["payload"]},
       name + ": decision commit input")
    eq([(x["table"], x["key"], x["before"]) for x in c["control"]], [("decision", "d1", None)],
       name + ": decision commit changes one row")
    eq(c["stateRoot"], golden["genesis"]["stateRoot"], name + ": adoption leaves state alone")
    eq(world.commits[2]["cutoff"], "1", name + ": adoption issued no acceptSeq")
    eq(world.commits[13]["cutoff"], "3", name + ": second decision commit cutoff")
    eq(trace[15]["deltas"], 0, name + ": the approved command produced no delta")
    # rules commits
    r = world.commits[10]
    eq((r["kind"], r["tickBefore"], r["tickAfter"], r["cutoff"], r["executed"], r["deltas"],
        r["input"], r["rules"]), ("rules", "6", "6", "2", [], [], {"rules": v2}, v2),
       name + ": rules commit fields")
    row0 = {"id": "rules", "gen": golden["genesis"]["genDigest"], "rules": v1,
            "params": golden["genesis"]["paramsDigest"], "canon": "c1", "rng": "r1",
            "effectiveTick": "0"}
    eq(r["control"], [{"table": "rules", "key": "rules", "before": row0,
                       "after": dict(row0, rules=v2, effectiveTick="7")}],
       name + ": rules commit changes the rules row only")
    eq(r["stateRoot"], world.commits[9]["stateRoot"], name + ": switching leaves state alone")
    eq([world.commits[i]["rules"] for i in (9, 10, 11, 12, 13, 14, 15)],
       [v1, v2, v2, v2, v2, v1, v1], name + ": rules digest carried by later commits")
    eq([d["rules"] for d in world.deltas], [v1, v1, v2], name + ": delta 3 carries the new digest")
    eq(world.commits[14]["control"][0]["after"], dict(row0, rules=v1, effectiveTick="8"),
       name + ": switching back")
    eq(world.control.get("rules", "rules"), dict(row0, rules=v1, effectiveTick="8"),
       name + ": final rules row")
    eq(world.head()["rules"], v1, name + ": head rules")
    eq(world.counters(), {"id": "counters", "acceptSeq": "3", "enqueueSeq": "4", "deltaSeq": "3"},
       name + ": counters")


def check_x4(s1_genesis):
    """S11.2 (profile v1): every string and key of an adoption envelope is printable ASCII;
    a violation is INVALID_DECLARATION at step 1, i.e. before the world check (step 2) and
    before the duplicate lookup (step 4)."""
    name = "x4-decision-ascii"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["worldId"], "w-x4", name + ": explicit worldId")
    eq(golden["genesis"], s1_genesis, name + ": worldId does not influence genesis")
    v1 = sha(b'["rules-v1",' + RULES_CANON + b']')
    AD = "ADOPTED"
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (INV, 0, z, None),                                            # hiragana in input
        (INV, 0, z, None),                                            # kanji key in input (raw)
        (INV, 0, z, None),                                            # U+0007 in input
        (INV, 0, z, None),                                            # U+007F in input
        (INV, 0, z, None),                                            # kanji role
        (INV, 0, z, None),                                            # kanji evidenceRef
        (INV, 0, z, None),                                            # other world + hiragana
        (NA, 0, z, None),                                             # other world, ASCII
        (AD, 0, z, None),                                             # ASCII text -> d1
        (INV, 0, z, None),                                            # hiragana d1 again: not DUPLICATE
        (TICKED, 1, z, []),
    ])
    expect_orders(name, golden, {})
    eq([s["commitNo"] for s in golden["steps"]], ["0"] * 8 + ["1", "1", "2"],
       name + ": only the adoption and the tick commit")
    eq([c["kind"] for c in world.commits], ["genesis", "decision", "tick"], name + ": commit kinds")
    eq(golden["final"], {"balances": {"A": "10", "B": "0", "G": "0"},
                         "bodies": {"A": ["0", "0"], "B": ["1", "0"]}, "orders": {}},
       name + ": final view")

    # inputs, digests typed by hand
    ja = b"\xe3\x81\x93\xe3\x82\x93\xe3\x81\xab\xe3\x81\xa1\xe3\x81\xaf"   # U+3053 3093 306B 3061 306F
    kanji_key = b"\xe6\x9c\xac\xe6\x96\x87"                                # U+672C 6587
    ja_text = "".join(chr(c) for c in (0x3053, 0x3093, 0x306B, 0x3061, 0x306F))
    eq(ja_text.encode("utf-8"), ja, name + ": hiragana UTF-8 by hand")
    eq(chr(0x672C) + chr(0x6587), kanji_key.decode("utf-8"), name + ": kanji key UTF-8 by hand")

    def d_input(text, key=b"lines"):
        return sha(b'["decision-input-v1",{"question":"is-greeting","utterance":{"lang":"ja","'
                   + key + b'":["' + text + b'"]}}]')

    d_ascii = d_input(b"konnichiwa ~")
    d_ja = d_input(ja)
    d_bel = d_input(b"konnichiwa\\u0007")          # C1 escapes U+0007 as \u0007
    d_del = d_input(b"konnichiwa\x7f")              # C1 leaves U+007F as the raw byte
    d_key = d_input(b"konnichiwa ~", kanji_key)     # RFC 8785 order: "lang" < U+672C...
    steps = scn["steps"]
    P = [s.get("payload") for s in steps]
    good = P[8]
    eq(good["request"]["input"],
       {"question": "is-greeting", "utterance": {"lang": "ja", "lines": ["konnichiwa ~"]}},
       name + ": adopted input")
    eq((good["request"]["inputDigest"], good["result"]["inputDigest"]), (d_ascii, d_ascii),
       name + ": adopted inputDigest == H(input), by hand")
    check(" " in "konnichiwa ~" and "~" in "konnichiwa ~", name + ": adopted text has 0x20 and 0x7E")

    def variant(base, text=None, digest=None, world_id=None, role=None, refs=None):
        e = json.loads(json.dumps(base))
        if text is not None:
            e["request"]["input"]["utterance"]["lines"] = [text]
        if digest is not None:
            e["request"]["inputDigest"] = e["result"]["inputDigest"] = digest
        if world_id is not None:
            e["request"]["worldId"] = e["result"]["worldId"] = world_id
        if role is not None:
            e["request"]["role"] = role
        if refs is not None:
            e["result"]["evidenceRefs"] = refs
        return e

    kanji_role = chr(0x5BE9) + chr(0x5224)
    kanji_ref = chr(0x8A3C) + chr(0x62E0)
    eq(P[0], variant(good, text=ja_text, digest=d_ja), name + ": step 0 = adopted, hiragana text")
    eq(P[2], variant(good, text="konnichiwa\x07", digest=d_bel), name + ": step 2 = adopted, U+0007")
    eq(P[3], variant(good, text="konnichiwa\x7f", digest=d_del), name + ": step 3 = adopted, U+007F")
    eq(P[4], variant(good, role=kanji_role), name + ": step 4 = adopted, kanji role")
    eq(P[5], variant(good, refs=["ev/1", kanji_ref]), name + ": step 5 = adopted, kanji ref")
    eq(P[6], variant(good, text=ja_text, digest=d_ja, world_id="w-other"),
       name + ": step 6 = step 0 addressed to another world")
    eq(P[7], variant(good, world_id="w-other"), name + ": step 7 = adopted, other world")
    eq(P[9], P[0], name + ": step 9 re-sends step 0")
    eq([s["op"] for s in steps], ["adopt", "adoptRaw"] + ["adopt"] * 8 + ["tick"], name + ": ops")
    for i in (0, 2, 3, 4, 5, 6, 9):
        check(m.strict_parse(jcs(P[i])) == P[i], name + ": step %d is inside the C1 domain" % i)
    # step 1: the adopted envelope with the key "lines" renamed to two kanji and its digest
    # recomputed (RFC 8785 bytes; C1 itself is undefined for a non-ASCII key)
    want = jcs(good).replace(b'"lines"', b'"' + kanji_key + b'"').replace(
        d_ascii.encode(), d_key.encode())
    check("utf8" in steps[1] and "hex" not in steps[1], name + ": step 1 is a utf8 adoptRaw step")
    eq(raw_bytes(steps[1]), want, name + ": step 1 bytes")
    eq(want.count(d_key.encode()), 2, name + ": step 1 carries its digest twice")
    rejects(want, name + ": a non-ASCII key already fails strict parsing (S1.1 key rule)")
    # which check fires inside step 1 (all are INVALID_DECLARATION; not in the golden)
    probe = m.World("0" * 64, scn["params"], world_id="w-x4")
    for i in (0, 2, 3, 4, 5, 6, 9):
        eq(probe.adopt(P[i]).get("detail"), "adoption: string is not printable ASCII",
           name + ": step %d is rejected by the ASCII scan" % i)
    eq((m.is_id(kanji_role), m.is_id(kanji_ref)), (False, False),
       name + ": the Id checks would reject the kanji role/ref as well")
    eq(probe.head()["commitNo"], "0", name + ": the probe recorded nothing")

    # boundaries on fresh worlds (digests by the independent serialiser)
    def adopt_input(inp):
        e = json.loads(json.dumps(good))
        e["request"]["input"] = inp
        e["request"]["inputDigest"] = e["result"]["inputDigest"] = h2("decision-input-v1", inp)
        return m.World("0" * 64, scn["params"], world_id="w-x4").adopt(e)["code"]

    for ch, code, label in ((" ", AD, "0x20"), ("~", AD, "0x7E"), ("\x1f", INV, "0x1F"),
                            ("\x7f", INV, "0x7F"), ("\x80", INV, "U+0080"), ("\t", INV, "tab"),
                            ("\n", INV, "newline"), ("\x00", INV, "U+0000"),
                            ("\xe9", INV, "U+00E9"), ("\U0001F600", INV, "astral")):
        eq(adopt_input({"q": "a" + ch + "b"}), code, name + ": input string with " + label)
    eq(adopt_input(""), AD, name + ": empty input string")
    eq(adopt_input({"a b~": ["x", {"y": ["z", None, True]}]}), AD, name + ": nested ASCII input")
    eq(adopt_input({"a": ["x", {"y": ["z", "\xe9"]}]}), INV, name + ": non-ASCII at depth 5")
    eq(adopt_input({"a\x7fb": "x"}), INV, name + ": key with U+007F")
    eq(adopt_input({"\xe9": "x"}), INV, name + ": non-ASCII key via the parsed-payload path")

    # the one adoption and the tick
    eq(sorted(k for k, _ in world.control.rows("decision")), ["d1"], name + ": decision rows")
    eq(world.control.get("decision", "d1"),
       {"requestId": "d1", "use": "classification", "role": "judge", "subject": "A",
        "inputDigest": d_ascii, "resultType": "choice", "providerId": "stub",
        "providerVersion": "1", "policyVersion": "p1", "value": "greeting",
        "evidenceRefs": ["ev/1"], "observedTick": "0", "deadlineTick": "3",
        "adoptedAtTick": "0"}, name + ": decision d1")
    c = world.commits[1]
    eq((c["kind"], c["tickBefore"], c["tickAfter"], c["cutoff"], c["executed"], c["deltas"],
        c["rules"]), ("decision", "0", "0", "0", [], [], v1), name + ": decision commit fields")
    eq(c["input"], {"principalId": "sys/router", "payload": good}, name + ": decision commit input")
    eq([(x["table"], x["key"], x["before"]) for x in c["control"]], [("decision", "d1", None)],
       name + ": decision commit changes one row")
    eq(c["stateRoot"], golden["genesis"]["stateRoot"], name + ": adoption leaves state alone")
    t = world.commits[2]
    eq((t["kind"], t["tickBefore"], t["tickAfter"], t["cutoff"], t["input"], t["executed"],
        t["deltas"]), ("tick", "0", "1", "0", None, [], []), name + ": tick commit fields")
    eq([(x["table"], x["key"]) for x in t["control"]], [("clock", "clock")],
       name + ": the tick changes the clock only")
    eq(world.counters(), {"id": "counters", "acceptSeq": "0", "enqueueSeq": "0", "deltaSeq": "0"},
       name + ": counters")
    for no, rec in enumerate(world.commits):
        check(all(b < 0x80 for b in jcs(rec)), name + ": commit %d is ASCII" % no)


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
    check_x2()
    check_x3(s2["genesis"])
    check_x4(s2["genesis"])
    adhoc_checks()
    if FAILURES:
        print("selfcheck: %d of %d checks FAILED" % (len(FAILURES), CHECKS))
        return 1
    print("selfcheck: all %d checks passed" % CHECKS)
    return 0


if __name__ == "__main__":
    sys.exit(main())
