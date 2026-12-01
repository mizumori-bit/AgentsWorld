"""Self-check for the Phase 0 reference implementation (profile v2).

    python tools/refimpl/selfcheck.py

Every expectation below is derived by hand from the profile's rules (balances,
order statuses, codes, executed lists, delta counts, receipts) or from byte
strings typed out by hand and hashed with hashlib directly.  Nothing here is
pasted from the implementation's own output.
"""
import hashlib
import json
import os
import random
import re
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
ZERO = "0" * 64

K1_TEXT = (b'{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":['
           b'{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},'
           b'{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}')
K1_CANON = (b'{"actor":"A","expiresTick":"9","key":"k1","plan":['
            b'{"after":"0","ops":[{"kind":"TRANSFER","qty":"3","resource":"grain","to":"B"}]},'
            b'{"after":"4","ops":[{"kind":"TRANSFER","qty":"2","resource":"grain","to":"G"}]}],'
            b'"schema":"command-v1"}')
K1_DIGEST = "5d251be1ff2c11f2c2865d2a230fb10334f82f6e6e48275cd108dc3187f496a9"

# profile v2 S4.1 G1, typed in canonical order
G1_PARAMS_CANON = (
    b'{"balances":{"A":"10","B":"0","G":"0"},"height":"2","lifespanEnd":"1000",'
    b'"limits":{"maxAdmissionsPerPrincipalPerTick":"4","maxCommandBytes":"8192",'
    b'"maxLiveOrdersPerPrincipal":"16","maxOpsPerStage":"8","maxSpanTicks":"64",'
    b'"maxStages":"8","rootBudget":"128","tickBudget":"128"},'
    b'"principals":{"pA":["A"],"pB":["B"]},"resource":"grain","schema":"g1-params-v2",'
    b'"width":"3"}')
GEN_CANON = b'{"id":"g1","version":"2"}'
RULES_CANON = b'{"id":"r2","version":"1"}'
ALIAS_CANON = b'{"id":"r2","version":"2"}'
GEN = sha(b'["gen-v1",' + GEN_CANON + b']')
RULES = sha(b'["rules-v1",' + RULES_CANON + b']')
ALIAS = sha(b'["rules-v1",' + ALIAS_CANON + b']')

# profile v2 S8.3, typed from the text
PUBLIC_RECEIPT_FIELDS = {"principalId", "key", "kind", "payloadDigest", "principalSeq",
                         "eligibleTick", "status", "reason", "resultTick", "pc", "stageCount",
                         "deltaCount", "targetKey", "outcome"}
INTERNAL_FIELDS = {"acceptSeq", "orderId", "jobId", "enqueueSeq", "deltaSeq", "deltaSeqs"}
RE_INTERNAL_ID = re.compile(r"(^|[^A-Za-z0-9])[ojc]/[0-9]")


# ---------------------------------------------------------------------------
# (a) canon / parser / R1 unit checks
# ---------------------------------------------------------------------------

def unit_checks():
    k1 = m.strict_parse(K1_TEXT)
    eq(m.payload_digest(k1), K1_DIGEST, "known vector payloadDigest(k1)")
    eq(m.c1(k1), K1_CANON, "C1(k1) typed by hand")
    eq(sha(b'["request-v1",' + K1_CANON + b']'), K1_DIGEST, "known vector via raw sha256")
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
    eq(m.row_hash("principal", "pA", {"principalId": "pA", "seq": "0"}),
       sha(b'["row","principal","pA",{"principalId":"pA","seq":"0"}]'), "rowHash, string key")
    eq(m.row_hash("balance", ["A", "grain"], {"actorId": "A", "resource": "grain", "qty": "10"}),
       sha(b'["row","balance",["A","grain"],{"actorId":"A","qty":"10","resource":"grain"}]'),
       "rowHash, composite key passed as an array (S12)")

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
    # no v1 code paths are kept (S13.3)
    for old in ("cancel-v1\"", "g1-params-v1", "maxLiveOrdersWorld", "maxAdmissionsPerTick\"",
                "\"delta-v1\"", "\"commit-v1\"", "\"r1\", \"version\"",
                "maxLiveUnits", "live_units"):     # the superseded v2 draft rule as well
        check(old not in source.replace("cancel-v1 included", ""),
              "mwref.py has no v1 code path: " + old)

    # cost (S6.3)
    plan = k1["plan"]
    eq((m.stage_cost(plan, 0), m.stage_cost(plan, 1), m.root_cost(plan)), (7, 2, 9), "k1 cost")

    # digests and R1 from hand-typed canonical bytes (S2, S3)
    eq(m.GEN_DIGEST, GEN, "genDigest (g1 version 2)")
    eq(m.RULES_DIGEST, RULES, "rulesDigest (r2 version 1)")
    eq(m.RULES_ALIAS_DIGEST, ALIAS, "S11.1 test alias (r2 version 2)")
    check(len({GEN, RULES, ALIAS}) == 3, "three distinct digests")
    eq(m.DEFAULT_REGISTRY, (RULES, ALIAS), "the reference implementation registers both")
    draw = sha(('["draw-v1","' + ZERO + '","' + GEN + '","terrain","1,1","0","0"]').encode())
    eq(m.draw_hex(ZERO, GEN, "terrain", "1,1", "0", "0"), draw, "drawHex")
    eq(m.draw64(ZERO, GEN, "terrain", "1,1", "0", "0"), int(draw[:16], 16), "draw64")
    eq(m.draw_bit(ZERO, GEN, "terrain", "1,1", "0", "0"), int(draw[15], 16) & 1, "bit")
    tiny = {"deltaSeq": "1"}
    eq(m.delta_digest(tiny), sha(b'["delta-v2",{"deltaSeq":"1"}]'), "deltaDigest domain delta-v2")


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


class Store:
    """Independent row store {table: {jcs(key): (key, row)}} used for replay."""

    def __init__(self, tables):
        self.t = {name: {jcs(k): (k, r) for k, r in rows.values()}
                  for name, rows in tables.t.items()}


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


def expand(steps):
    out = []
    for s in steps:
        out += [s] * (int(s["count"]) if s["op"] == "tick" else 1)
    return out


def run_parsed(scn):
    trace = []
    steps = expand(scn["steps"])

    def observe(index, kind, result, world):
        entry = {"kind": kind, "code": result["code"], "bal": bal(world), "pos": pos(world),
                 "deltas": len(world.deltas), "head": world.head(), "result": result,
                 "step": steps[index]}
        if kind == "tick":
            entry["executed"] = [(e["jobId"], e["outcome"], e["reason"], e["deltaSeq"])
                                 for e in result["executed"]]
        trace.append(entry)

    golden, world = run_scenario(scn, observe)
    return golden, world, trace


def run(name):
    """Run a scenario; returns (scenario, golden, world, trace), one trace entry per step."""
    scn = load_scenario(scenario_path(name))
    golden, world, trace = run_parsed(scn)
    return scn, golden, world, trace


def apply_items(name, label, store, items, tables):
    """Replay one list of S8.0 change items, checking beforeHash against the current row."""
    eq(items, sorted(items, key=lambda it: (it["table"].encode(), jcs(it["key"]))),
       label + ": change items sorted by (table, C1(key))")
    eq(len({(it["table"], jcs(it["key"])) for it in items}), len(items),
       label + ": one change item per row")
    for it in items:
        eq(set(it), {"table", "key", "beforeHash", "after"}, label + ": change item fields")
        check(it["table"] in tables, label + ": change item table belongs to the domain")
        if it["table"] not in tables:
            continue
        cur = store.t[it["table"]].get(jcs(it["key"]))
        if cur is None:
            eq(it["beforeHash"], None, label + ": beforeHash is null for a new row")
        else:
            eq(it["beforeHash"], h2("row", it["table"], it["key"], cur[1]),
               label + ": beforeHash is the rowHash of the previous row")
            check(it["after"] is None or jcs(it["after"]) != jcs(cur[1]),
                  label + ": unchanged rows are not listed")
        if it["after"] is None:
            store.t[it["table"]].pop(jcs(it["key"]), None)
        else:
            store.t[it["table"]][jcs(it["key"])] = (it["key"], it["after"])


def cancel_invariants(label, ct, max_admissions):
    """After every commit (on the replayed control rows), S6.4 step 4 "upper bound of
    pending cancel jobs": per principal, pending cancel jobs <= maxAdmissionsPerPrincipal-
    PerTick, and they all share one dueTick (one admission window, step 4(b)); per order,
    at most one pending cancel job (step 3), and only the owner's."""
    orders = {r["orderId"]: r for _, r in ct.t["order"].values()}
    pend, due, per_order = {}, {}, {}
    for _, j in ct.t["job"].values():
        if j["kind"] == "cancel" and j["status"] == "pending":
            p = j["issuer"][0]
            pend[p] = pend.get(p, 0) + 1
            due.setdefault(p, set()).add(j["dueTick"])
            per_order[j["orderId"]] = per_order.get(j["orderId"], 0) + 1
            check(orders[j["orderId"]]["issuer"][0] == p,
                  label + ": a pending cancel targets its own principal's order")
    for p, n in pend.items():
        check(n <= max_admissions, "%s: %s has %d pending cancels <= %d admissions per tick"
              % (label, p, n, max_admissions))
        eq(len(due[p]), 1, "%s: %s's pending cancels come from one admission window" % (label, p))
    check(all(n == 1 for n in per_order.values()), label + ": at most one pending cancel per order")


def replay_checks(name, scn, world):
    """S8.0 Replay: from the genesis rows, apply every delta's changes and every
    commit's control items, checking beforeHash, and compare both roots after
    every commit.  Then S8.2 Verify: re-execute every commit from its record
    alone (the accept body is taken from the new inbox row's after-image)."""
    g0 = world.commits[0]["input"]
    w0 = m.World(g0["seed"], g0["params"], world_id=world.world_id)
    st, ct = Store(w0.state), Store(w0.control)
    deltas = iter(world.deltas)
    for no, rec in enumerate(world.commits[1:], 1):
        label = "%s commit %d" % (name, no)
        for d in rec["deltas"]:
            delta = next(deltas)
            eq(d, sha(b'["delta-v2",' + jcs(delta) + b']'), label + ": deltaDigest (delta-v2)")
            apply_items(name, label + " delta", st, delta["changes"], m.STATE_TABLES)
        apply_items(name, label + " control", ct, rec["control"], m.CONTROL_TABLES)
        eq(naive_root("state", st), rec["stateRoot"], label + ": replayed stateRoot")
        eq(naive_root("control", ct), rec["controlRoot"], label + ": replayed controlRoot")
        cancel_invariants(label, ct, int(g0["params"]["limits"]["maxAdmissionsPerPrincipalPerTick"]))
        if rec["kind"] == "accept":
            inp = rec["input"]
            eq(set(inp), {"principalId", "payloadDigest"}, label + ": accept input is {principalId, payloadDigest}")
            new_inbox = [it for it in rec["control"] if it["table"] == "inbox"]
            eq([(it["beforeHash"], it["key"][0]) for it in new_inbox], [(None, inp["principalId"])],
               label + ": exactly one new inbox row, of the input's principal")
            row = new_inbox[0]["after"]
            eq(sha(b'["request-v1",' + jcs(row["body"]) + b']'), inp["payloadDigest"],
               label + ": H(request-v1, inbox body) == input.payloadDigest")
            eq((row["principalId"], row["payloadDigest"]), (inp["principalId"], inp["payloadDigest"]),
               label + ": inbox row agrees with the input")
            prin = [it for it in rec["control"] if it["table"] == "principal"]
            eq([it["after"] for it in prin],
               [{"principalId": inp["principalId"], "seq": row["principalSeq"]}],
               label + ": principal row carries the new principalSeq")
            eq((rec["executed"], rec["deltas"], rec["tickBefore"] == rec["tickAfter"]),
               ([], [], True), label + ": accept commit shape")
    check(next(deltas, None) is None, name + ": every delta is listed by a commit")
    # Verify by re-execution from the records alone
    v = m.World(g0["seed"], g0["params"], world_id=world.world_id)
    eq(v.commit_hashes[0], world.commit_hashes[0], name + ": verify genesis")
    for no, rec in enumerate(world.commits[1:], 1):
        k = rec["kind"]
        if k == "accept":
            body = [it for it in rec["control"] if it["table"] == "inbox"][0]["after"]["body"]
            code = v.accept(rec["input"]["principalId"], body)["code"]
            want = ACC
        elif k == "tick":
            code, want = v.tick()["code"], TICKED
        elif k == "rules":
            code, want = v.switch_rules(rec["input"]["rules"])["code"], "RULES_SWITCHED"
        else:
            code, want = v.adopt(rec["input"]["payload"])["code"], "ADOPTED"
        eq(code, want, "%s: verify commit %d re-executes" % (name, no))
        eq(v.log_head, world.commit_hashes[no], "%s: verify commit %d reproduces the hash" % (name, no))


def receipt_checks(label, receipt, principal):
    """The S8.3 public receipt: exact field set, the requester's own, no internal ids."""
    eq(set(receipt), PUBLIC_RECEIPT_FIELDS, label + ": public receipt field set")
    check(not (set(receipt) & INTERNAL_FIELDS),
          label + ": no acceptSeq/orderId/jobId/enqueueSeq/deltaSeq in the receipt")
    eq(receipt["principalId"], principal, label + ": receipt belongs to the requester")
    for k, v in receipt.items():
        if isinstance(v, str) and k not in ("key", "targetKey"):
            check(not RE_INTERNAL_ID.search(v), label + ": no internal identifier in " + k)
    if receipt["kind"] == "command":
        check(receipt["targetKey"] is None and receipt["outcome"] is None
              and m.is_int_string(receipt["deltaCount"]), label + ": command receipt shape")
    else:
        check(all(receipt[k] is None for k in ("reason", "resultTick", "pc", "stageCount",
                                               "deltaCount")) and m.is_id(receipt["targetKey"]),
              label + ": cancel receipt shape")


def response_checks(name, scn, trace):
    """S9: a response names no other principal and no internal identifier."""
    principals = set(scn["params"]["principals"]) | {"sys/router"}
    for i, tr in enumerate(trace):
        res, step = tr["result"], tr["step"]
        label = "%s[%d]" % (name, i)
        if step["op"] == "tick":
            eq(set(res), {"code", "executed"}, label + ": tick result fields")
            continue
        allowed = {"code", "detail", "retryAfterTick", "receipt"}
        check(set(res) <= allowed, label + ": response fields %r" % sorted(res))
        me = step.get("as")
        detail = res.get("detail", "")
        for q in principals - {me}:
            check(q not in detail, label + ": detail does not name principal " + q)
        check(not RE_INTERNAL_ID.search(detail), label + ": detail names no internal identifier")
        if res["code"] in (NA, REUSED):
            eq(res, {"code": res["code"]}, label + ": %s carries nothing else" % res["code"])
        if res["code"] == BUSY:
            eq(res, {"code": BUSY, "retryAfterTick": str(int(tr["head"]["tick"]) + 1)},
               label + ": BUSY carries retryAfterTick = E only")
        if step["op"] in ("accept", "acceptRaw") and res["code"] in (ACC, DUP):
            eq(set(res), {"code", "receipt"}, label + ": ACCEPTED/DUPLICATE carry the receipt")
            receipt_checks(label, res["receipt"], me)


def generic_checks(name, scn, golden, world, trace):
    """Invariants that hold for every scenario, whatever its content."""
    g = golden["genesis"]
    eq(len(golden["steps"]), len(trace), name + ": one output element per expanded step")
    prev = {"commitNo": "0", "tick": "0", "stateRoot": g["stateRoot"],
            "controlRoot": g["controlRoot"], "logHead": g["logHead"]}
    total0 = sum(int(v) for v in scn["params"]["balances"].values())
    for i, (out, tr) in enumerate(zip(golden["steps"], trace)):
        eq(set(out), {"code", "commitNo", "tick", "stateRoot", "controlRoot", "logHead"},
           "%s[%d] golden step fields" % (name, i))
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
    head = ZERO
    rules_now = RULES
    delta_rules = []
    for no, rec in enumerate(world.commits):
        if rec["kind"] == "rules":
            rules_now = rec["input"]["rules"]
        eq(rec["rules"], rules_now, "%s commit %d carries the rules digest in effect" % (name, no))
        delta_rules += [rules_now] * len(rec["deltas"])
        eq(rec["commitNo"], str(no), "%s commit %d numbering" % (name, no))
        eq(m.c1(rec), jcs(rec), "%s commit %d: c1 == independent serialiser" % (name, no))
        head = sha(b'["commit-v2","' + head.encode() + b'",' + jcs(rec) + b']')
        eq(world.commit_hashes[no], head, "%s commit %d hash chain (commit-v2)" % (name, no))
        eq(set(rec), {"commitNo", "kind", "tickBefore", "tickAfter", "cutoff", "input",
                      "executed", "deltas", "control", "stateRoot", "controlRoot", "rules"},
           "%s commit %d field set" % (name, no))
    eq(world.log_head, head, name + " logHead is the last commitHash")
    eq(world.commits[0]["control"], [], name + " genesis commit lists no control rows")
    # deltas
    for n, d in enumerate(world.deltas):
        eq(d["deltaSeq"], str(n + 1), name + " deltaSeq is gapless")
        eq((d["class"], d["rng"], d["rules"]), ("V", [], delta_rules[n]), name + " delta constants")
        eq(set(d), {"deltaSeq", "tick", "execIndex", "class", "cause", "rules", "ops", "changes",
                    "rng"}, name + " delta field set")
    # roots: independent tree, insertion-order insensitivity
    eq(world.state_root(), naive_root("state", world.state, 7), name + " stateRoot vs naive tree")
    eq(world.control_root(), naive_root("control", world.control, 11),
       name + " controlRoot vs naive tree")
    eq(m.domain_root("state", shuffled_copy(world.state, 3)), world.state_root(),
       name + " stateRoot insensitive to row insertion order")
    eq(m.domain_root("control", shuffled_copy(world.control, 5)), world.control_root(),
       name + " controlRoot insensitive to row insertion order")
    # S8.0 replay / S8.2 verify, S8.3 receipts, S9 responses
    replay_checks(name, scn, world)
    response_checks(name, scn, trace)
    rec_final = golden["final"]["receipts"]
    inbox_keys = sorted(k for k, _ in world.control.rows("inbox"))
    eq(sorted([p, k] for p, ks in rec_final.items() for k in ks), inbox_keys,
       name + ": final.receipts has one receipt per inbox row")
    for p, ks in rec_final.items():
        for k, r in ks.items():
            receipt_checks("%s final %s/%s" % (name, p, k), r, p)
            eq(r["key"], k, name + ": final receipt key")
    eq(set(golden["final"]), {"balances", "bodies", "orders", "receipts"}, name + ": final fields")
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


def expect_receipts(name, golden, expected):
    """expected: {principal: {key: (status, principalSeq, deltaCount, outcome)}}."""
    actual = {p: {k: (r["status"], r["principalSeq"], r["deltaCount"], r["outcome"])
                  for k, r in ks.items()}
              for p, ks in golden["final"]["receipts"].items()}
    eq(actual, expected, name + ": final receipts (status, principalSeq, deltaCount, outcome)")


def cr(status, seq, dc):
    """Expected command receipt summary."""
    return (status, str(seq), str(dc), None)


def kr(seq, outcome):
    """Expected cancel receipt summary (processed cancel)."""
    return ("completed", str(seq), None, outcome)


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
    eq(scn["seed"], ZERO, name + ": G1 seed")
    eq(m.c1(scn["params"]), G1_PARAMS_CANON, name + ": G1 params canonical bytes")
    # the fixture file is maintained elsewhere; compare once it is on v2
    with open(os.path.join(ROOT, "fixtures", "g1", "params.json"), "rb") as f:
        fixture = m.strict_parse(f.read())
    if fixture.get("schema") == "g1-params-v2":
        eq(m.c1(fixture), G1_PARAMS_CANON, name + ": fixtures/g1/params.json equals profile G1")
    else:
        print("note: fixtures/g1/params.json is not g1-params-v2 yet (%s)" % fixture.get("schema"))
    with open(os.path.join(ROOT, "fixtures", "g1", "seed.txt"), "r", encoding="ascii") as f:
        eq(f.read().strip(), ZERO, name + ": fixtures/g1/seed.txt")
    g = golden["genesis"]
    pdig = sha(b'["params-v1",' + G1_PARAMS_CANON + b']')
    eq((g["genDigest"], g["rulesDigest"], g["paramsDigest"]), (GEN, RULES, pdig),
       name + ": digests from hand-typed bytes")
    eq({t: len(world.state.t[t]) for t in world.state.t},
       {"actor": 3, "balance": 3, "body": 2, "cell": 6}, name + ": state row counts")
    eq({t: len(world.control.t[t]) for t in world.control.t},
       {"authority": 2, "clock": 1, "counters": 1, "decision": 0, "inbox": 0, "job": 0,
        "order": 0, "principal": 2, "rules": 1}, name + ": control row counts")
    passable = []
    for x in range(3):
        eq(world.state.get("cell", "%d,0" % x), {"x": str(x), "y": "0", "passable": True},
           name + ": upper row passable")
        key = "%d,1" % x
        d = sha(('["draw-v1","' + ZERO + '","' + GEN + '","terrain","' + key + '","0","0"]').encode())
        passable.append(int(d[15], 16) % 2 == 0)
        eq(world.state.get("cell", key), {"x": str(x), "y": "1", "passable": passable[-1]},
           name + ": lower cell %s from an independent draw" % key)
    eq(passable, [False, True, True], name + ": G1 v2 terrain of the lower row (regression pin)")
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
    eq([world.control.get("principal", p) for p in ("pA", "pB", "pG")],
       [{"principalId": "pA", "seq": "0"}, {"principalId": "pB", "seq": "0"}, None],
       name + ": one principal row per params principal")
    eq(world.control.get("rules", "rules"),
       {"id": "rules", "gen": GEN, "rules": RULES, "params": pdig, "canon": "c1", "rng": "r1",
        "effectiveTick": "0"}, name + ": rules row")
    rec = world.commits[0]
    eq((rec["kind"], rec["tickBefore"], rec["tickAfter"], rec["cutoff"], rec["executed"],
        rec["deltas"], rec["rules"]), ("genesis", "0", "0", "0", [], [], RULES),
       name + ": genesis commit fields")
    # the genesis commit typed by hand (roots from the golden; checked by the naive tree)
    gbytes = (b'{"commitNo":"0","control":[],"controlRoot":"' + g["controlRoot"].encode()
              + b'","cutoff":"0","deltas":[],"executed":[],"input":{"gen":"' + GEN.encode()
              + b'","params":' + G1_PARAMS_CANON + b',"rules":"' + RULES.encode()
              + b'","seed":"' + ZERO.encode() + b'"},"kind":"genesis","rules":"' + RULES.encode()
              + b'","stateRoot":"' + g["stateRoot"].encode() + b'","tickAfter":"0","tickBefore":"0"}')
    eq(m.c1(rec), gbytes, name + ": genesis commit bytes typed by hand")
    eq(g["logHead"], sha(b'["commit-v2","' + ZERO.encode() + b'",' + gbytes + b']'),
       name + ": genesis logHead = H(commit-v2, 0*64, record) by hand")
    eq(golden["final"]["receipts"], {}, name + ": no receipts")
    eq(world.head()["commitNo"], "0", name + ": head commitNo")
    # AC-01: cell evaluation order reversed -> identical world
    coords = [(x, y) for y in range(2) for x in range(3)]
    rev = m.World(scn["seed"], scn["params"], cell_order=list(reversed(coords)))
    eq((rev.state_root(), rev.control_root(), rev.log_head),
       (g["stateRoot"], g["controlRoot"], g["logHead"]), name + ": reversed cell order")
    other = m.World("0" * 63 + "1", scn["params"])
    check(other.log_head != g["logHead"], name + ": another seed gives another genesis commit")
    eq(other.control_root(), g["controlRoot"], name + ": seed is not part of the control domain")
    return golden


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
    expect_receipts(name, golden, {"pA": {"k1": cr("completed", 1, 2), "k2": cr("failed", 2, 0)}})
    eq(golden["final"]["receipts"]["pA"]["k1"],
       {"principalId": "pA", "key": "k1", "kind": "command", "payloadDigest": K1_DIGEST,
        "principalSeq": "1", "eligibleTick": "1", "status": "completed", "reason": None,
        "resultTick": "5", "pc": "2", "stageCount": "2", "deltaCount": "2", "targetKey": None,
        "outcome": None}, name + ": full receipt of k1")
    eq(golden["final"]["receipts"]["pA"]["k2"]["reason"], INS, name + ": k2 receipt reason")
    eq([s["commitNo"] for s in golden["steps"]], [str(i) for i in range(1, 9)], name + ": commitNo")
    eq(trace[-1]["deltas"], 2, name + ": two deltas")
    eq(golden["final"]["balances"], {"A": "5", "B": "3", "G": "2"}, name + ": final balances")
    eq(golden["final"]["bodies"], {"A": ["0", "0"], "B": ["1", "0"]}, name + ": final bodies")
    eq(world.control.get("inbox", ["pA", "k1"]),
       {"principalId": "pA", "key": "k1", "kind": "command", "payloadDigest": K1_DIGEST,
        "principalSeq": "1", "acceptSeq": "1", "eligibleTick": "1",
        "body": m.strict_parse(K1_TEXT)}, name + ": inbox row")
    eq(world.control.get("principal", "pA"), {"principalId": "pA", "seq": "2"}, name + ": principal pA")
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
    # accept commit (k1), typed by hand
    a = world.commits[1]
    eq((a["kind"], a["tickBefore"], a["tickAfter"], a["cutoff"], a["executed"], a["deltas"]),
       ("accept", "0", "0", "1", [], []), name + ": accept commit fields")
    eq(a["input"], {"principalId": "pA", "payloadDigest": K1_DIGEST}, name + ": accept input")
    eq([(c["table"], c["key"], c["beforeHash"] is None) for c in a["control"]],
       [("counters", "counters", False), ("inbox", ["pA", "k1"], True), ("job", "j/1/0", True),
        ("order", "o/1", True), ("principal", "pA", False)], name + ": accept commit items, sorted")
    counters0 = sha(b'["row","counters","counters",{"acceptSeq":"0","deltaSeq":"0",'
                    b'"enqueueSeq":"0","id":"counters"}]')
    principal0 = sha(b'["row","principal","pA",{"principalId":"pA","seq":"0"}]')
    abytes = (
        b'{"commitNo":"1","control":['
        b'{"after":{"acceptSeq":"1","deltaSeq":"0","enqueueSeq":"1","id":"counters"},'
        b'"beforeHash":"' + counters0.encode() + b'","key":"counters","table":"counters"},'
        b'{"after":{"acceptSeq":"1","body":' + K1_CANON + b',"eligibleTick":"1","key":"k1",'
        b'"kind":"command","payloadDigest":"' + K1_DIGEST.encode() + b'","principalId":"pA",'
        b'"principalSeq":"1"},"beforeHash":null,"key":["pA","k1"],"table":"inbox"},'
        b'{"after":{"dueTick":"1","enqueueSeq":"1","issuer":["pA","k1"],"jobId":"j/1/0",'
        b'"kind":"stage","orderId":"o/1","outcome":null,"stage":"0","status":"pending"},'
        b'"beforeHash":null,"key":"j/1/0","table":"job"},'
        b'{"after":{"actorId":"A","budgetUsed":"0","deltaSeqs":[],"expiresTick":"9",'
        b'"issuer":["pA","k1"],"orderId":"o/1","pc":"0","reason":null,"resultTick":null,'
        b'"stageCount":"2","status":"pending"},"beforeHash":null,"key":"o/1","table":"order"},'
        b'{"after":{"principalId":"pA","seq":"1"},"beforeHash":"' + principal0.encode()
        + b'","key":"pA","table":"principal"}],'
        b'"controlRoot":"' + a["controlRoot"].encode() + b'","cutoff":"1","deltas":[],'
        b'"executed":[],"input":{"payloadDigest":"' + K1_DIGEST.encode() + b'","principalId":"pA"},'
        b'"kind":"accept","rules":"' + RULES.encode() + b'","stateRoot":"'
        + a["stateRoot"].encode() + b'","tickAfter":"0","tickBefore":"0"}')
    eq(m.c1(a), abytes, name + ": accept commit bytes typed by hand (no payload in input)")
    eq(golden["steps"][0]["logHead"],
       sha(b'["commit-v2","' + golden["genesis"]["logHead"].encode() + b'",' + abytes + b']'),
       name + ": accept commitHash by hand")
    eq(a["stateRoot"], golden["genesis"]["stateRoot"], name + ": accept leaves state alone")
    t1 = world.commits[3]
    eq((t1["kind"], t1["tickBefore"], t1["tickAfter"], t1["cutoff"], t1["input"]),
       ("tick", "0", "1", "2", None), name + ": tick commit fields")
    eq([(c["table"], c["key"], c["beforeHash"] is None) for c in t1["control"]],
       [("clock", "clock", False), ("counters", "counters", False), ("job", "j/1/0", False),
        ("job", "j/1/1", True), ("job", "j/2/0", False), ("order", "o/1", False),
        ("order", "o/2", False)], name + ": tick commit items (only j/1/1 is new)")
    eq(t1["control"][0], {"table": "clock", "key": "clock",
                          "beforeHash": sha(b'["row","clock","clock",{"id":"clock","tick":"0"}]'),
                          "after": {"id": "clock", "tick": "1"}}, name + ": clock item by hand")
    eq([(c["table"], c["key"]) for c in world.commits[4]["control"]], [("clock", "clock")],
       name + ": empty tick changes only the clock")
    # delta 1, typed by hand
    bA = sha(b'["row","balance",["A","grain"],{"actorId":"A","qty":"10","resource":"grain"}]')
    bB = sha(b'["row","balance",["B","grain"],{"actorId":"B","qty":"0","resource":"grain"}]')
    dbytes = (
        b'{"cause":{"jobId":"j/1/0","orderId":"o/1","stage":"0"},"changes":['
        b'{"after":{"actorId":"A","qty":"7","resource":"grain"},"beforeHash":"' + bA.encode()
        + b'","key":["A","grain"],"table":"balance"},'
        b'{"after":{"actorId":"B","qty":"3","resource":"grain"},"beforeHash":"' + bB.encode()
        + b'","key":["B","grain"],"table":"balance"}],'
        b'"class":"V","deltaSeq":"1","execIndex":"0",'
        b'"ops":[{"kind":"TRANSFER","qty":"3","resource":"grain","to":"B"}],'
        b'"rng":[],"rules":"' + RULES.encode() + b'","tick":"1"}')
    eq(m.c1(world.deltas[0]), dbytes, name + ": delta 1 bytes typed by hand")
    eq(t1["deltas"], [sha(b'["delta-v2",' + dbytes + b']')], name + ": deltaDigest by hand")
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
    expect_receipts(name, golden, {"pA": {"k2": cr("completed", 1, 1), "k1": cr("failed", 2, 0)}})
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
    expect_receipts(name, golden, {"pA": {"ka": cr("failed", 1, 0), "kb": cr("failed", 2, 0),
                                          "kmax": cr("failed", 3, 0),
                                          "kc": cr("completed", 4, 1)}})
    g = golden["genesis"]["stateRoot"]
    check(all(s["stateRoot"] == g for s in golden["steps"][:11]),
          name + ": state untouched until kc executes")
    eq(trace[10]["deltas"], 0, name + ": overdraws produce no delta")
    eq(world.control.get("job", "j/2/1"), None, name + ": (b) creates no child job")
    eq(world.control.get("order", "o/2")["budgetUsed"], "7", name + ": (b) charged cost(0) once")
    eq(world.control.get("order", "o/1")["budgetUsed"], "6", name + ": (a) charged cost(0)")
    eq(len(world.deltas), 1, name + ": one delta in total")

    def bh(actor, qty):
        return h2("row", "balance", [actor, "grain"],
                  {"actorId": actor, "resource": "grain", "qty": qty})

    eq([(c["key"], c["beforeHash"], c["after"]["qty"]) for c in world.deltas[0]["changes"]],
       [(["A", "grain"], bh("A", "10"), "0"), (["B", "grain"], bh("B", "0"), "6"),
        (["G", "grain"], bh("G", "0"), "4")],
       name + ": kc delta has one item per row (first before, final after)")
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
        (ACC, 7, (5, 12, 3), None),                                   # ca4 -> c/9 (targetKey a4)
        (TICKED, 8, (4, 12, 4), [ok("j/7/0", 8)]),
        (TICKED, 9, (4, 10, 6), [ok("j/8/0", 9), cjob("c/9", "cancelled")]),
        (TICKED, 10, (4, 10, 6), []),
        (ACC, 10, (4, 10, 6), None),                                  # b5 -> o/10 (cost 12)
        (ACC, 10, (4, 10, 6), None),                                  # cb5 -> c/11
        (TICKED, 11, (9, 5, 6), [ok("j/10/0", 10)]),                  # c/11 cut off
        (ACC, 11, (9, 5, 6), None),                                   # b6 -> o/12
        (BUSY, 11, (9, 5, 6), None),                                  # cb6: c/11 is deferred
        (TICKED, 12, (9, 4, 7), [cjob("c/11", "already_terminal"), ok("j/12/0", 11)]),
        (ACC, 12, (9, 4, 7), None),                                   # cb6 -> c/13
        (TICKED, 13, (9, 4, 7), [cjob("c/13", "cancelled")]),
        (TICKED, 14, (9, 4, 7), []),
    ])
    expect_orders(name, golden, {
        "o/1": ("completed", "2", None), "o/2": ("completed", "2", None),
        "o/3": ("expired", "0", EXP), "o/4": ("completed", "1", None),
        "o/5": ("completed", "1", None), "o/6": ("expired", "1", EXP),
        "o/7": ("cancelled", "1", "CANCELLED"), "o/8": ("completed", "1", None),
        "o/10": ("completed", "1", None), "o/12": ("cancelled", "1", "CANCELLED")})
    expect_receipts(name, golden, {
        "pA": {"a1": cr("completed", 1, 2), "a2": cr("expired", 2, 0), "a3": cr("completed", 3, 1),
               "a4": cr("cancelled", 4, 1), "ca4": kr(5, "cancelled")},
        "pB": {"b1": cr("completed", 1, 2), "b2": cr("completed", 2, 1), "b3": cr("expired", 3, 1),
               "b4": cr("completed", 4, 1), "b5": cr("completed", 5, 1),
               "cb5": kr(6, "already_terminal"), "b6": cr("cancelled", 7, 1),
               "cb6": kr(8, "cancelled")}})
    eq(len(world.deltas), 11, name + ": eleven deltas")
    used = {k: world.control.get("order", k)["budgetUsed"] for k in
            ("o/1", "o/2", "o/3", "o/4", "o/5", "o/6", "o/7", "o/8", "o/10", "o/12")}
    eq(used, {"o/1": "9", "o/2": "9", "o/3": "4", "o/4": "4", "o/5": "12", "o/6": "9",
              "o/7": "7", "o/8": "6", "o/10": "12", "o/12": "7"},
       name + ": budgetUsed (deferral and cancel charge nothing)")
    # phase 4: the cancel refused while another cancel of pB is deferred (S6.4 step 4(b))
    eq(trace[24]["result"], {"code": BUSY, "retryAfterTick": "12"}, name + ": cb6 BUSY at tick 11")
    eq(trace[24]["step"], trace[26]["step"], name + ": cb6 is accepted unchanged at tick 12")
    eq(m.stage_cost(scn["steps"][14]["payload"]["plan"], 0), 12, name + ": b5 cost(0) = tickBudget")
    _, w11 = run_scenario(dict(scn, steps=scn["steps"][:17]))
    eq((w11.receipt("pB", "cb5")["status"], w11.receipt("pB", "cb5")["outcome"],
        w11.live_orders("pB"), w11.pending_cancels("pB"), w11.deferred_cancels("pB", 11)),
       ("deferred", None, 0, 1, 1), name + ": after tick 11 cb5 is deferred and b5 completed")
    eq(w11.control.get("order", "o/10")["status"], "completed", name + ": cb5's target ended first")
    _, w11b = run_scenario(dict(scn, steps=scn["steps"][:18]))
    eq(w11b.accept("pB", {"schema": "cancel-v2", "key": "cz", "targetKey": "zz"})["code"], NA,
       name + ": step 3 still precedes step 4(b)")
    eq(w11b.accept("pB", {"schema": "command-v1", "key": "b7", "actor": "B", "expiresTick": "20",
                          "plan": [{"after": "0", "ops": [{"kind": "TRANSFER", "to": "G",
                                                           "resource": "grain", "qty": "1"}]}]})["code"],
       ACC, name + ": a deferred cancel does not hold back commands")
    eq((world.control.get("job", "j/7/1")["status"], world.control.get("job", "j/7/1")["outcome"],
        world.control.get("job", "j/7/1")["dueTick"]), ("cancelled", None, "9"),
       name + ": stage job cancelled by the overtaking cancel job")
    eq(world.control.get("job", "c/9")["orderId"], "o/7", name + ": targetKey a4 resolved to o/7")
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
    eq(w1.receipt("pA", "a2")["status"], "deferred", name + ": a2's receipt shows deferred")
    eq(w1.receipt("pA", "a1")["status"], "waiting", name + ": receipt shows waiting")
    eq(w1.final_view()["receipts"]["pB"]["b1"]["status"], "deferred",
       name + ": final.receipts shows deferred at the head tick")
    eq([(c["table"], c["key"]) for c in w1.commits[-1]["control"]],
       [("clock", "clock"), ("counters", "counters"), ("job", "j/1/0"), ("job", "j/1/1"),
        ("order", "o/1")], name + ": tick 1 control diff excludes deferred jobs")
    # a pending cancel job that was deferred
    scn3 = dict(scn, steps=scn["steps"][:13] + [{"op": "tick", "count": "1"}])
    _, w3 = run_scenario(scn3)
    eq((w3.receipt("pA", "ca4")["status"], w3.receipt("pA", "ca4")["outcome"]), ("deferred", None),
       name + ": deferred cancel receipt (tick 8)")


def check_s6():
    name = "s6-cancel"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    expect_steps(name, trace, [
        (ACC, 0, (10, 0, 0), None),                                   # pA k1 -> o/1
        (TICKED, 1, (7, 3, 0), [ok("j/1/0", 1)]),
        (NA, 1, (7, 3, 0), None),                                     # pB names pA's k1
        (NA, 1, (7, 3, 0), None),                                     # pB names nobody's zz
        (NA, 1, (7, 3, 0), None),                                     # pA names no own key
        (INV, 1, (7, 3, 0), None),                                    # cancel-v1 is unknown
        (ACC, 1, (7, 3, 0), None),                                    # c1 -> c/2
        (DUP, 1, (7, 3, 0), None),
        (REUSED, 1, (7, 3, 0), None),
        (NA, 1, (7, 3, 0), None),                                     # target is a cancel
        (NA, 1, (7, 3, 0), None),                                     # k1's cancel is pending
        (TICKED, 2, (7, 3, 0), [cjob("c/2", "cancelled")]),
        (DUP, 2, (7, 3, 0), None),
        (ACC, 2, (7, 3, 0), None),                                    # k2 -> o/3
        (TICKED, 3, (6, 4, 0), [ok("j/3/0", 2)]),
        (NA, 3, (6, 4, 0), None),                                     # k2 is completed
        (NA, 3, (6, 4, 0), None),                                     # k1 is cancelled
        (TICKED, 4, (6, 4, 0), []),
        (TICKED, 5, (6, 4, 0), []),
        (TICKED, 6, (6, 4, 0), []),
        (ACC, 6, (6, 4, 0), None),                                    # k3 -> o/4
        (ACC, 6, (6, 4, 0), None),                                    # c4 -> c/5 (o/4 pending)
        (TICKED, 7, (5, 4, 1), [ok("j/4/0", 3), cjob("c/5", "already_terminal")]),
        (ACC, 7, (5, 4, 1), None),                                    # pB k1 -> o/6
        (TICKED, 8, (5, 3, 2), [ok("j/6/0", 4)]),
        (ACC, 8, (5, 3, 2), None),                                    # pB x1 -> c/7
        (TICKED, 9, (5, 3, 2), [cjob("c/7", "cancelled")]),
        (TICKED, 10, (5, 3, 2), []),
    ])
    expect_orders(name, golden, {"o/1": ("cancelled", "1", "CANCELLED"),
                                 "o/3": ("completed", "1", None), "o/4": ("completed", "1", None),
                                 "o/6": ("cancelled", "1", "CANCELLED")})
    expect_receipts(name, golden, {
        "pA": {"k1": cr("cancelled", 1, 1), "c1": kr(2, "cancelled"), "k2": cr("completed", 3, 1),
               "k3": cr("completed", 4, 1), "c4": kr(5, "already_terminal")},
        "pB": {"k1": cr("cancelled", 1, 1), "x1": kr(2, "cancelled")}})
    # not found, another principal's, not cancellable: one and the same answer
    refused = [2, 3, 4, 9, 10, 15, 16]
    eq([trace[i]["result"] for i in refused], [{"code": NA}] * len(refused),
       name + ": other's key / nobody's key / own missing key / a cancel's key / pending cancel"
       " / completed / cancelled all answer exactly NOT_AVAILABLE")
    for i in refused:
        eq(trace[i]["head"], trace[i - 1]["head"], name + "[%d]: the refusal leaves no trace" % i)
    eq([trace[i]["step"]["payload"]["targetKey"] for i in refused],
       ["k1", "zz", "zz", "c1", "k1", "k2", "k1"], name + ": the refused targets")
    eq(trace[2]["step"], trace[25]["step"], name + ": pB's x1 is sent twice, unchanged")
    eq(trace[25]["step"]["as"], "pB", name + ": ... by pB")
    rc1 = golden["final"]["receipts"]["pA"]["c1"]
    eq(rc1, {"principalId": "pA", "key": "c1", "kind": "cancel",
             "payloadDigest": h2("request-v1", {"schema": "cancel-v2", "key": "c1", "targetKey": "k1"}),
             "principalSeq": "2", "eligibleTick": "2", "status": "completed", "reason": None,
             "resultTick": None, "pc": None, "stageCount": None, "deltaCount": None,
             "targetKey": "k1", "outcome": "cancelled"}, name + ": full cancel receipt")
    eq(trace[6]["result"]["receipt"], dict(rc1, status="accepted", outcome=None),
       name + ": receipt returned on acceptance")
    eq(trace[7]["result"]["receipt"], trace[6]["result"]["receipt"],
       name + ": DUPLICATE returns the current receipt")
    eq(trace[12]["result"]["receipt"], rc1,
       name + ": DUPLICATE after execution (step 2 precedes the target check)")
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
       name + ": cancel job row: orderId resolved at acceptance")
    eq(world.control.get("inbox", ["pA", "c1"]),
       {"principalId": "pA", "key": "c1", "kind": "cancel",
        "payloadDigest": h2("request-v1", {"schema": "cancel-v2", "key": "c1", "targetKey": "k1"}),
        "principalSeq": "2", "acceptSeq": "2", "eligibleTick": "2",
        "body": {"schema": "cancel-v2", "key": "c1", "targetKey": "k1"}}, name + ": cancel inbox row")
    eq(world.control.get("job", "c/7")["orderId"], "o/6", name + ": pB's k1 names pB's own order")
    eq(world.control.get("job", "j/6/1")["status"], "cancelled", name + ": pB's stage 1 cancelled")
    eq((world.control.get("principal", "pA")["seq"], world.control.get("principal", "pB")["seq"]),
       ("5", "2"), name + ": principal seq rows")
    eq(len(world.deltas), 4, name + ": four deltas")
    eq(len(world.control.t["inbox"]), 7, name + ": seven accepted inputs")
    eq(world.control.get("job", "c/5")["outcome"], "already_terminal",
       name + ": the target ended between acceptance and execution")


def check_s7():
    name = "s7-move"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["params"]["lifespanEnd"], "5", name + ": lifespanEnd variant")
    eq(scn["seed"], "0" * 63 + "6", name + ": seed variant")
    for key in ("0,1", "1,1", "2,1"):
        d = sha(('["draw-v1","' + scn["seed"] + '","' + GEN + '","terrain","' + key
                 + '","0","0"]').encode())
        eq(world.state.get("cell", key)["passable"], int(d[15], 16) % 2 == 0,
           name + ": cell %s from an independent draw" % key)
    eq([world.state.get("cell", k)["passable"] for k in ("0,1", "1,1", "2,1")],
       [True, False, True], name + ": the terrain this scenario was designed for")
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (ACC, 0, z, None), (ACC, 0, z, None), (ACC, 0, z, None), (ACC, 0, z, None),
        (ACC, 0, z, None),                                            # g1 -> o/5
        (TICKED, 1, z, [failed("j/1/0", NA), failed("j/2/0", NA), ok("j/3/0", 1),
                        failed("j/4/0", NA), failed("j/5/0", NA)]),
        (ACC, 1, z, None),                                            # m5 -> o/6
        (ACC, 1, z, None),                                            # m6 -> o/7
        (ACC, 1, z, None),                                            # n1 -> o/8
        (TICKED, 2, z, [failed("j/6/0", NA), ok("j/7/0", 2), ok("j/8/0", 3)]),
        (ACC, 2, z, None),                                            # n2 -> o/9
        (TICKED, 3, z, [failed("j/9/0", NA)]),
        (TICKED, 4, z, [ok("j/7/1", 4)]),
        (TICKED, 5, z, [failed("j/7/2", NA)]),
        (TICKED, 6, z, []),
    ])
    eq([t["pos"] for t in trace],
       [((0, 0), (1, 0))] * 5 + [((1, 0), (1, 0))] * 4 + [((2, 0), (0, 1))] * 6,
       name + ": body positions step by step")
    expect_orders(name, golden, {
        "o/1": ("failed", "0", NA), "o/2": ("failed", "0", NA), "o/3": ("completed", "1", None),
        "o/4": ("failed", "0", NA), "o/5": ("failed", "0", NA), "o/6": ("failed", "0", NA),
        "o/7": ("failed", "2", NA), "o/8": ("completed", "1", None), "o/9": ("failed", "0", NA)})
    expect_receipts(name, golden, {
        "pA": {"m1": cr("failed", 1, 0), "m2": cr("failed", 2, 0), "m3": cr("completed", 3, 1),
               "m4": cr("failed", 4, 0), "m5": cr("failed", 5, 0), "m6": cr("failed", 6, 2)},
        "pB": {"n1": cr("completed", 1, 1), "n2": cr("failed", 2, 0)},
        "pG": {"g1": cr("failed", 1, 0)}})
    eq(golden["final"]["bodies"], {"A": ["2", "0"], "B": ["0", "1"]}, name + ": final bodies")
    eq(len(world.deltas), 4, name + ": four deltas")
    eq(world.deltas[2]["changes"],
       [{"table": "body", "key": "B",
         "beforeHash": h2("row", "body", "B", {"actorId": "B", "x": "1", "y": "0", "born": "0",
                                               "end": "5"}),
         "after": {"actorId": "B", "x": "0", "y": "1", "born": "0", "end": "5"}}],
       name + ": two moves in one stage give one change item")
    eq(world.deltas[3]["changes"], [], name + ": round trip gives a delta with no changes")
    eq(golden["steps"][12]["stateRoot"], golden["steps"][11]["stateRoot"],
       name + ": round trip leaves stateRoot unchanged")
    eq(world.control.get("order", "o/7")["resultTick"], "5", name + ": failure at T == body.end")
    eq(world.control.get("order", "o/7")["deltaSeqs"], ["2", "4"], name + ": earlier moves are kept")
    eq(world.control.get("order", "o/7")["budgetUsed"], "16", name + ": m6 budget 10 + 4 + 2")
    rm6 = golden["final"]["receipts"]["pA"]["m6"]
    eq((rm6["reason"], rm6["resultTick"], rm6["pc"], rm6["stageCount"]), (NA, "5", "2", "3"),
       name + ": m6 receipt")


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
    expect_receipts(name, golden, {"pA": {"k1": cr("completed", 1, 2)}})
    eq(trace[1]["result"]["receipt"], trace[0]["result"]["receipt"], name + ": DUPLICATE receipt")
    eq(trace[0]["result"]["receipt"]["status"], "accepted", name + ": fresh receipt is accepted")
    eq(trace[18]["result"]["receipt"], golden["final"]["receipts"]["pA"]["k1"],
       name + ": late DUPLICATE returns the final receipt")
    eq(golden["steps"][-1]["commitNo"], "7", name + ": genesis + 1 accept + 6 ticks")
    eq(len(world.control.t["inbox"]), 1, name + ": one inbox row")
    eq(world.counters()["acceptSeq"], "1", name + ": one acceptSeq issued")
    eq(world.control.get("principal", "pB"), {"principalId": "pB", "seq": "0"},
       name + ": rejected input issues no principalSeq")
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
    """S6.4 step 4 per principal (live units 3, admissions 2 in this variant) and the
    check order 1 structure < 2 idempotency < 3 authority/target < 4 BUSY < 5 reachability."""
    name = "x1-admission"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    lim = scn["params"]["limits"]
    eq((lim["maxLiveOrdersPerPrincipal"], lim["maxAdmissionsPerPrincipalPerTick"]), ("3", "2"),
       name + ": limits variant")
    rb = scn["steps"][3]["payload"]
    check(len(m.c1(rb)) <= 8192 and m.stage_cost(rb["plan"], 0) == 82
          and m.root_cost(rb["plan"]) == 151, name + ": rb violates rootBudget only")
    z = (10, 10, 0)
    expect_steps(name, trace, [
        (INV, 0, z, None), (INV, 0, z, None), (INV, 0, z, None), (INV, 0, z, None),
        (ACC, 0, z, None),                                            # w1 -> o/1
        (ACC, 0, z, None),                                            # w2 -> o/2
        (BUSY, 0, z, None),                                           # pA: 2 admissions
        (BUSY, 0, z, None),                                           # a cancel, same limit
        (NA, 0, z, None),                                             # no target before BUSY
        (NA, 0, z, None),                                             # no authority before BUSY
        (DUP, 0, z, None),
        (REUSED, 0, z, None),
        (INV, 0, z, None),
        (ACC, 0, z, None),                                            # v1 -> o/3
        (ACC, 0, z, None),                                            # v2 -> o/4
        (ACC, 0, z, None),                                            # u1 -> o/5
        (TICKED, 1, (9, 10, 1), [ok("j/1/0", 1), ok("j/2/0", 2), ok("j/3/0", 3),
                                 ok("j/4/0", 4), ok("j/5/0", 5)]),
        (ACC, 1, (9, 10, 1), None),                                   # w3 -> o/6
        (BUSY, 1, (9, 10, 1), None),                                  # pA: 3 live orders
        (BUSY, 1, (9, 10, 1), None),                                  # before reachability
        (ACC, 1, (9, 10, 1), None),                                   # c1 -> c/7 at the limit
        (ACC, 1, (9, 10, 1), None),                                   # v3 -> o/8
        (ACC, 1, (9, 10, 1), None),                                   # u2 -> o/9
        (TICKED, 2, (8, 11, 1), [ok("j/6/0", 6), cjob("c/7", "cancelled"), ok("j/8/0", 7),
                                 ok("j/9/0", 8)]),
        (ACC, 2, (8, 11, 1), None),                                   # w4 -> o/10
        (BUSY, 2, (8, 11, 1), None),                                  # w5: 3 live orders
        (TICKED, 3, (7, 12, 1), [ok("j/10/0", 9)]),
        (TICKED, 4, (6, 11, 3), [ok("j/2/1", 10), ok("j/3/1", 11), ok("j/4/1", 12)]),
        (NA, 4, (6, 11, 3), None),                                    # w2 is completed
        (ACC, 4, (6, 11, 3), None),                                   # c3 -> c/11
        (NA, 4, (6, 11, 3), None),                                    # w3's cancel is pending
        (ACC, 4, (6, 11, 3), None),                                   # c5 -> c/12
        (BUSY, 4, (6, 11, 3), None),                                  # w5: 2 admissions
        (TICKED, 5, (6, 10, 4), [ok("j/8/1", 13), cjob("c/11", "cancelled"),
                                 cjob("c/12", "cancelled")]),
        (ACC, 5, (6, 10, 4), None),                                   # w5 -> o/13
        (TICKED, 6, (5, 11, 4), [ok("j/13/0", 14)]),
        (TICKED, 7, (5, 11, 4), []),
    ])
    expect_orders(name, golden, {
        "o/1": ("cancelled", "1", "CANCELLED"), "o/2": ("completed", "2", None),
        "o/3": ("completed", "2", None), "o/4": ("completed", "2", None),
        "o/5": ("completed", "1", None), "o/6": ("cancelled", "1", "CANCELLED"),
        "o/8": ("completed", "2", None), "o/9": ("completed", "1", None),
        "o/10": ("cancelled", "1", "CANCELLED"), "o/13": ("waiting", "1", None)})
    expect_receipts(name, golden, {
        "pA": {"w1": cr("cancelled", 1, 1), "w2": cr("completed", 2, 2),
               "w3": cr("cancelled", 3, 1), "c1": kr(4, "cancelled"),
               "w4": cr("cancelled", 5, 1), "c3": kr(6, "cancelled"),
               "c5": kr(7, "cancelled"), "w5": cr("waiting", 8, 1)},
        "pB": {"v1": cr("completed", 1, 2), "v2": cr("completed", 2, 2), "v3": cr("completed", 3, 2)},
        "pG": {"u1": cr("completed", 1, 1), "u2": cr("completed", 2, 1)}})
    eq([trace[i]["result"].get("retryAfterTick") for i in (6, 7, 18, 19, 25, 32)],
       ["1", "1", "2", "2", "3", "5"], name + ": retryAfterTick is E")
    # the limits are per principal: at tick 1 pA and pB each hold 3 live orders
    scn1 = dict(scn, steps=scn["steps"][:23])
    _, w1 = run_scenario(scn1)
    eq((w1.live_orders("pA"), w1.live_orders("pB"), w1.live_orders("pG")), (3, 3, 1),
       name + ": live orders after tick 1's acceptances (pG's u2 is pending)")
    eq((w1.pending_cancels("pA"), w1.admissions("pA", 2), w1.admissions("pB", 2),
        w1.admissions("pG", 2)), (1, 2, 1, 1),
       name + ": pA's admitted cancel is not a live order but is an admission")
    # at tick 4: two waiting orders, each with its pending cancel; two admissions
    scn4 = dict(scn, steps=scn["steps"][:31])
    _, w4 = run_scenario(scn4)
    eq((w4.live_orders("pA"), w4.pending_cancels("pA"), w4.admissions("pA", 5)), (2, 2, 2),
       name + ": state at tick 4 after c5")
    # the steps are what the comments claim
    st = scn["steps"]
    eq([st[i]["payload"]["key"] for i in (6, 17)], ["w3", "w3"], name + ": w3 sent at tick 0 and 1")
    eq(st[6]["payload"], st[17]["payload"], name + ": the BUSY w3 is accepted unchanged later")
    eq(st[7]["payload"], st[20]["payload"], name + ": the BUSY cancel c1 is accepted unchanged later")
    eq(st[19]["payload"]["expiresTick"], "5", name + ": w9 is unreachable (2 + 3 < 5 is false)")
    probe = m.World(scn["seed"], dict(scn["params"], limits=dict(lim, maxLiveOrdersPerPrincipal="16")))
    for s in st[:16] + [{"op": "tick", "count": "1"}]:
        if s["op"] == "tick":
            probe.tick()
        else:
            probe.accept(s["as"], s["payload"])
    probe.accept("pA", st[17]["payload"])
    eq(probe.accept("pA", st[19]["payload"])["code"], INV,
       name + ": without the live limit w9 is rejected by reachability")
    eq((st[8]["payload"]["targetKey"], st[9]["payload"]["actor"]), ("zz", "B"),
       name + ": the NA probes")
    eq([st[i]["payload"]["targetKey"] for i in (27, 28, 29, 30)], ["w2", "w3", "w3", "w4"],
       name + ": the tick-4 cancels")


def check_x5():
    """AC-14 / S6.4 / S8.3: pA floods (4 admissions per tick, a fifth is BUSY) while pB
    is admitted every tick; pB's receipts equal those of a run without pA."""
    name = "x5-fairness"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(m.c1(scn["params"]), G1_PARAMS_CANON, name + ": G1 as it is")
    expected = []
    for r in range(1, 5):
        base, before = 5 * (r - 1), (10 - 2 * (r - 1), 0, 2 * (r - 1))
        expected += [(ACC, r - 1, before, None)] * 4 + [(BUSY, r - 1, before, None),
                                                        (ACC, r - 1, before, None)]
        expected.append((TICKED, r, (10 - 2 * r, 0, 2 * r), [
            ok("j/%d/0" % (base + 1), 3 * r - 2), ok("j/%d/0" % (base + 2), 3 * r - 1),
            cjob("c/%d" % (base + 3), "cancelled"), cjob("c/%d" % (base + 4), "cancelled"),
            ok("j/%d/0" % (base + 5), 3 * r)]))
    expected.append((TICKED, 5, (2, 0, 8), []))
    expect_steps(name, trace, expected)
    eq([tr["pos"][1] for tr in trace if tr["kind"] == "tick"],
       [(0, 0), (1, 0), (0, 0), (1, 0), (1, 0)], name + ": B alternates")
    orders, receipts_a = {}, {}
    for r in range(1, 5):
        base = 5 * (r - 1)
        orders["o/%d" % (base + 1)] = orders["o/%d" % (base + 2)] = ("cancelled", "1", "CANCELLED")
        orders["o/%d" % (base + 5)] = ("completed", "1", None)
        receipts_a["f%da" % r] = cr("cancelled", 4 * r - 3, 1)
        receipts_a["f%db" % r] = cr("cancelled", 4 * r - 2, 1)
        receipts_a["x%da" % r] = kr(4 * r - 1, "cancelled")
        receipts_a["x%db" % r] = kr(4 * r, "cancelled")
    expect_orders(name, golden, orders)
    expect_receipts(name, golden, {"pA": receipts_a,
                                   "pB": {"b%d" % r: cr("completed", r, 1) for r in range(1, 5)}})
    # pA really sends the per-tick maximum, and nothing is ever deferred
    eq([tr["code"] for tr in trace if tr["step"].get("as") == "pB"], [ACC] * 4,
       name + ": pB admitted every tick")
    eq(sum(1 for tr in trace if tr["step"].get("as") == "pA" and tr["code"] == BUSY), 4,
       name + ": pA's fifth input is BUSY every tick")
    lim = scn["params"]["limits"]
    eq(lim["maxAdmissionsPerPrincipalPerTick"], "4", name + ": per-tick maximum is 4")
    plan = scn["steps"][0]["payload"]["plan"]
    eq((m.stage_cost(plan, 0), m.stage_cost(scn["steps"][5]["payload"]["plan"], 0)), (7, 4),
       name + ": stage costs 1+1+1+(2+2) = 7 (pA) and 1+1+0+(1+1) = 4 (pB)")
    check(2 * 7 + 2 * 1 + 4 <= int(lim["tickBudget"]), name + ": 20 units per tick fit the budget")
    check(all(not (j["status"] == "pending" and int(j["dueTick"]) <= 5)
              for _, j in world.control.rows("job")), name + ": no due job left pending")
    for i, tr in enumerate(trace):
        if tr["kind"] == "tick":
            eq(len(tr["executed"]), 5 if i < 28 else 0, "%s[%d]: every due job ran" % (name, i))

    # the variant without the flooding principal
    solo = dict(scn, steps=[s for s in scn["steps"] if s.get("as") != "pA"])
    eq(len(solo["steps"]), 9, name + ": variant has pB's four commands and five ticks")
    g_solo, w_solo, t_solo = run_parsed(solo)
    mine = [tr["result"] for tr in trace if tr["step"].get("as") == "pB"]
    mine_solo = [tr["result"] for tr in t_solo if tr["step"].get("as") == "pB"]
    eq(mine, mine_solo, name + ": pB's responses (code and receipt) are identical without pA")
    eq([res["receipt"]["principalSeq"] for res in mine], ["1", "2", "3", "4"],
       name + ": pB's principalSeq values")
    eq([res["receipt"]["principalSeq"] for res in mine_solo], ["1", "2", "3", "4"],
       name + ": ... the same in the variant")
    eq(golden["final"]["receipts"]["pB"], g_solo["final"]["receipts"]["pB"],
       name + ": pB's final receipts are identical without pA")
    eq(set(g_solo["final"]["receipts"]), {"pB"}, name + ": the variant has only pB's receipts")
    eq((world.control.get("inbox", ["pB", "b1"])["acceptSeq"],
        w_solo.control.get("inbox", ["pB", "b1"])["acceptSeq"]), ("5", "1"),
       name + ": the world-wide acceptSeq differs (it would have leaked in a v1 receipt)")
    eq((world.control.get("order", "o/5")["issuer"], w_solo.control.get("order", "o/1")["issuer"]),
       (["pB", "b1"], ["pB", "b1"]), name + ": ... and so does the orderId")
    eq(golden["final"]["bodies"], g_solo["final"]["bodies"], name + ": same bodies")


def check_x6():
    """S6.4 steps 3-4: cancels are not limited by live orders (only by admissions), and a
    cancel is accepted only for an own pending/waiting order without a pending cancel."""
    name = "x6-cancel-at-limit"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    lim = scn["params"]["limits"]
    eq((lim["maxLiveOrdersPerPrincipal"], lim["maxAdmissionsPerPrincipalPerTick"]), ("2", "3"),
       name + ": limits variant")
    z = (10, 0, 0)
    expect_steps(name, trace, [
        (ACC, 0, z, None),                                            # a1 -> o/1
        (ACC, 0, z, None),                                            # a2 -> o/2
        (BUSY, 0, z, None),                                           # a3: 2 live orders
        (ACC, 0, z, None),                                            # x1 -> c/3 at the limit
        (BUSY, 0, z, None),                                           # x2: 3 admissions
        (NA, 0, z, None),                                             # x9: a1's cancel pending
        (ACC, 0, z, None),                                            # pB b1 -> o/4
        (TICKED, 1, (8, 2, 0), [ok("j/1/0", 1), ok("j/2/0", 2), cjob("c/3", "cancelled"),
                                ok("j/4/0", 3)]),
        (ACC, 1, (8, 2, 0), None),                                    # a3 -> o/5
        (DUP, 1, (8, 2, 0), None),                                    # x1 again
        (NA, 1, (8, 2, 0), None),                                     # x4: a1 is cancelled
        (ACC, 1, (8, 2, 0), None),                                    # x5 -> c/6
        (NA, 1, (8, 2, 0), None),                                     # x6: a2's cancel pending
        (BUSY, 1, (8, 2, 0), None),                                   # a4: o/2 and o/5 live
        (TICKED, 2, (7, 3, 0), [ok("j/5/0", 4), cjob("c/6", "cancelled")]),
        (ACC, 2, (7, 3, 0), None),                                    # a4 -> o/7
        (TICKED, 3, (6, 4, 0), [ok("j/7/0", 5)]),
        (NA, 3, (6, 4, 0), None),                                     # x7: a4 is completed
        (ACC, 3, (6, 4, 0), None),                                    # x8 -> c/8
        (TICKED, 4, (6, 4, 0), [cjob("c/8", "cancelled")]),
        (ACC, 4, (6, 4, 0), None),                                    # a5 -> o/9
        (ACC, 4, (6, 4, 0), None),                                    # x10 -> c/10
        (TICKED, 5, (5, 5, 0), [ok("j/9/0", 6), cjob("c/10", "already_terminal")]),
    ])
    expect_orders(name, golden, {
        "o/1": ("cancelled", "1", "CANCELLED"), "o/2": ("cancelled", "1", "CANCELLED"),
        "o/4": ("completed", "1", None), "o/5": ("cancelled", "1", "CANCELLED"),
        "o/7": ("completed", "1", None), "o/9": ("completed", "1", None)})
    expect_receipts(name, golden, {
        "pA": {"a1": cr("cancelled", 1, 1), "a2": cr("cancelled", 2, 1), "x1": kr(3, "cancelled"),
               "a3": cr("cancelled", 4, 1), "x5": kr(5, "cancelled"), "a4": cr("completed", 6, 1),
               "x8": kr(7, "cancelled"), "a5": cr("completed", 8, 1),
               "x10": kr(9, "already_terminal")},
        "pB": {"b1": cr("completed", 1, 1)}})
    eq([trace[i]["result"].get("retryAfterTick") for i in (2, 4, 13)], ["1", "1", "2"],
       name + ": retryAfterTick is E")
    eq([trace[i]["result"] for i in (5, 10, 12, 17)], [{"code": NA}] * 4,
       name + ": pending cancel / cancelled / pending cancel / completed: plain NOT_AVAILABLE")
    eq(trace[3]["result"]["receipt"]["status"], "accepted", name + ": the cancel at the limit")
    eq(trace[9]["result"]["receipt"]["outcome"], "cancelled", name + ": DUPLICATE x1 after it ran")
    eq(golden["final"]["bodies"]["B"], ["0", "0"], name + ": pB's move")
    st = scn["steps"]
    eq((st[2]["payload"], st[13]["payload"]), (st[8]["payload"], st[15]["payload"]),
       name + ": a3 and a4 are re-sent unchanged")
    eq([st[i]["payload"].get("targetKey") for i in (3, 4, 5, 9, 10, 11, 12, 17, 18, 21)],
       ["a1", "a2", "a1", "a1", "a1", "a2", "a2", "a4", "a3", "a5"], name + ": cancel targets")
    # the state behind the first tick-0 answers
    _, w0 = run_scenario(dict(scn, steps=st[:4]))
    eq((w0.live_orders("pA"), w0.pending_cancels("pA"), w0.admissions("pA", 1)), (2, 1, 3),
       name + ": after x1: 2 live orders, 1 pending cancel, 3 admissions")
    # x2 names a cancellable order: with one more admission it would be accepted
    roomy = m.World(scn["seed"], dict(scn["params"], limits=dict(lim, maxAdmissionsPerPrincipalPerTick="4")))
    for s in st[:4]:
        roomy.accept(s["as"], s["payload"])
    eq(roomy.accept("pA", st[4]["payload"])["code"], ACC, name + ": x2 is BUSY only for admissions")
    eq(roomy.accept("pA", st[5]["payload"])["code"], NA, name + ": x9 is NOT_AVAILABLE regardless")
    # a cancel of a completed order is refused at acceptance; already_terminal only arises
    # when the order ends between acceptance and execution (x10)
    eq(world.control.get("job", "c/10")["orderId"], "o/9", name + ": x10 named a5's order")
    eq(world.control.get("inbox", ["pA", "x7"]), None, name + ": the refused x7 left no row")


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
        (INV, 0, z, None),                                            # targetKey "k1\n"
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
    expect_receipts(name, golden, {"pA": {"k1": cr("cancelled", 1, 1), "c1": kr(2, "cancelled"),
                                          "k" * 64: cr("completed", 3, 1)}})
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
        return b'{"schema":"cancel-v2","key":"' + key + b'","targetKey":"k1"}'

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
    eq(m.strict_parse(expected_hex[6]), {"schema": "cancel-v2", "key": "c1", "targetKey": "k1"},
       name + ": the well-formed hex input")
    eq([steps[13]["payload"]["key"], steps[14]["payload"]["targetKey"],
        steps[15]["payload"]["expiresTick"],
        steps[16]["payload"]["plan"][0]["ops"][0]["qty"]],
       ["k2\n", "k1\n", "9\n", "1\n"], name + ": trailing-newline fields")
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
    v1, v2 = RULES, ALIAS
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
        (SW, 6, (5, 3, 2), None),                                     # -> alias
        ("NO_CHANGE", 6, (5, 3, 2), None),
        (ACC, 6, (5, 3, 2), None),                                    # k3 -> o/3
        (TICKED, 7, (4, 4, 2), [ok("j/3/0", 3)]),
        (AD, 7, (4, 4, 2), None),                                     # d8: 7 + 1 > 8 is false
        (EXP, 7, (4, 4, 2), None),                                    # d9: 7 + 1 > 7
        (SW, 7, (4, 4, 2), None),                                     # -> r2 version 1
        (TICKED, 8, (4, 4, 2), []),
    ])
    expect_orders(name, golden, {"o/1": ("failed", "0", INS), "o/2": ("completed", "2", None),
                                 "o/3": ("completed", "1", None)})
    expect_receipts(name, golden, {"pA": {"big": cr("failed", 1, 0), "k1": cr("completed", 2, 2),
                                          "k3": cr("completed", 3, 1)}})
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
    eq([(x["table"], x["key"], x["beforeHash"]) for x in c["control"]], [("decision", "d1", None)],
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
    eq(r["control"], [{"table": "rules", "key": "rules", "beforeHash": h2("row", "rules", "rules", row0),
                       "after": dict(row0, rules=v2, effectiveTick="7")}],
       name + ": rules commit changes the rules row only")
    eq(r["stateRoot"], world.commits[9]["stateRoot"], name + ": switching leaves state alone")
    eq([world.commits[i]["rules"] for i in (9, 10, 11, 12, 13, 14, 15)],
       [v1, v2, v2, v2, v2, v1, v1], name + ": rules digest carried by later commits")
    eq([d["rules"] for d in world.deltas], [v1, v1, v2], name + ": delta 3 carries the new digest")
    eq(world.commits[14]["control"],
       [{"table": "rules", "key": "rules",
         "beforeHash": h2("row", "rules", "rules", dict(row0, rules=v2, effectiveTick="7")),
         "after": dict(row0, rules=v1, effectiveTick="8")}], name + ": switching back")
    eq(world.control.get("rules", "rules"), dict(row0, rules=v1, effectiveTick="8"),
       name + ": final rules row")
    eq(world.head()["rules"], v1, name + ": head rules")
    eq(world.counters(), {"id": "counters", "acceptSeq": "3", "enqueueSeq": "4", "deltaSeq": "3"},
       name + ": counters")


def check_x4(s1_genesis):
    """S11.2: every string and key of an adoption envelope is printable ASCII;
    a violation is INVALID_DECLARATION at step 1, i.e. before the world check (step 2) and
    before the duplicate lookup (step 4)."""
    name = "x4-decision-ascii"
    scn, golden, world, trace = run(name)
    generic_checks(name, scn, golden, world, trace)
    eq(scn["worldId"], "w-x4", name + ": explicit worldId")
    eq(golden["genesis"], s1_genesis, name + ": worldId does not influence genesis")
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
                         "bodies": {"A": ["0", "0"], "B": ["1", "0"]}, "orders": {},
                         "receipts": {}}, name + ": final view")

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
    probe = m.World(ZERO, scn["params"], world_id="w-x4")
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
        return m.World(ZERO, scn["params"], world_id="w-x4").adopt(e)["code"]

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
        c["rules"]), ("decision", "0", "0", "0", [], [], RULES), name + ": decision commit fields")
    eq(c["input"], {"principalId": "sys/router", "payload": good}, name + ": decision commit input")
    eq([(x["table"], x["key"], x["beforeHash"]) for x in c["control"]], [("decision", "d1", None)],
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


# ---------------------------------------------------------------------------
# rule checks on small ad-hoc worlds (paths no scenario reaches)
# ---------------------------------------------------------------------------

def adhoc_checks():
    base = m.strict_parse(G1_PARAMS_CANON)
    lim = base["limits"]

    def world(**over):
        p = json.loads(json.dumps(base))
        for k, v in over.items():
            if k == "limits":
                p["limits"].update(v)
            else:
                p[k] = v
        return m.World(ZERO, p)

    def one(w, principal, actor, ops, key="q"):
        code = w.accept(principal, {"schema": "command-v1", "key": key, "actor": actor,
                                    "expiresTick": "99", "plan": [{"after": "0", "ops": ops}]})["code"]
        if code != ACC:
            return code
        return w.tick()["executed"][-1]

    def tr(to, qty, res="grain"):
        return {"kind": "TRANSFER", "to": to, "resource": res, "qty": qty}

    def two(key, actor="A", after="3", expires="60"):
        return {"schema": "command-v1", "key": key, "actor": actor, "expiresTick": expires,
                "plan": [{"after": "0", "ops": [tr("B" if actor != "B" else "G", "1")]},
                         {"after": after, "ops": [tr("B" if actor != "B" else "G", "1")]}]}

    def cancel(key, target):
        return {"schema": "cancel-v2", "key": key, "targetKey": target}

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

    # cancel-v2 envelope (S6.2)
    def cstruct(payload):
        try:
            return m.check_structure(payload, lim)
        except m.DeclError:
            return INV

    eq(cstruct(cancel("c", "k")), "cancel", "cancel-v2 well-formed")
    eq(cstruct(cancel("c", "c")), "cancel", "cancel-v2 may name its own key (rejected later)")
    eq(cstruct({"schema": "cancel-v2", "key": "c"}), INV, "cancel-v2 without targetKey")
    eq(cstruct(dict(cancel("c", "k"), orderId="o/1")), INV, "cancel-v2 with an orderId")
    eq(cstruct(cancel("c", "k k")), INV, "targetKey must be an Id")
    eq(cstruct({"schema": "cancel-v1", "key": "c", "orderId": "o/1"}), INV, "cancel-v1 is unknown")
    w = world()
    w.accept("pA", two("k1"))
    eq(w.accept("pA", cancel("c1", "c1"))["code"], NA, "a cancel naming its own key")
    eq(w.accept("pA", cancel("c2", "k1"))["code"], ACC, "a cancel naming an own command")
    eq(w.accept("pA", cancel("c3", "c2"))["code"], NA, "a cancel naming a cancel")
    eq(w.accept("pA", cancel("c4", "k1"))["code"], NA, "a second cancel while one is pending")
    eq(w.accept("pA", cancel("c2", "k1"))["code"], DUP, "the pending cancel itself is a DUPLICATE")
    # own orders only, even with authority over the actor (S6.2, S13.2)
    w = world(principals={"pA": ["A"], "pB": ["A"]})
    w.accept("pA", two("k1"))
    eq(w.accept("pB", cancel("x", "k1"))["code"], NA, "pB holds cancel over A but cannot name pA's k1")
    w.accept("pB", two("k1"))
    eq(w.accept("pB", cancel("x", "k1"))["code"], ACC, "pB's k1 is pB's own")
    eq(w.control.get("job", "c/3")["orderId"], "o/2", "... and resolves to pB's order")
    w.tick()
    w.tick()
    eq((w.control.get("order", "o/1")["status"], w.control.get("order", "o/2")["status"]),
       ("waiting", "cancelled"), "pA's order is untouched")

    # the principal row is created on first acceptance when absent (S6.4 step 6).
    # Unreachable from Parameters: plant an authority row for a principal without one.
    w = world()
    w.control.put("authority", ["pZ", "A"], {"principalId": "pZ", "actorId": "A",
                                             "ops": ["cancel", "command"], "fromTick": "0",
                                             "untilTick": None, "revision": "0"})
    eq(w.accept("pZ", two("k1"))["receipt"]["principalSeq"], "1", "principalSeq of a new principal")
    item = [it for it in w.commits[-1]["control"] if it["table"] == "principal"]
    eq(item, [{"table": "principal", "key": "pZ", "beforeHash": None,
               "after": {"principalId": "pZ", "seq": "1"}}], "the new principal row is created")

    # per-principal limits are independent of other principals
    w = world(limits={"maxAdmissionsPerPrincipalPerTick": "1", "maxLiveOrdersPerPrincipal": "2"})
    eq([w.accept("pA", two("a1"))["code"], w.accept("pA", two("a2"))["code"],
        w.accept("pB", {"schema": "command-v1", "key": "b1", "actor": "B", "expiresTick": "9",
                        "plan": [{"after": "0", "ops": [{"kind": "MOVE", "toX": "0", "toY": "0"}]}]})["code"]],
       [ACC, BUSY, ACC], "admission limit 1: pA's second is BUSY, pB is admitted")
    w.tick()
    eq(w.accept("pA", two("a2"))["code"], ACC, "next tick: admitted again")
    w.tick()
    eq(w.accept("pA", two("a3"))["code"], BUSY, "live limit 2 reached with two waiting orders")
    eq(w.accept("pA", cancel("c1", "a1"))["code"], ACC, "a cancel is admitted at the live limit")
    eq(w.accept("pA", cancel("c2", "a2"))["code"], BUSY, "... but not over the admission limit")
    eq((w.live_orders("pA"), w.pending_cancels("pA")), (2, 1), "a pending cancel is no live order")
    eq(w.live_orders("pB"), 0, "pB's completed order is not live")
    w.tick()
    eq(w.accept("pA", two("a3"))["code"], ACC, "the cancel freed a place")

    # S6.4 step 4(b): the counterexample to the earlier bound (tickBudget 4, live limit 1).
    # The order completes in the tick and its cancel job is cut off by the budget; while
    # that cancel is deferred, a further cancel of the same principal is BUSY.
    w = world(limits={"tickBudget": "4", "maxLiveOrdersPerPrincipal": "1"})
    one_stage = {"schema": "command-v1", "key": "o1", "actor": "A", "expiresTick": "60",
                 "plan": [{"after": "0", "ops": [op]}]}
    eq(m.stage_cost(one_stage["plan"], 0), 4, "deferral probe: cost(0) == tickBudget")
    eq([w.accept("pA", one_stage)["code"], w.accept("pA", cancel("q1", "o1"))["code"]], [ACC, ACC],
       "deferral probe: command and its cancel")
    eq([(e["jobId"], e["outcome"]) for e in w.tick()["executed"]], [("j/1/0", "ok")],
       "deferral probe: the order completes, its cancel job is cut off")
    eq((w.live_orders("pA"), w.pending_cancels("pA"), w.deferred_cancels("pA", 1)), (0, 1, 1),
       "deferral probe: a deferred cancel with no live order")
    eq(w.switch_rules(ALIAS)["code"], "RULES_SWITCHED",
       "a pending cancel job does not block the switch (S11.1)")
    eq(w.accept("pA", dict(one_stage, key="o2"))["code"], ACC,
       "deferral probe: the live-order place is free again")
    eq(w.accept("pA", cancel("q2", "o2")), {"code": BUSY, "retryAfterTick": "2"},
       "deferral probe: a cancel while another is deferred is BUSY (step 4(b))")
    eq((w.live_orders("pA"), w.pending_cancels("pA")), (1, 1), "deferral probe: still one pending")
    eq([(e["jobId"], e["outcome"]) for e in w.tick()["executed"]], [("c/2", "already_terminal")],
       "deferral probe: the deferred cancel runs first, the new stage job is cut off")
    eq(w.accept("pA", cancel("q2", "o2"))["code"], ACC, "deferral probe: now the cancel is accepted")
    eq(w.accept("pA", cancel("q3", "o2"))["code"], NA, "deferral probe: one pending cancel per order")

    # reachability boundary: E + span < expiresTick
    w = world()
    plan = [{"after": "0", "ops": [op]}, {"after": "4", "ops": [op]}]
    eq(w.accept("pA", {"schema": "command-v1", "key": "r5", "actor": "A", "expiresTick": "5",
                       "plan": plan})["code"], INV, "1 + 4 < 5 is false")
    eq(w.accept("pA", {"schema": "command-v1", "key": "r6", "actor": "A", "expiresTick": "6",
                       "plan": plan})["code"], ACC, "1 + 4 < 6")
    # maxCommandBytes applies to the raw bytes (before parsing) and to the canonical bytes
    eq(len(K1_TEXT), len(K1_CANON), "K1_TEXT has the canonical length")
    small = dict(base, limits=dict(lim, maxCommandBytes=str(len(K1_TEXT))))
    w = m.World(ZERO, small)
    eq(w.accept_raw("pA", K1_TEXT + b" ")["code"], INV, "byte limit: raw input one byte over")
    eq(w.accept_raw("pA", K1_TEXT)["code"], ACC, "byte limit: raw input exactly at the cap")
    eq(w.accept_raw("pA", K1_TEXT + b" ")["code"], INV, "byte limit precedes the idempotency lookup")
    longer = m.strict_parse(K1_TEXT.replace(b'"k1"', b'"k12"'))
    eq(w.accept("pA", longer)["code"], INV, "byte limit: canonical form one byte over")

    # Parameters (S4.1): params-level rejections cannot be scenario steps
    def params_ok(p, seed=ZERO):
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
            ("limit 1", with_limit("tickBudget", "1")),
            ("live orders 1", with_limit("maxLiveOrdersPerPrincipal", "1"))):
        eq(params_ok(good), True, "params accepted: " + label)
    # v1 had maxLiveOrdersPerPrincipal too, next to two world-wide limits
    v1_limits = {k: v for k, v in lim.items() if k != "maxAdmissionsPerPrincipalPerTick"}
    v1_limits.update(maxLiveOrdersWorld="256", maxAdmissionsPerTick="16")
    draft_limits = {k: v for k, v in lim.items() if k != "maxLiveOrdersPerPrincipal"}
    draft_limits.update(maxLiveUnitsPerPrincipal="16")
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
            ("v1 schema", dict(base, schema="g1-params-v1")),
            ("v1 schema with v1 limits", dict(base, schema="g1-params-v1", limits=v1_limits)),
            ("v2 schema with v1 limits", dict(base, limits=v1_limits)),
            ("superseded draft name maxLiveUnitsPerPrincipal", dict(base, limits=draft_limits)),
            ("world-wide limit added", dict(base, limits=dict(lim, maxAdmissionsPerTick="16"))),
            ("missing field", {k: v for k, v in base.items() if k != "resource"}),
            ("unknown field", dict(base, note="x")),
            ("unknown limit", dict(base, limits=dict(lim, extra="1"))),
            ("missing limit", dict(base, limits={k: v for k, v in lim.items() if k != "rootBudget"})),
            ("limit 0", with_limit("tickBudget", "0")),
            ("limit 0 (admissions)", with_limit("maxAdmissionsPerPrincipalPerTick", "0")),
            ("limit 0 (live orders)", with_limit("maxLiveOrdersPerPrincipal", "0")),
            ("limit not an IntString", with_limit("maxStages", "8.0"))):
        eq(params_ok(bad), False, "params rejected: " + label)
        try:
            m.World(ZERO, bad)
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

    # public receipt (S8.3)
    w = world()
    plan2 = [{"after": "0", "ops": [op]}, {"after": "3", "ops": [op]}]
    rc_body = {"schema": "command-v1", "key": "rc", "actor": "A", "expiresTick": "50", "plan": plan2}
    eq(w.accept("pA", rc_body),
       {"code": ACC, "receipt": {
           "principalId": "pA", "key": "rc", "kind": "command",
           "payloadDigest": h2("request-v1", rc_body), "principalSeq": "1", "eligibleTick": "1",
           "status": "accepted", "reason": None, "resultTick": None, "pc": "0", "stageCount": "2",
           "deltaCount": "0", "targetKey": None, "outcome": None}},
       "ACCEPTED response: code and the pending command's public receipt only")
    w.tick()
    eq((w.receipt("pA", "rc")["status"], w.receipt("pA", "rc")["pc"],
        w.receipt("pA", "rc")["deltaCount"]), ("waiting", "1", "1"), "receipt of a waiting command")
    cc_body = cancel("cc", "rc")
    eq(w.accept("pA", cc_body)["receipt"],
       {"principalId": "pA", "key": "cc", "kind": "cancel",
        "payloadDigest": h2("request-v1", cc_body), "principalSeq": "2", "eligibleTick": "2",
        "status": "accepted", "reason": None, "resultTick": None, "pc": None, "stageCount": None,
        "deltaCount": None, "targetKey": "rc", "outcome": None}, "receipt of a pending cancel")
    w.tick()
    eq((w.receipt("pA", "cc")["status"], w.receipt("pA", "cc")["outcome"]),
       ("completed", "cancelled"), "receipt of a processed cancel")
    eq((w.receipt("pA", "rc")["status"], w.receipt("pA", "rc")["reason"],
        w.receipt("pA", "rc")["resultTick"], w.receipt("pA", "rc")["deltaCount"]),
       ("cancelled", "CANCELLED", "2", "1"), "receipt of a cancelled command")
    eq(list(w.receipt("pA", "cc")), list(w.receipt("pA", "rc")), "both receipt kinds have one shape")
    eq(w.receipt("pB", "rc"), None, "receipts are per principal")
    eq(w.accept("pA", cc_body)["receipt"], w.receipt("pA", "cc"), "DUPLICATE returns the receipt")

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
    tiny = m.World(ZERO, dict(base, limits=dict(lim, maxCommandBytes=str(len(m.c1(env)) - 1))))
    eq(tiny.adopt(env)["code"], INV, "adoption envelope over the raw byte cap")
    exact = m.World(ZERO, dict(base, limits=dict(lim, maxCommandBytes=str(len(m.c1(env))))))
    eq(exact.adopt(env)["code"], "ADOPTED", "adoption envelope exactly at the cap")
    eq(world().adopt_raw(m.c1(env), world_id="w-other")["code"], NA, "router addressed another world")
    eq(m.World(ZERO, base, registry=(RULES,)).switch_rules(ALIAS)["code"],
       "UNSUPPORTED_VERSION", "the alias is only known where it is registered")
    eq(world().switch_rules(ALIAS)["code"], "RULES_SWITCHED", "a fresh world is quiescent")
    eq(world().switch_rules(ALIAS.upper())["code"], INV, "uppercase digest is not Hex64")
    eq(world().switch_rules(ALIAS + "\n")["code"], INV, "digest with a trailing newline")
    old_r1 = sha(b'["rules-v1",{"id":"r1","version":"1"}]')
    eq(world().switch_rules(old_r1)["code"], "UNSUPPORTED_VERSION", "r1 (profile v1) is not registered")
    w = world()
    w.accept("pA", two("k1"))
    w.accept("pA", cancel("c1", "k1"))
    w.tick()
    w.tick()
    eq(w.switch_rules(ALIAS)["code"], "RULES_SWITCHED",
       "a cancelled order no longer blocks the switch")
    w = world()
    w.accept("pA", {"schema": "command-v1", "key": "k1", "actor": "A", "expiresTick": "9",
                    "plan": [{"after": "0", "ops": [op]}]})
    w.tick()
    eq(w.accept("pA", cancel("c1", "k1"))["code"], NA, "cancel of a completed order is refused")
    eq(w.head()["commitNo"], "2", "... and recorded nothing")


def main():
    unit_checks()
    s1 = check_s1()
    s2 = check_s2()
    check_s3(s2)
    check_s4()
    check_s5()
    check_s6()
    check_s7()
    check_s8()
    check_x1()
    check_x2()
    check_x3(s1["genesis"])
    check_x4(s1["genesis"])
    check_x5()
    check_x6()
    adhoc_checks()
    if FAILURES:
        print("selfcheck: %d of %d checks FAILED" % (len(FAILURES), CHECKS))
        return 1
    print("selfcheck: all %d checks passed" % CHECKS)
    return 0


if __name__ == "__main__":
    sys.exit(main())
