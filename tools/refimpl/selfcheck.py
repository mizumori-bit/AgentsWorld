"""Self-check for the Phase 0 reference implementation (profile v2).

    python tools/refimpl/selfcheck.py            # everything
    python tools/refimpl/selfcheck.py --quick    # g2: skips the per-think perception-boundary
                                                 # re-thinks on perturbed copies and the second
                                                 # (determinism) run of each g2 scenario

Every expectation below is derived by hand from the profile's rules (balances,
order statuses, codes, executed lists, delta counts, receipts) or from byte
strings typed out by hand and hashed with hashlib directly.  Nothing here is
pasted from the implementation's own output.  The g2 Controller, market and M4
scenarios are in addition compared with expect_g2.py, the output of a second
whole-world model written from the documents (never from mwref).
"""
import hashlib
import itertools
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
from expect_g2 import laws_of, grade_of           # noqa: E402  (C3 S4: the second derivation of the laws)

CHECKS = 0
FAILURES = []
QUICK = "--quick" in sys.argv[1:]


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
                "maxLiveUnits", "live_units",      # the superseded v2 draft rule as well
                "beforeHash"):                     # ... and the superseded hash change item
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
    """Replay one list of S8.0 change items: `before` must equal the current (replayed)
    row by C1 bytes, or be null when there is no row; then `after` is applied."""
    eq(items, sorted(items, key=lambda it: (it["table"].encode(), jcs(it["key"]))),
       label + ": change items sorted by (table, C1(key))")
    eq(len({(it["table"], jcs(it["key"])) for it in items}), len(items),
       label + ": one change item per row")
    for it in items:
        eq(set(it), {"table", "key", "before", "after"}, label + ": change item fields")
        check(it["table"] in tables, label + ": change item table belongs to the domain")
        if it["table"] not in tables:
            continue
        cur = store.t[it["table"]].get(jcs(it["key"]))
        if cur is None:
            eq(it["before"], None, label + ": before is null for a new row")
        else:
            check(it["before"] is not None and m.c1(it["before"]) == jcs(cur[1]),
                  label + ": before equals the previous row by C1 bytes")
        check(it["before"] is not None or it["after"] is not None, label + ": no empty item")
        check(it["before"] is None or it["after"] is None
              or jcs(it["after"]) != jcs(it["before"]), label + ": unchanged rows are not listed")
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


def replay_checks(name, scn, world, commit_hook=None):
    """S8.0 Replay: from the genesis rows, apply every delta's changes and every
    commit's control items, checking each before-row, and compare both roots after
    every commit.  Then S8.2 Verify: re-execute every commit from its record
    alone (the accept body is taken from the new inbox row's after-image).
    The table sets are the generator's (M1 S3.8); commit_hook(label, rec, st, ct),
    if given, runs on the replayed rows after every commit."""
    g0 = world.commits[0]["input"]
    w0 = m.World(g0["seed"], g0["params"], world_id=world.world_id)
    st, ct = Store(w0.state), Store(w0.control)
    state_tables, control_tables = tuple(w0.state.t), tuple(w0.control.t)
    deltas = iter(world.deltas)
    for no, rec in enumerate(world.commits[1:], 1):
        label = "%s commit %d" % (name, no)
        for d in rec["deltas"]:
            delta = next(deltas)
            eq(d, sha(b'["delta-v2",' + jcs(delta) + b']'), label + ": deltaDigest (delta-v2)")
            apply_items(name, label + " delta", st, delta["changes"], state_tables)
        apply_items(name, label + " control", ct, rec["control"], control_tables)
        eq(naive_root("state", st), rec["stateRoot"], label + ": replayed stateRoot")
        eq(naive_root("control", ct), rec["controlRoot"], label + ": replayed controlRoot")
        cancel_invariants(label, ct, int(g0["params"]["limits"]["maxAdmissionsPerPrincipalPerTick"]))
        if commit_hook is not None:
            commit_hook(label, rec, st, ct)
        if rec["kind"] == "accept":
            inp = rec["input"]
            eq(set(inp), {"principalId", "payloadDigest"}, label + ": accept input is {principalId, payloadDigest}")
            new_inbox = [it for it in rec["control"] if it["table"] == "inbox"]
            eq([(it["before"], it["key"][0]) for it in new_inbox], [(None, inp["principalId"])],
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
        elif k == "incarnate":
            code, want = v.incarnate(rec["input"]["principalId"], rec["input"]["settlementId"])["code"], "INCARNATED"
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
    elif receipt["kind"] in ("config", "contract", "accept", "fulfil", "revoke", "withdraw", "org-found",
                             "org-propose", "org-vote", "org-join", "org-leave", "org-decline", "invent", "forget"):
        check(receipt["status"] == "applied" and all(receipt[k] is None for k in (
            "reason", "resultTick", "pc", "stageCount", "deltaCount", "targetKey", "outcome")),
            label + ": config receipt shape (P2 S7; C1 S4.1 step 5: the contract envelopes alike)")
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
    eq([(c["table"], c["key"], c["before"] is None) for c in a["control"]],
       [("counters", "counters", False), ("inbox", ["pA", "k1"], True), ("job", "j/1/0", True),
        ("order", "o/1", True), ("principal", "pA", False)], name + ": accept commit items, sorted")
    abytes = (
        b'{"commitNo":"1","control":['
        b'{"after":{"acceptSeq":"1","deltaSeq":"0","enqueueSeq":"1","id":"counters"},'
        b'"before":{"acceptSeq":"0","deltaSeq":"0","enqueueSeq":"0","id":"counters"},'
        b'"key":"counters","table":"counters"},'
        b'{"after":{"acceptSeq":"1","body":' + K1_CANON + b',"eligibleTick":"1","key":"k1",'
        b'"kind":"command","payloadDigest":"' + K1_DIGEST.encode() + b'","principalId":"pA",'
        b'"principalSeq":"1"},"before":null,"key":["pA","k1"],"table":"inbox"},'
        b'{"after":{"dueTick":"1","enqueueSeq":"1","issuer":["pA","k1"],"jobId":"j/1/0",'
        b'"kind":"stage","orderId":"o/1","outcome":null,"stage":"0","status":"pending"},'
        b'"before":null,"key":"j/1/0","table":"job"},'
        b'{"after":{"actorId":"A","budgetUsed":"0","deltaSeqs":[],"expiresTick":"9",'
        b'"issuer":["pA","k1"],"orderId":"o/1","pc":"0","reason":null,"resultTick":null,'
        b'"stageCount":"2","status":"pending"},"before":null,"key":"o/1","table":"order"},'
        b'{"after":{"principalId":"pA","seq":"1"},"before":{"principalId":"pA","seq":"0"},'
        b'"key":"pA","table":"principal"}],'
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
    eq([(c["table"], c["key"], c["before"] is None) for c in t1["control"]],
       [("clock", "clock", False), ("counters", "counters", False), ("job", "j/1/0", False),
        ("job", "j/1/1", True), ("job", "j/2/0", False), ("order", "o/1", False),
        ("order", "o/2", False)], name + ": tick commit items (only j/1/1 is new)")
    eq(m.c1(t1["control"][0]),
       b'{"after":{"id":"clock","tick":"1"},"before":{"id":"clock","tick":"0"},'
       b'"key":"clock","table":"clock"}', name + ": clock item bytes by hand")
    eq((t1["control"][2]["before"]["status"], t1["control"][2]["after"]["status"]),
       ("pending", "done"), name + ": j/1/0 item: before is the commit-start row")
    eq([(c["table"], c["key"]) for c in world.commits[4]["control"]], [("clock", "clock")],
       name + ": empty tick changes only the clock")
    # delta 1, typed by hand
    dbytes = (
        b'{"cause":{"jobId":"j/1/0","orderId":"o/1","stage":"0"},"changes":['
        b'{"after":{"actorId":"A","qty":"7","resource":"grain"},'
        b'"before":{"actorId":"A","qty":"10","resource":"grain"},'
        b'"key":["A","grain"],"table":"balance"},'
        b'{"after":{"actorId":"B","qty":"3","resource":"grain"},'
        b'"before":{"actorId":"B","qty":"0","resource":"grain"},'
        b'"key":["B","grain"],"table":"balance"}],'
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
        return {"actorId": actor, "resource": "grain", "qty": qty}

    eq([(c["key"], c["before"], c["after"]["qty"]) for c in world.deltas[0]["changes"]],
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
         "before": {"actorId": "B", "x": "1", "y": "0", "born": "0", "end": "5"},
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
    eq(world.commits[14]["control"],
       [{"table": "rules", "key": "rules",
         "before": dict(row0, rules=v2, effectiveTick="7"),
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
    eq(item, [{"table": "principal", "key": "pZ", "before": None,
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
            ("reserved principal sys/x (profile S6)", dict(base, principals={"sys/x": ["A"]})),
            ("reserved principal sys/router", dict(base, principals={"sys/router": ["A"]})),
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


# ===========================================================================
# Phase 1: generator g2 version 4, rules r6 (phase1-rules-m1.md, -m2.md, -m3.md, -m4.md)
# Expectations below are reasoned from M1-M4 by hand or taken from a second whole-world model
# (expect_g2.py); terrain is re-derived by a second, hashlib-only derivation (IndepMap), every
# think, belief update and board lesson by a second Controller (indep_think) and every daily
# step (meals, tax, population, prices, boards) by the commit hook; none of them calls mwref.
# ===========================================================================

GEN2 = sha(b'["gen-v1",{"id":"g2","version":"10"}]')
RULES14 = sha(b'["rules-v1",{"id":"r14","version":"1"}]')
ALIAS14 = sha(b'["rules-v1",{"id":"r14","version":"2"}]')
GEN2_V9 = sha(b'["gen-v1",{"id":"g2","version":"9"}]')
RULES13 = sha(b'["rules-v1",{"id":"r13","version":"1"}]')
ALIAS13 = sha(b'["rules-v1",{"id":"r13","version":"2"}]')
RULES12 = sha(b'["rules-v1",{"id":"r12","version":"1"}]')
ALIAS12 = sha(b'["rules-v1",{"id":"r12","version":"2"}]')
RULES11 = sha(b'["rules-v1",{"id":"r11","version":"1"}]')
ALIAS11 = sha(b'["rules-v1",{"id":"r11","version":"2"}]')
GEN2_V8 = sha(b'["gen-v1",{"id":"g2","version":"8"}]')
RULES10 = sha(b'["rules-v1",{"id":"r10","version":"1"}]')
ALIAS10 = sha(b'["rules-v1",{"id":"r10","version":"2"}]')
GEN2_V7 = sha(b'["gen-v1",{"id":"g2","version":"7"}]')
RULES9 = sha(b'["rules-v1",{"id":"r9","version":"1"}]')
ALIAS9 = sha(b'["rules-v1",{"id":"r9","version":"2"}]')
GEN2_V6 = sha(b'["gen-v1",{"id":"g2","version":"6"}]')
RULES8 = sha(b'["rules-v1",{"id":"r8","version":"1"}]')
ALIAS8 = sha(b'["rules-v1",{"id":"r8","version":"2"}]')
GEN2_V5 = sha(b'["gen-v1",{"id":"g2","version":"5"}]')
RULES7 = sha(b'["rules-v1",{"id":"r7","version":"1"}]')
ALIAS7 = sha(b'["rules-v1",{"id":"r7","version":"2"}]')
GEN2_V4 = sha(b'["gen-v1",{"id":"g2","version":"4"}]')
RULES6 = sha(b'["rules-v1",{"id":"r6","version":"1"}]')
ALIAS6 = sha(b'["rules-v1",{"id":"r6","version":"2"}]')
GEN2_V3 = sha(b'["gen-v1",{"id":"g2","version":"3"}]')
RULES5 = sha(b'["rules-v1",{"id":"r5","version":"1"}]')
ALIAS5 = sha(b'["rules-v1",{"id":"r5","version":"2"}]')
GEN2_V2 = sha(b'["gen-v1",{"id":"g2","version":"2"}]')
RULES4 = sha(b'["rules-v1",{"id":"r4","version":"1"}]')
ALIAS4 = sha(b'["rules-v1",{"id":"r4","version":"2"}]')
RULES3 = sha(b'["rules-v1",{"id":"r3","version":"1"}]')
G2_SEED = "0" * 63 + "1"
# C3 S2 G2 (g2-params-v10), typed in canonical order
G2_PARAMS_CANON = (
    b'{"calendar":{"daysPerSeason":"90","daysPerYear":"360","ticksPerDay":"144"},'
    b'"contract":{"maxLivePerPrincipal":"8","maxParties":"4","maxTerms":"16","maxTicks":"51840"},'
    b'"keep":{"coin":"100","grain":"8","ore":"1","tools":"1","wood":"2"},'
    b'"laws":{"fatigueMax":"12","fatigueRecovery":"6","fieldCap":"80","fieldGrowth":"2","growingSeasons":["0","1","2"],'
    b'"hungerMax":"255","oreMin":"100","oreSpan":"201","restTicks":"36","sightRadius":"6",'
    b'"stepCost":"15","ticksPerStep":"2","timberCap":"60","timberGrowth":"1","toolBonus":"2",'
    b'"toolLife":"10","yieldField":"4","yieldOre":"2","yieldWood":"3"},'
    b'"limits":{"maxAdmissionsPerPrincipalPerTick":"4","maxCommandBytes":"8192",'
    b'"maxLiveOrdersPerPrincipal":"16","maxOpsPerStage":"8","maxSpanTicks":"64",'
    b'"maxStages":"8","mindBudget":"128","rootBudget":"128","tickBudget":"128"},'
    b'"map":{"height":"32","lattice":"8","width":"48"},'
    b'"market":{"bidPerMille":"900","coin":"2000","maxTradeQty":"10",'
    b'"price":{"grain":"2","ore":"6","tools":"30","wood":"4"},"priceMax":"1000","priceMin":"1",'
    b'"stock":{"grain":"40","ore":"10","tools":"4","wood":"20"},'
    b'"target":{"grain":"40","ore":"10","tools":"4","wood":"20"}},'
    b'"muse":{"hearRadius":"3","lifespanTicks":"5184000","maxRoutineRuns":"1000","maxSpeechBytes":"280"},'
    b'"npcsPerSettlement":"8",'
    b'"population":{"birthEveryDays":"30","birthPerMille":"20","deathPerMille":"50","grainPerMille":"40",'
    b'"max":"100000","migrateDays":"5","migratePerMille":"100","start":"100","starveDays":"3",'
    b'"toolWearPerMille":"5","woodPerBirth":"5","workPerMille":"80"},'
    b'"principals":{"pA":["n/0/0"],"pB":["n/1/0"]},'
    b'"research":{"lawLossPerMille":"500","lawPerMille":"500","maxLawQty":"12","reviewPerStep":"12","reviewTicks":"6"},'
    b'"rumour":{"cellsPerDay":"10"},"schema":"g2-params-v10",'
    b'"settlements":{"count":"3","minSpacing":"11","radius":"5"},'
    b'"start":{"coin":"100","grain":"6","toolsEvery":"2"},"tax":{"head":"0","wealthPerMille":"20"}}')
RES5 = ("coin", "grain", "ore", "tools", "wood")
TRADE4 = ("grain", "ore", "tools", "wood")
DEP = "DEPLETED"
MEMPTY = "MARKET_EMPTY"
LETTER_NAME = {"w": "water", "p": "plains", "f": "forest", "h": "hills", "m": "mountain"}
LIVE_STATES = ("pending", "waiting")
# P2 S4.1: the default attention, typed by hand
ATT_DEFAULT = {"contract": "notify", "daily": "low", "heard": "notify", "hungerWake": "3", "orderDone": "notify",
               "orderFailed": "wake", "org": "notify", "research": "notify",
               "routineStopped": "wake"}     # C1 S7, C2 S7, C3 S9: nine fields
INCARNATED = "INCARNATED"


def authority_indep(row, op, at):
    """S6.4 step 3 / S7 typed out: the row holds op and fromTick <= at < untilTick (null: open)."""
    return op in row["ops"] and int(row["fromTick"]) <= at and (row["untilTick"] is None or at < int(row["untilTick"]))


def d64g2(seed, stream, entity):
    """draw64(seed, genDigest(g2 v6), stream, entity, "0", "0") from hand-typed bytes."""
    return int(sha(('["draw-v1","%s","%s","%s","%s","0","0"]'
                    % (seed, GEN2, stream, entity)).encode())[:16], 16)


def trait_of(seed, actor, name):
    """M2 S3.2: draw64("trait", actorId + ":" + name) mod 10."""
    return d64g2(seed, "trait", actor + ":" + name) % 10


def mind_draw_indep(seed, rules, actor, T, key):
    """M2 S6.6: drawHex(seed, rulesDigest, "mind", C1([actor, T, key]) as text, T, "0"),
    typed out: the entity text is ["<actor>","<T>","<key>"], escaped once more inside."""
    entity = '[\\"%s\\",\\"%d\\",\\"%s\\"]' % (actor, T, key)
    return int(sha(('["draw-v1","%s","%s","mind","%s","%d","0"]'
                    % (seed, rules, entity, T)).encode())[:16], 16)


def bid_indep(p, ask):
    """M3 S4: bid = max(1, ask x bidPerMille div 1000)."""
    return max(1, ask * int(p["market"]["bidPerMille"]) // 1000)


def adjust_indep(p, price, stock, target):
    """M3 S6, typed out."""
    lo, hi = int(p["market"]["priceMin"]), int(p["market"]["priceMax"])
    if stock < target:
        return min(hi, price + max(1, price * (target - stock) // (10 * target)))
    if stock > target:
        return max(lo, price - max(1, price * (stock - target) // (10 * target)))
    return price


class IndepMap:
    """A second derivation of M1 S3.1-S3.4 written without mwref: lattice draws,
    bilinear integer interpolation, terrain letters, settlement placement, sites."""

    def __init__(self, seed, p):
        W, Hh, L = (int(p["map"][k]) for k in ("width", "height", "lattice"))
        self.w, self.h = W, Hh
        nx, ny = (W - 1) // L + 2, (Hh - 1) // L + 2
        E, M = {}, {}
        for i in range(nx):
            for j in range(ny):
                E[i, j] = d64g2(seed, "elev", "%d,%d" % (i, j)) % 1000
                M[i, j] = d64g2(seed, "moist", "%d,%d" % (i, j)) % 1000
        self.E, self.M, self.nx, self.ny = E, M, nx, ny
        self.letter, self.em = {}, {}
        for y in range(Hh):
            for x in range(W):
                i, j, fx, fy = x // L, y // L, x % L, y % L
                ws = ((L - fx) * (L - fy), fx * (L - fy), (L - fx) * fy, fx * fy)
                pts = ((i, j), (i + 1, j), (i, j + 1), (i + 1, j + 1))
                e = sum(wt * E[pt] for wt, pt in zip(ws, pts)) // (L * L)
                mo = sum(wt * M[pt] for wt, pt in zip(ws, pts)) // (L * L)
                self.em[x, y] = (e, mo)
                self.letter[x, y] = ("w" if e < 250 else "m" if e >= 800 else "h" if e >= 650
                                     else "f" if mo >= 550 else "p")
        r = int(p["settlements"]["radius"])
        sp = int(p["settlements"]["minSpacing"])
        count = int(p["settlements"]["count"])
        cands = [(x, y) for y in range(Hh) for x in range(W)
                 if self.letter[x, y] == "p" and r <= x < W - r and r <= y < Hh - r]
        cands.sort(key=lambda c: (d64g2(seed, "settle", "%d,%d" % c), ('"%d,%d"' % c).encode()))
        self.candidates = cands
        chosen, self.decisions = [], []
        for c in cands:
            if len(chosen) == count:
                break
            dist = min([max(abs(c[0] - o[0]), abs(c[1] - o[1])) for o in chosen] or [None])
            pick = all(max(abs(c[0] - o[0]), abs(c[1] - o[1])) >= sp for o in chosen)
            self.decisions.append((c, pick, dist))
            if pick:
                chosen.append(c)
        self.centres, self.ok = chosen, len(chosen) == count
        self.sites = {}
        if not self.ok:
            return
        lw = p["laws"]
        for k, (cx, cy) in enumerate(chosen):
            for y in range(cy - r, cy + r + 1):
                for x in range(cx - r, cx + r + 1):
                    ch = self.letter[x, y]
                    if (x, y) == (cx, cy) or ch not in "pfh":
                        continue
                    if ch == "p":
                        kind, stock = "field", int(lw["fieldCap"]) // 2
                    elif ch == "f":
                        kind, stock = "woodlot", int(lw["timberCap"])
                    else:
                        kind = "mine"
                        stock = int(lw["oreMin"]) + d64g2(seed, "ore", "%d,%d" % (x, y)) % int(lw["oreSpan"])
                    self.sites["%d,%d" % (x, y)] = {
                        "x": str(x), "y": str(y), "kind": kind, "settlement": "s/%d" % k,
                        "stock": str(stock), "asOfDay": "0",
                        "grade": str(d64g2(seed, "grade", "%d,%d" % (x, y)) % 10)}          # C3 S4.1

    def rows(self):
        return ["".join(self.letter[x, y] for x in range(self.w)) for y in range(self.h)]


def growing_enum(p, a, b):
    """G(a, b) by plain enumeration of the days a < d <= b (M1 S4)."""
    dpy, dps = int(p["calendar"]["daysPerYear"]), int(p["calendar"]["daysPerSeason"])
    gs = [int(s) for s in p["laws"]["growingSeasons"]]
    return sum(1 for d in range(a + 1, b + 1) if (d % dpy) // dps in gs)


def avail_indep(p, row, T):
    """M1 S5 avail(T), written independently of mwref."""
    lw = {k: int(v) for k, v in p["laws"].items() if k != "growingSeasons"}
    stock, a = int(row["stock"]), int(row["asOfDay"])
    d = T // int(p["calendar"]["ticksPerDay"])
    if row["kind"] == "field":
        return stock if stock >= lw["fieldCap"] else min(lw["fieldCap"], stock + lw["fieldGrowth"] * growing_enum(p, a, d))
    if row["kind"] == "woodlot":
        return stock if stock >= lw["timberCap"] else min(lw["timberCap"], stock + lw["timberGrowth"] * (d - a))
    return stock


def person_ids(p):
    return ["n/%d/%d" % (k, i) for k in range(int(p["settlements"]["count"]))
            for i in range(int(p["npcsPerSettlement"]))]


# ---------------------------------------------------------------------------
# IndepMind: a second Controller (M2 S6.2-S6.7, M3 S7) over plain row dictionaries
# ---------------------------------------------------------------------------

def bfs4(start, ok):
    """4-neighbour BFS in the order (+1,0), (0,+1), (-1,0), (0,-1); the first discovery is
    the parent (M2 S6.3, M3 S7.3)."""
    dist, parent, queue = {start: 0}, {start: None}, [start]
    while queue:
        cx, cy = queue.pop(0)
        for nb in ((cx + 1, cy), (cx, cy + 1), (cx - 1, cy), (cx, cy - 1)):
            if nb in dist or not ok(nb):
                continue
            dist[nb] = dist[cx, cy] + 1
            parent[nb] = (cx, cy)
            queue.append(nb)
    return dist, parent


def depth_indep(p, org_bal, prices):
    """M3 S4 with M5 S4: bidDepth = min(coin_s div bid, max(0, 2 target - r_s)), askDepth = r_s
    (missing rows count 0), from the market's (org's) balances and the ask prices."""
    coin = org_bal.get("coin", 0)
    tgt = {r: int(v) for r, v in p["market"]["target"].items()}
    return ({r: min(coin // bid_indep(p, int(prices[r])), max(0, 2 * tgt[r] - org_bal.get(r, 0))) for r in TRADE4},
            {r: org_bal.get(r, 0) for r in TRADE4})


def indep_think(p, seed, rules, st, beliefs, actor, T, intent=None, mode="m3", last_order=None, boards=None):
    """Returns {"key", "U", "cands", "dist", "plan", "expiresTick", "thinkAt", "beliefs",
    "seen", "learned", "board_learned", "intent", "in_force", "view"} computed from the
    replayed state rows st (a Store), the actor's own belief rows before the think
    ({settlementId: row}), its mind row's intent, the row of its last mind order
    (mind.lastOrder) and the board rows ({(host, about): row}), under the text of M2 S6, M3 S7
    and M4 S8 only.  mode "pre" is the M3 text before the S11 rulings (no depth caps, BUY
    grain 4, no intent, no learning), "nointent" ignores the intent, "nolearn" ignores the
    last order (the S11 rules without S11.1's learning from failure), "nocommit" is the M3
    S7.5 intent before M4 S8b (rest and the other candidates stay, untilTick without the
    think ticks)."""
    lw = {k: int(v) for k, v in p["laws"].items() if k != "growingSeasons"}
    sc, R = lw["stepCost"], lw["sightRadius"]
    keep = {r: int(v) for r, v in p["keep"].items()}
    maxq = int(p["market"]["maxTradeQty"])
    tpd = int(p["calendar"]["ticksPerDay"])
    rows = lambda t: [r for _, (k, r) in st.t[t].items()]          # noqa: E731
    body = [r for r in rows("body") if r["actorId"] == actor][0]
    px, py = int(body["x"]), int(body["y"])
    own = {r["resource"]: int(r["qty"]) for r in rows("balance") if r["actorId"] == actor}
    vit = [r for r in rows("vital") if r["actorId"] == actor][0]
    npc = [r for r in rows("npc") if r["actorId"] == actor][0]
    d, t, c = (int(npc["traits"][k]) for k in ("diligence", "thrift", "caution"))
    inwin = lambda x, y: max(abs(x - px), abs(y - py)) <= R          # noqa: E731
    world_map = {(int(r["x"]), int(r["y"])): r["passable"] is True for r in rows("cell")}
    dist, parent = bfs4((px, py), lambda n: inwin(*n) and world_map.get(n, False))
    mdist, mparent = bfs4((px, py), lambda n: world_map.get(n, False))
    new_beliefs = {s: json.loads(json.dumps(r)) for s, r in beliefs.items()}
    # M3 S7.2 learning from failure, before the window: a last mind order that ended
    # MARKET_EMPTY zeroes the depth of its last op's resource at the market of the plan's end
    learned = []
    if mode in ("m3", "nointent") and last_order is not None and last_order["reason"] == "MARKET_EMPTY":
        lops = [op for st_ in last_order["plan"] for op in st_["ops"]]
        moves = [op for op in lops if op["kind"] == "MOVE"]
        end = (moves[-1]["toX"], moves[-1]["toY"]) if moves else (str(px), str(py))
        side = {"SELL": "bidDepth", "BUY": "askDepth"}[lops[-1]["kind"]]
        for s_, b in new_beliefs.items():
            if (b["x"], b["y"]) == end:
                b[side][lops[-1]["resource"]] = "0"
                b["seenAt"] = str(T)                     # M4 S8c
                learned.append(s_)
    # M4 S8.2 step 2: boards of the settlements whose centre is in the window, in (host, about)
    # order, teach every belief that is missing or older
    board_learned = []
    in_window_hosts = {r["settlementId"] for r in rows("settlement") if inwin(int(r["x"]), int(r["y"]))}
    for (h, u) in sorted(boards or {}, key=lambda k: (k[0].encode(), k[1].encode())):
        if h not in in_window_hosts:
            continue
        b = boards[h, u]
        old = new_beliefs.get(u)
        if old is None or int(b["seenAt"]) > int(old["seenAt"]):
            new_beliefs[u] = {"actorId": actor, "settlementId": u, "x": b["x"], "y": b["y"],
                              "prices": dict(b["prices"]), "bidDepth": dict(b["bidDepth"]),
                              "askDepth": dict(b["askDepth"]), "seenAt": b["seenAt"]}
            board_learned.append((h, u))
    # M3 S7.2 (M4 S8.2 step 3): rewrite the beliefs of the markets whose centre is in the window
    markets = {r["settlementId"]: r for r in rows("market")}
    org_bal = {}
    for r in rows("balance"):
        org_bal.setdefault(r["actorId"], {})[r["resource"]] = int(r["qty"])
    seen, view_markets = [], {}
    for srow in rows("settlement"):
        if inwin(int(srow["x"]), int(srow["y"])):
            sid = srow["settlementId"]
            seen.append(sid)
            bd, ad = depth_indep(p, org_bal.get(sid, {}), markets[sid]["prices"])
            new_beliefs[sid] = {"actorId": actor, "settlementId": sid, "x": srow["x"], "y": srow["y"],
                                "prices": dict(markets[sid]["prices"]),
                                "bidDepth": {r: str(v) for r, v in bd.items()},
                                "askDepth": {r: str(v) for r, v in ad.items()}, "seenAt": str(T)}
            view_markets[sid] = (dict(markets[sid]["prices"]), bd, ad)
    # M3 S7.5: after the belief update, before the candidates, a spent or late intent ends
    if mode in ("pre", "nointent"):
        intent = None
    elif intent is not None and (own[intent["resource"]] == 0 or T > int(intent["untilTick"])):
        intent = None
    in_force = intent
    committed = dropped = False
    terms = terms_indep(p, new_beliefs, own, keep)                      # P4 S3
    S_, spend = terms["S"], terms["spendable"]
    F = min(1000, 250 * int(vit["hunger"]) + 100 * max(0, 5 - own["grain"]))
    H = own["grain"] + 2 * own["wood"] + 3 * own["ore"] + 10 * own["tools"]
    W = min(1000, max(0, 300 + 40 * t - 5 * H))
    cands = []        # (key, U, goal, which BFS, op of the last stage)
    view_sites = {}
    for r in rows("site"):
        x, y = int(r["x"]), int(r["y"])
        if not inwin(x, y):
            continue
        view_sites["%d,%d" % (x, y)] = (r["kind"], avail_indep(p, r, T))
        if (x, y) not in dist:
            continue
        n, av = dist[x, y], avail_indep(p, r, T)
        if av < 1:
            continue
        work = {"kind": "WORK", "site": "%d,%d" % (x, y)}
        if r["kind"] == "field":
            cands.append(("harvest:%d,%d" % (x, y), F + W // 2 + 10 * d - sc * n, (x, y), "w", work))
        elif r["kind"] == "woodlot":
            bonus = 0 if own["wood"] >= 2 else (400 if own["tools"] == 0 else S_)          # P4 S4
            cands.append(("chop:%d,%d" % (x, y), bonus + W // 2 + 10 * d - sc * n, (x, y), "w", work))
        else:
            bonus = 0 if own["ore"] >= 1 else (400 if own["tools"] == 0 else S_)           # P4 S4
            cands.append(("mine:%d,%d" % (x, y), bonus + W // 2 + 10 * d - sc * n - 10 * c, (x, y), "w", work))
    if own["tools"] == 0 and own["wood"] >= 2 and own["ore"] >= 1:
        for r in rows("settlement"):
            x, y = int(r["x"]), int(r["y"])
            if inwin(x, y) and (x, y) in dist:
                cands.append(("craft:%d,%d" % (x, y), 900 - sc * dist[x, y], (x, y), "w",
                              {"kind": "CRAFT", "recipe": "tools"}))
    if terms["M"] >= 1 and own["wood"] >= 2 and own["ore"] >= 1:        # P4 S4: crafting to sell
        for r in rows("settlement"):
            x, y = int(r["x"]), int(r["y"])
            if inwin(x, y) and (x, y) in dist:
                cands.append(("craftsell:%d,%d" % (x, y), 200 + S_ - sc * dist[x, y], (x, y), "w",
                              {"kind": "CRAFT", "recipe": "tools"}))
    cands.append(("rest", 100 + 25 * (9 - d) + 150 * int(vit["fatigue"]), None, None, None))
    base = list(cands)
    # M3 S7.4 over the believed markets reachable on the whole map
    known = {}
    for sid, b in new_beliefs.items():
        cxy = (int(b["x"]), int(b["y"]))
        if cxy in mdist:
            if mode == "pre":
                dep = ({r: 10 ** 30 for r in TRADE4}, {r: 10 ** 30 for r in TRADE4})
            else:
                dep = ({r: int(v) for r, v in b["bidDepth"].items()}, {r: int(v) for r, v in b["askDepth"].items()})
            known[sid] = (cxy, {r: int(v) for r, v in b["prices"].items()}, dep[0], dep[1])
    trip = {}
    cands = market_cands(p, seed, own, keep, maxq, sc, t, F, known, mdist, world_map, in_force, mode, base, trip,
                         terms)
    if in_force is not None and mode not in ("pre", "nointent", "nocommit"):
        # M4 S8b: with a live intent the only candidate is sell:r:to; if it cannot be formed
        # (no belief of to, unreachable, q = 0) the intent ends and the ordinary candidates count
        only = [k for k in cands if k[0] == "sell:%s:%s" % (in_force["resource"], in_force["to"])]
        if only:
            cands, committed = only, True
        else:
            intent = in_force = None
            dropped = True
            trip = {}
            cands = market_cands(p, seed, own, keep, maxq, sc, t, F, known, mdist, world_map, None, mode, base,
                                 trip, terms)
    cands.sort(key=lambda k: (-k[1], mind_draw_indep(seed, rules, actor, T, k[0]), k[0].encode()))
    res = finish_think(p, lw, actor, T, px, py, cands, trip, dist, parent, mdist, mparent, own, vit, view_sites,
                        view_markets, in_force, intent, new_beliefs, seen, learned, board_learned, committed,
                        dropped, mode, tpd)
    res["terms"] = terms                                                 # P4 S3, for the checks
    return res


def terms_indep(p, beliefs, own, keep):
    """P4 S3, typed out from the text over the updated belief rows (every believed settlement):
    bestBid, mt, K (signed comparison), M, S and spendable."""
    best = {}
    for r in ("wood", "ore", "tools"):
        vals = [bid_indep(p, int(b["prices"][r])) for b in beliefs.values() if int(b["bidDepth"][r]) >= 1]
        best[r] = max(vals) if vals else 0
    mt = None
    for sid in sorted(beliefs, key=lambda x: x.encode()):
        b = beliefs[sid]
        if int(b["bidDepth"]["tools"]) >= 1 and bid_indep(p, int(b["prices"]["tools"])) == best["tools"]:
            mt = sid
            break
    k_open = own["tools"] >= 1 and mt is not None and own["tools"] - keep["tools"] < int(beliefs[mt]["bidDepth"]["tools"])
    M = best["tools"] - 2 * best["wood"] - best["ore"] if k_open else 0
    return {"bestBid": best, "mt": mt, "K": k_open, "M": M, "S": min(600, 20 * M) if M >= 1 else 0,
            "spendable": max(0, own["coin"] - keep["coin"])}


def market_cands(p, seed, own, keep, maxq, sc, t, F, known, mdist, world_map, in_force, mode, base, trip, terms):
    """M3 S7.4 / S7.5 market candidates added to the window candidates (base), with P4 S4's
    buymat and the trade quantity from spendable."""
    cands = list(base)
    ir = in_force["resource"] if in_force else None
    for sid, (cxy, ask, bd, ad) in known.items():
        n = mdist[cxy]
        for r in TRADE4:
            if r == ir:
                if sid != in_force["to"]:
                    continue                    # S7.5: an intent resource is sold only at its "to"
                q = min(own[r], maxq, bd[r])
            elif own[r] > keep[r]:
                q = min(own[r] - keep[r], maxq, bd[r])
            else:
                continue
            if q >= 1:
                cands.append(("sell:%s:%s" % (r, sid), 150 + bid_indep(p, ask[r]) * q // 2 + 10 * t - sc * n,
                              cxy, "m", {"kind": "SELL", "resource": r, "qty": str(q)}))
        q = 4 if mode == "pre" else min(4, maxq, ad["grain"], own["coin"] // ask["grain"])
        if own["grain"] < 3 and q >= 1 and own["coin"] >= q * ask["grain"]:
            cands.append(("buygrain:%s" % sid, F + 100 - sc * n, cxy, "m",
                          {"kind": "BUY", "resource": "grain", "qty": str(q)}))
        if own["tools"] == 0 and own["coin"] >= ask["tools"] and ad["tools"] >= 1:
            cands.append(("buytools:%s" % sid, 700 - sc * n, cxy, "m",
                          {"kind": "BUY", "resource": "tools", "qty": "1"}))
        if terms["K"] and (own["wood"] < 2 or own["ore"] < 1):          # P4 S4: buying materials
            Ms = terms["bestBid"]["tools"] - 2 * ask["wood"] - ask["ore"]
            for r, lack in (("wood", 2 - own["wood"]), ("ore", 1 - own["ore"])):
                q = min(maxq, ad[r], terms["spendable"] // ask[r])
                if Ms >= 1 and lack >= 1 and q >= lack:
                    cands.append(("buymat:%s:%s" % (r, sid), 200 + min(600, 20 * Ms) - sc * n, cxy, "m",
                                  {"kind": "BUY", "resource": r, "qty": str(q)}))
    for sid, (cxy, ask, bd, ad) in known.items():
        if in_force is not None:
            break                               # S7.5: no trade at all while an intent holds
        between, _ = bfs4(cxy, lambda n: world_map.get(n, False))
        for uid, (uxy, uask, ubd, uad) in known.items():
            if uid == sid or uxy not in between:
                continue
            for r in TRADE4:
                trip["trade:%s:%s:%s" % (r, sid, uid)] = mdist[cxy] + between[uxy]
                gain = bid_indep(p, uask[r]) - ask[r]
                q = min(maxq, terms["spendable"] // ask[r], ad[r], ubd[r])        # P4 S4: spendable
                if gain >= 1 and q >= 1:
                    cands.append(("trade:%s:%s:%s" % (r, sid, uid),
                                  100 + 5 * gain * q + 20 * t - sc * (mdist[cxy] + between[uxy]),
                                  cxy, "m", {"kind": "BUY", "resource": r, "qty": str(q)}))
    return cands


def finish_think(p, lw, actor, T, px, py, cands, trip, dist, parent, mdist, mparent, own, vit, view_sites, view_markets,
                 in_force, intent, new_beliefs, seen, learned, board_learned, committed, dropped, mode, tpd):
    """M2 S6.6-S6.7 for the ranked candidates: the choice, the plan and its truncation, the
    intent of a trade choice (M3 S7.5 with M4 S8b's untilTick)."""
    key, U, goal, route, action = cands[0]
    view = {"pos": (px, py), "own": own, "vital": (vit["hunger"], vit["fatigue"]),
            "sites": view_sites, "markets": view_markets, "intent": in_force,
            "beliefs": {s: {k: v for k, v in b.items() if k != "seenAt"} for s, b in new_beliefs.items()}}
    out = {"key": key, "U": U, "cands": [(k, u) for k, u, _, _, _ in cands], "dist": dist, "mdist": mdist,
           "beliefs": new_beliefs, "seen": sorted(seen), "learned": learned,
           "board_learned": board_learned, "intent": intent,
           "in_force": in_force, "committed": committed, "dropped": dropped,
           "view": jcs(view)}
    if goal is None:
        out.update(plan=None, expiresTick=None, thinkAt=T + lw["restTicks"])
        return out
    par = parent if route == "w" else mparent
    path = []
    cell = goal
    while par[cell] is not None:
        path.append(cell)
        cell = par[cell]
    path.reverse()
    S = int(p["limits"]["maxStages"])
    ops = [{"kind": "MOVE", "toX": str(x), "toY": str(y)} for x, y in path]
    if len(path) <= S - 1:
        ops.append(action)
    else:
        ops = ops[:S]
    plan = [{"after": "0" if i == 0 else str(lw["ticksPerStep"]), "ops": [op]} for i, op in enumerate(ops)]
    # M2 S6.7 truncation, with the profile S6.3 cost typed out for one-op stages:
    # cost(0) = 1 + 1 + [k > 1] + 2k, cost(i > 0) = 1 + 1 + [i < k - 1]
    lim = {k: int(v) for k, v in p["limits"].items()}

    def over(k):
        cost0 = 2 + (1 if k > 1 else 0) + 2 * k
        root = cost0 + sum(2 + (1 if i < k - 1 else 0) for i in range(1, k))
        # P2 S12: cost(0) is held to min(tickBudget, mindBudget)
        return (cost0 > min(lim["tickBudget"], lim["mindBudget"]) or root > lim["rootBudget"]
                or (k - 1) * lw["ticksPerStep"] > lim["maxSpanTicks"])

    full = len(plan)
    while plan and over(len(plan)):
        plan = plan[:-1]
    out["cut"] = full - len(plan)
    out["goal"] = goal
    if not plan:
        out.update(plan=None, expiresTick=None, thinkAt=T + lw["restTicks"], path=path)
        return out
    out.update(plan=plan, path=path,
               expiresTick=T + 1 + lw["ticksPerStep"] * (len(plan) - 1) + int(p["calendar"]["ticksPerDay"]),
               thinkAt=T + 1)
    if key.startswith("trade:") and mode != "pre":        # S7.5: only when an order is made
        _, r_, s_, u_ = key.split(":")
        per = lw["ticksPerStep"] + (0 if mode == "nocommit" else 1)        # M4 S8b
        out["intent"] = {"resource": r_, "from": s_, "to": u_, "untilTick": str(T + tpd + per * trip[key])}
    return out


def perturbed_state(names, st, actor, R):
    """A copy of the replayed state as mwref Tables in which everything outside the
    actor's view (M2 S6.2, M3 S7.1) is changed: other actors' balances (the stock and coin
    of markets outside the window included: their depth is not perceived), vitals,
    bodies, npc rows and actor rows; sites outside the window; the market rows and
    settlement rows of the settlements whose centre is outside the window; every
    settlement radius; the ledger; and the parts of the actor's own rows that are not
    perceived; every population row (M4 S8.1 adds boards only).  Cells are not changed: the
    whole map is perceived (M3 S7.1); nor are the balances of a market in the window: its
    depth is perceived (M3 S7.1)."""
    body = [r for _, (k, r) in st.t["body"].items() if r["actorId"] == actor][0]
    px, py = int(body["x"]), int(body["y"])
    inwin = lambda x, y: max(abs(int(x) - px), abs(int(y) - py)) <= R          # noqa: E731
    centre_in = {r["settlementId"]: inwin(r["x"], r["y"]) for _, (k, r) in st.t["settlement"].items()}
    out = m.Tables(names)
    for name in names:
        for _, (key, row) in st.t[name].items():
            row = json.loads(json.dumps(row))
            if (name in ("balance", "vital", "body", "npc", "actor") and row["actorId"] != actor
                    and not (name == "balance" and centre_in.get(row["actorId"], False))):
                if name == "balance":
                    row["qty"] = str(int(row["qty"]) + 3)
                elif name == "vital":
                    row = dict(row, hunger="7", fatigue="9", toolWear="1")
                elif name == "body":
                    row = dict(row, x="0", y="0")
                elif name == "npc":
                    row = dict(row, home="s/9", traits={"caution": "9", "diligence": "9", "thrift": "9"})
                else:
                    row = dict(row, capabilities=[])
            elif name == "body" and row["actorId"] == actor:
                row = dict(row, born="7", end="999999999")
            elif name == "site" and not inwin(row["x"], row["y"]):
                row = dict(row, stock="99", asOfDay="0")
            elif name == "settlement":
                row = dict(row, radius="99")
                if not centre_in[row["settlementId"]]:
                    row = dict(row, x="999", y="999")
            elif name == "market" and not centre_in[row["settlementId"]]:
                row = dict(row, prices={r: str(int(v) + 7) for r, v in row["prices"].items()})
            elif name == "ledger":
                row = dict(row, genesis=str(int(row["genesis"]) + 100))
            elif name == "population":
                row = dict(row, count=str(int(row["count"]) + 50), hungerDays="9", births="7")
            out.put(name, key, row)
    return out


def perturbed_control(names, ct, actor, own_before, st=None, R=None):
    """Control rows as mwref Tables: the actor's own beliefs as they were before the think,
    every other NPC's beliefs and intent changed (M3 S10: other NPCs' memories are outside
    the view), one belief row of a person that does not exist, the boards of the settlements
    whose centre is outside the window changed (M4 S11), and the other control tables as
    replayed."""
    out_hosts = set()
    if st is not None:
        body = [r for _, (k, r) in st.t["body"].items() if r["actorId"] == actor][0]
        px, py = int(body["x"]), int(body["y"])
        out_hosts = {r["settlementId"] for _, (k, r) in st.t["settlement"].items()
                     if max(abs(int(r["x"]) - px), abs(int(r["y"]) - py)) > R}
    out = m.Tables(names)
    for name in names:
        for _, (key, row) in ct.t[name].items():
            if name == "board" and row["host"] in out_hosts:
                row = dict(row, seenAt="999999", prices={r: str(int(v) + 9) for r, v in row["prices"].items()},
                           bidDepth={r: "77" for r in row["bidDepth"]})
            if name == "belief":
                if row["actorId"] == actor:
                    continue
                row = dict(row, x="0", y="0", seenAt="0",
                           prices={r: str(int(v) + 5) for r, v in row["prices"].items()},
                           bidDepth={r: "99" for r in row["bidDepth"]}, askDepth={r: "0" for r in row["askDepth"]})
            elif name == "mind" and row["actorId"] != actor:
                row = dict(row, intent={"resource": "wood", "from": "s/0", "to": "s/9", "untilTick": "999"},
                           lastOrder="m/999/" + row["actorId"])
            out.put(name, key, row)
    for sid, row in own_before.items():
        out.put("belief", [actor, sid], row)
    out.put("belief", ["n/99/0", "s/0"], {"actorId": "n/99/0", "settlementId": "s/0", "x": "1", "y": "1",
                                         "prices": {"grain": "1", "ore": "1", "tools": "1", "wood": "1"},
                                         "bidDepth": {"grain": "0", "ore": "0", "tools": "0", "wood": "0"},
                                         "askDepth": {"grain": "0", "ore": "0", "tools": "0", "wood": "0"},
                                         "seenAt": "0"})
    return out


def cap_indep(p, price, stock, target, coin):
    """M4 S8a: below the target, at most the price whose bid the market can pay for the
    shortfall: c = coin div (G - I), a = max(priceMin, min(priceMax, c x 1000 div
    bidPerMille)), p' = max(priceMin, min(p', a))."""
    if stock >= target:
        return price
    mk = p["market"]
    lo, hi = int(mk["priceMin"]), int(mk["priceMax"])
    a = max(lo, min(hi, coin // (target - stock) * 1000 // int(mk["bidPerMille"])))
    return max(lo, min(price, a))


def daily_indep(p, T, bal, persons, homes, pops, prices, boards, centres, world_map, sites=None, info=None):
    """M1 S7, M2 S4, M3 S6, M4 S4-S7, M5 S3-S4a typed out: the daily job of tick T from the rows
    before it.  bal {(actor, resource): qty}; persons (active, byte order); homes {person:
    settlement}; pops {settlement: population row}; prices {settlement: {r: int}}; boards {(host,
    about): row}; centres {settlement: (x, y)}; world_map {(x, y): passable}; sites {"x,y": site
    row}.  Returns (balances, persons that ate, population grain eaten, population rows, prices,
    boards, site rows, population grain produced, tools worn by the population, wood built) after
    the day.  info, if given, receives {"ate": {person: bool}, "paid": {person: coin}} (P2 S4.3)."""
    bal, pops, boards = dict(bal), json.loads(json.dumps(pops)), dict(boards)
    if info is None:
        info = {}
    info["ate"], info["paid"] = {}, {}
    sites = json.loads(json.dumps(sites or {}))
    tpd, d = int(p["calendar"]["ticksPerDay"]), T // int(p["calendar"]["ticksPerDay"])
    eaten = 0
    for a in persons:                                    # 1. meals (2. fatigue: vitals only)
        info["ate"][a] = bal[a, "grain"] >= 1
        if bal[a, "grain"] >= 1:
            bal[a, "grain"] -= 1
            eaten += 1
    head, wpm = int(p["tax"]["head"]), int(p["tax"]["wealthPerMille"])   # 3. tax (M5 S3)
    for a in persons:
        c = bal[a, "coin"]
        pay = min(c, head + c * wpm // 1000)
        info["paid"][a] = pay
        bal[a, "coin"] -= pay
        bal[homes[a], "coin"] += pay
    pp = {k: int(v) for k, v in p["population"].items()}
    orgs = sorted(pops, key=lambda x: x.encode())
    produced, worn, built = 0, 0, 0
    tgt = {r: int(v) for r, v in p["market"]["target"].items()}
    for s in orgs:                                       # 4a. production (M5 S4a, S4b)
        cnt = int(pops[s]["count"])
        need = (cnt * pp["grainPerMille"] + 999) // 1000
        w0 = (cnt * pp["workPerMille"] + 999) // 1000
        tools = bal[s, "tools"]
        if tools == 0:
            w0 = (w0 + 1) // 2                           # no tools: half, rounded up
        want = min(w0, max(0, 2 * tgt["grain"] - bal[s, "grain"] + need))   # the granary cap
        got = 0
        for key in sorted((k for k, r in sites.items() if r["settlement"] == s and r["kind"] == "field"),
                          key=lambda k: jcs(k)):
            if got == want:
                break
            av = avail_indep(p, sites[key], T)
            q = min(want - got, av)
            if q >= 1:
                sites[key] = dict(sites[key], stock=str(av - q), asOfDay=str(d))
                got += q
        bal[s, "grain"] += got
        produced += got
        if tools >= 1:                                   # tool wear (M5 S4b)
            acc = int(pops[s]["toolAcc"]) + cnt * pp["toolWearPerMille"]
            k = min(acc // 1000, tools)
            bal[s, "tools"] -= k
            worn += k
            pops[s]["toolAcc"] = str(min(acc - 1000 * k, 999))
    pop_eat = 0
    for s in orgs:                                       # 4.1 every settlement's meal first
        row = pops[s]
        need = (int(row["count"]) * pp["grainPerMille"] + 999) // 1000      # rounded up
        eat = min(need, bal[s, "grain"])
        bal[s, "grain"] -= eat
        pop_eat += eat
        row["hungerDays"] = str(int(row["hungerDays"]) + 1) if eat < need else "0"
    for s in orgs:                                       # 4.2-4.4 per settlement
        row = pops[s]
        count, hd = int(row["count"]), int(row["hungerDays"])
        if hd >= pp["starveDays"] and count >= 1:
            k = min(count, max(1, count * pp["deathPerMille"] // 1000))
            count -= k
            row["deaths"] = str(int(row["deaths"]) + k)
        if hd == 0 and d % pp["birthEveryDays"] == 0 and count >= 1:
            acc = int(row["birthAcc"]) + count * pp["birthPerMille"]
            b = min(acc // 1000, pp["max"] - count)
            row["birthAcc"] = str(acc % 1000)
            if pp["woodPerBirth"] >= 1:                  # a birth needs wood (M5 S4b)
                b = min(b, bal[s, "wood"] // pp["woodPerBirth"])
                bal[s, "wood"] -= b * pp["woodPerBirth"]
                built += b * pp["woodPerBirth"]
            count += b
            row["births"] = str(int(row["births"]) + b)
        row["count"] = str(count)
        if hd >= pp["migrateDays"]:
            mig = count * pp["migratePerMille"] // 1000
            dest = sorted((u for u in orgs if u != s and bal[u, "grain"] > bal[s, "grain"]),
                          key=lambda u: (-bal[u, "grain"], u.encode()))
            if mig >= 1 and dest:
                mig = min(mig, pp["max"] - int(pops[dest[0]]["count"]))
                row["count"] = str(count - mig)
                row["migratedOut"] = str(int(row["migratedOut"]) + mig)
                pops[dest[0]]["count"] = str(int(pops[dest[0]]["count"]) + mig)
                pops[dest[0]]["migratedIn"] = str(int(pops[dest[0]]["migratedIn"]) + mig)
    target = {r: int(v) for r, v in p["market"]["target"].items()}
    prices = {s: {r: cap_indep(p, adjust_indep(p, prices[s][r], bal[s, r], target[r]), bal[s, r], target[r],
                               bal[s, "coin"]) for r in TRADE4}
              for s in orgs}                             # 5. prices from the stock after 1-4, M4 S8a
    cpd = int(p["rumour"]["cellsPerDay"])
    for h in (orgs if cpd > 0 else []):                  # 6. rumours (cellsPerDay 0: none)                                       # 6. rumours
        for u in orgs:
            if h == u:
                continue
            dist = bfs4(centres[h], lambda n: world_map.get(n, False))[0].get(centres[u])
            if dist is None or d % max(1, dist // cpd) != 0:
                continue
            bd, ad = depth_indep(p, {r: bal[u, r] for r in RES5}, prices[u])
            boards[h, u] = {"host": h, "about": u, "x": str(centres[u][0]), "y": str(centres[u][1]),
                            "prices": {r: str(v) for r, v in prices[u].items()},
                            "bidDepth": {r: str(v) for r, v in bd.items()},
                            "askDepth": {r: str(v) for r, v in ad.items()}, "seenAt": str(T)}
    return bal, eaten, pop_eat, pops, prices, boards, sites, produced, worn, built


class ThinkLog:
    """Collects every think of a scenario (from the replay hook) for the scenario checks."""

    def __init__(self):
        self.thinks = []        # (T, actor, indep decision)
        self.belief_writes = []  # (T, actor, [settlementIds rewritten])
        self.pre = {}            # (T, actor) -> the decision under the M3 text before S11 ("pre")
        self.nointent = {}       # (T, actor) -> the decision with the intent ignored
        self.nolearn = {}        # (T, actor) -> the decision without M3 S7.2's learning from failure
        self.noboard = {}        # (T, actor) -> the decision without the boards (M4 S8.2)
        self.nocommit = {}       # (T, actor) -> the decision under M3 S7.5 without M4 S8b
        self.learned = []        # (T, actor, [settlementIds whose out-of-window belief learned depth 0])
        self.boards = []         # (T, actor, [settlementIds learned from boards outside the window])


def g2_genesis_rows(name, scn, world, im):
    """Every genesis row of M1 S3, M2 S3 and M3 S3, from the independent map and the text."""
    p = scn["params"]
    mk = p["market"]
    eq(im.ok, True, name + ": the independent derivation places every settlement")
    W, Hh = int(p["map"]["width"]), int(p["map"]["height"])
    cells = {k: r for k, r in world.state.rows("cell")}
    eq(len(cells), W * Hh, name + ": one cell row per cell")
    want_cells = {"%d,%d" % (x, y): {"x": str(x), "y": str(y), "terrain": LETTER_NAME[im.letter[x, y]],
                                     "passable": im.letter[x, y] in "pfh"}
                  for y in range(Hh) for x in range(W)}
    eq(cells, want_cells, name + ": cell rows (M1 S3.2)")
    eq({k: r for k, r in world.state.rows("site")}, im.sites, name + ": site rows (M1 S3.4)")
    npcs, te = int(p["npcsPerSettlement"]), int(p["start"]["toolsEvery"])
    external = {a for acts in p["principals"].values() for a in acts}
    actors, bodies, balances, vital, npc_rows, settlements, minds = {}, {}, {}, {}, {}, {}, {}
    markets, beliefs, pops = {}, {}, {}
    totals = dict.fromkeys(RES5, 0)
    for k, (cx, cy) in enumerate(im.centres):
        org = "s/%d" % k
        settlements[org] = {"settlementId": org, "x": str(cx), "y": str(cy),
                            "radius": p["settlements"]["radius"]}
        actors[org] = {"actorId": org, "kind": "org", "status": "active", "capabilities": ["trade", "transfer"]}
        org_held = {"coin": int(mk["coin"]), "grain": int(mk["stock"]["grain"]), "ore": int(mk["stock"]["ore"]),
                    "tools": int(mk["stock"]["tools"]), "wood": int(mk["stock"]["wood"])}
        for res in RES5:
            balances[(org, res)] = {"actorId": org, "resource": res, "qty": str(org_held[res])}
            totals[res] += org_held[res]
        markets[org] = {"settlementId": org, "prices": dict(mk["price"])}
        pops[org] = {"settlementId": org, "count": p["population"]["start"], "hungerDays": "0", "birthAcc": "0",
                     "toolAcc": "0", "births": "0", "deaths": "0", "migratedIn": "0", "migratedOut": "0",
                     "incarnated": "0"}
        for i in range(npcs):
            a = "n/%d/%d" % (k, i)
            actors[a] = {"actorId": a, "kind": "person", "status": "active",
                         "capabilities": ["craft", "move", "trade", "transfer", "work"]}
            bodies[a] = {"actorId": a, "x": str(cx), "y": str(cy), "born": "0", "end": "1000000000",
                         "readyTick": "0"}                                   # P3 S3.1
            held = {"coin": int(p["start"]["coin"]), "grain": int(p["start"]["grain"]),
                    "ore": 0, "tools": 1 if i % te == 0 else 0, "wood": 0}
            for res in RES5:
                balances[(a, res)] = {"actorId": a, "resource": res, "qty": str(held[res])}
                totals[res] += held[res]
            vital[a] = {"actorId": a, "fatigue": "0", "hunger": "0", "toolWear": "0"}
            ctl = "external" if a in external else "internal"
            npc_rows[a] = {"actorId": a, "home": org, "controller": ctl,
                           "traits": {n: str(trait_of(scn["seed"], a, n))
                                      for n in ("caution", "diligence", "thrift")}}
            if ctl == "internal":
                minds[a] = {"actorId": a, "thinkAt": "1", "intent": None, "lastOrder": None}
                bd, ad = depth_indep(p, org_held, mk["price"])
                beliefs[(a, org)] = {"actorId": a, "settlementId": org, "x": str(cx), "y": str(cy),
                                     "prices": dict(mk["price"]), "seenAt": "0",
                                     "bidDepth": {r: str(v) for r, v in bd.items()},
                                     "askDepth": {r: str(v) for r, v in ad.items()}}
    eq({k: r for k, r in world.state.rows("settlement")}, settlements, name + ": settlement rows (M2 S3.1)")
    eq({k: r for k, r in world.state.rows("actor")}, actors,
       name + ": actor rows (M1 S3.5; M3 S3 capabilities)")
    eq({k: r for k, r in world.state.rows("body")}, bodies, name + ": body rows (M1 S3.5)")
    eq({tuple(k): r for k, r in world.state.rows("balance")}, balances,
       name + ": balance rows (M1 S3.5; M3 S3 the markets' stock and coin)")
    eq({k: r for k, r in world.state.rows("vital")}, vital, name + ": vital rows with fatigue (M2 S3.3)")
    eq({k: r for k, r in world.state.rows("npc")}, npc_rows, name + ": npc rows (M2 S3.2)")
    eq({k: r for k, r in world.state.rows("market")}, markets, name + ": market rows (M3 S3)")
    eq({k: r for k, r in world.state.rows("population")}, pops, name + ": population rows (M4 S3)")
    eq(len(world.control.t["board"]), 0, name + ": no board row at genesis (M4 S3)")
    eq({k: r for k, r in world.control.rows("mind")}, minds,
       name + ": mind rows with intent and lastOrder null (M2 S3.4, M3 S7.2, S7.5)")
    eq({tuple(k): r for k, r in world.control.rows("belief")}, beliefs,
       name + ": belief rows: one per internal NPC, its home, with the genesis depth (M3 S3, S7.2)")
    eq({k: r for k, r in world.state.rows("ledger")},
       {res: {"resource": res, "genesis": str(totals[res]), "sources": {"craft": "0", "harvest": "0", "transform": "0"},
              "sinks": {"build": "0", "craft": "0", "eat": "0", "experiment": "0", "transform": "0", "wear": "0"}}
        for res in RES5},
       name + ": ledger rows (M1 S3.6; the markets' holdings included; C3 S4.4: transform, experiment)")
    eq(sorted(world.state.t), ["actor", "balance", "body", "cell", "law", "ledger", "market", "npc", "population",
                               "settlement", "site", "vital"], name + ": state tables (M4 S3; C3 S4.5 law)")
    eq(sorted(world.control.t), ["authority", "belief", "board", "clock", "contract", "counters", "decision", "def",
                                 "exp", "finding", "inbox", "invention", "job", "know", "mind", "muse", "order", "org",
                                 "principal", "proposal", "rules"],
       name + ": control tables (M4 S3; P2 S9 adds exp and muse; C1 S3.3 contract; C2 S4.5 org, proposal; C3 S4.5 "
       "def, finding, invention, know)")
    rs = p["research"]
    eq({m_ + "," + k_: r for (m_, k_), r in world.state.rows("law")},
       laws_of(scn["seed"], int(rs["lawPerMille"]), int(rs["lawLossPerMille"]), int(rs["maxLawQty"])),
       name + ": law rows equal the second derivation of C3 S4.2 (expect_g2.laws_of)")
    eq([len(world.control.t[t_]) for t_ in ("def", "finding", "invention", "know")], [0, 0, 0, 0],
       name + ": no knowledge row at genesis (C3 S7)")
    owners = {}
    for pid in sorted(p["principals"], key=lambda k: k.encode()):
        for a in p["principals"][pid]:
            owners.setdefault(a, pid)
    eq({k: r for k, r in world.control.rows("muse")},
       {a: {"actorId": a, "owner": pid, "expSeq": "0", "routine": None, "attention": dict(ATT_DEFAULT)}
        for a, pid in owners.items()},
       name + ": one muse row per external person, owned by the first principal by key bytes (P2 S4.1)")
    eq((len(world.control.t["exp"]), world.control.get("counters", "counters")),
       (0, {"id": "counters", "acceptSeq": "0", "enqueueSeq": "0", "deltaSeq": "0", "incarnations": "0"}),
       name + ": no experience row; counters with incarnations 0 (P2 S5)")
    pdig = sha(b'["params-v1",' + jcs(p) + b']')
    eq(world.control.get("rules", "rules"),
       {"id": "rules", "gen": GEN2, "rules": RULES14, "params": pdig, "canon": "c1", "rng": "r1",
        "effectiveTick": "0"}, name + ": rules row")
    auth = {(pid, a): {"principalId": pid, "actorId": a, "ops": ["cancel", "command"], "fromTick": "0",
                       "untilTick": None, "revision": "0", "grant": None}               # C1 S3.2
            for pid, acts in p["principals"].items() for a in acts}
    eq({tuple(k): r for k, r in world.control.rows("authority")}, auth, name + ": authority rows")
    eq({k: r for k, r in world.control.rows("principal")},
       {pid: {"principalId": pid, "seq": "0"} for pid in p["principals"]}, name + ": principal rows")
    rec = world.commits[0]
    eq((rec["kind"], rec["input"], rec["executed"], rec["deltas"], rec["control"], rec["rules"]),
       ("genesis", {"seed": scn["seed"], "params": p, "gen": GEN2, "rules": RULES14}, [], [], [], RULES14),
       name + ": genesis commit (v2 S4.3 form; mind and belief rows are genesis rows, not listed)")
    return totals


COUNTERFACTUALS = {"pre": {"g2-market-depth"}, "nolearn": {"g2-market-learn"}, "noboard": {"g2-rumour"},
                   "nocommit": {"g2-arbitrage"}}


MIND_SHIFTED = []        # mind orders whose first job was put after T + 1 (P3 S3.3), for the report
CRAFTSELL_CHOSEN = []    # (label, actor, T) of every craftsell choice (P4 S7)
BUYMAT_PAID = []         # (label, actor, payment, spendable at the dry run) of every buymat BUY (P4 S7)


def structure_ok_indep(plan, step):
    """P3 S3.4, typed out: at most one MOVE / WORK / CRAFT a stage; after a stage holding a MOVE, the
    next stage's after >= ticksPerStep."""
    for i, st_ in enumerate(plan):
        if sum(1 for op in st_["ops"] if op["kind"] in ("MOVE", "WORK", "CRAFT", "ASSAY", "EXPERIMENT", "APPLY")) > 1:
            return False
        if i >= 1 and any(op["kind"] == "MOVE" for op in plan[i - 1]["ops"]) and int(st_["after"]) < step:
            return False
    return True


def g2_commit_hook(name, scn, world, log):
    """Per-commit checks on the replayed rows: the M1 S3.6 ledger invariant (coin
    included), no negative balance (markets included), stock caps, toolWear < toolLife,
    hunger <= hungerMax, fatigue >= 0; every price within [priceMin, priceMax] and equal to
    the independent M3 S6 adjustment of the previous commit's prices and stock; every
    belief's seenAt <= T, beliefs held by internal NPCs only, changed only by their own
    think and only for markets in the window; at most one live mind order per NPC and none
    for an external NPC, none beyond the limits (M2 S9); and for every tick: exactly the
    NPCs that M2 S6.1 lets think have thought, each think (order and belief update) equals
    the independent Controller's, and the engine's Controller gives the same on a copy in
    which everything outside the view differs, other NPCs' beliefs and intents included (M3
    S10, depth included); an intent exists only after a trade choice and ends as M3 S7.5
    says; no intent resource is sold anywhere but at its "to"."""
    p = scn["params"]
    lw = {k: int(v) for k, v in p["laws"].items() if k != "growingSeasons"}
    R = lw["sightRadius"]
    caps = {"field": lw["fieldCap"], "woodlot": lw["timberCap"], "mine": lw["oreMin"] + lw["oreSpan"] - 1}
    tpd = int(p["calendar"]["ticksPerDay"])
    mk = p["market"]
    pmin, pmax = int(mk["priceMin"]), int(mk["priceMax"])
    state_names, control_names = tuple(world.state.t), tuple(world.control.t)
    rules_box = [RULES14]
    orgs = ["s/%d" % k for k in range(int(p["settlements"]["count"]))]
    w0 = m.World(scn["seed"], p)
    prev = {"prices": {s: {r: int(mk["price"][r]) for r in TRADE4} for s in orgs},
            "bal": {(a, r): int(row["qty"]) for (a, r), row in w0.state.rows("balance")},
            "pop": {s: {k: v for k, v in row.items() if k != "settlementId"} for s, row in w0.state.rows("population")},
            "boards": {}, "sites": {k: r for k, r in w0.state.rows("site")}}
    persons = sorted((a for a, row in w0.state.rows("actor") if row["kind"] == "person"), key=lambda a: a.encode())
    homes = {a: row["home"] for a, row in w0.state.rows("npc")}
    centre_of = {s: (int(row["x"]), int(row["y"])) for s, row in w0.state.rows("settlement")}
    world_map = {(int(row["x"]), int(row["y"])): row["passable"] is True for _, row in w0.state.rows("cell")}
    pop_start = len(orgs) * int(p["population"]["start"])
    trade_choices = set()        # (actor, resource, from, to, untilTick) of every trade choice
    # ---- Phase 2 M1 (P2 S3-S8, S11), on the replayed rows ------------------------------------
    mu = {k: int(v) for k, v in p["muse"].items()}
    lim_all = {k: int(v) for k, v in p["limits"].items()}
    owners0 = {}
    for pid in sorted(p["principals"], key=lambda k: k.encode()):
        for a in p["principals"][pid]:
            owners0.setdefault(a, pid)
    prev["persons"], prev["homes"] = persons, homes
    prev["muse"] = {k: r for k, r in w0.control.rows("muse")}
    prev["vital"] = {k: r for k, r in w0.state.rows("vital")}
    prev["bodies"] = {k: (int(r["x"]), int(r["y"])) for k, r in w0.state.rows("body")}
    prev["jobs"] = {}
    prev["ready"] = {k: int(r["readyTick"]) for k, r in w0.state.rows("body")}
    by_seq = {}
    routine_fails = {}            # actor -> [failed?] of the routine runs accounted since its config
    buymat_orders = {}            # mind orders made by a buymat choice -> coin at their dry run (P4 S7)
    keep_coin = int(p["keep"]["coin"])
    body_ops = {}                 # (actor, tick) -> body ops done
    move_ticks = {}               # actor -> ticks of its MOVEs

    def pace_checks(label, rec, st, ct, T):
        """P3 S3.2 / S4 on the deltas of tick T, in execution order: a successful stage sets readyTick
        (MOVE T + ticksPerStep, WORK / CRAFT T + 1) and holds at most one body op, done at T >= the
        readyTick before it; a PACE failure is a stage-0 or later stage whose body op met T < readyTick;
        an EXHAUSTED failure found fatigue >= fatigueMax; nobody's fatigue exceeds fatigueMax."""
        ready = dict(prev["ready"])
        fat = {k: int(r["fatigue"]) for k, r in prev["vital"].items()}
        if T % tpd == 0:
            daily = [d for d in world.deltas if d["tick"] == str(T) and d["cause"]["jobId"].startswith("sys/day/")]
            for d in daily:
                for c in d["changes"]:
                    if c["table"] == "vital" and c["after"] is not None:
                        fat[c["key"]] = int(c["after"]["fatigue"])
        for e in rec["executed"]:
            if e["jobId"].startswith("sys/"):
                continue
            j = ct.t["job"][jcs(e["jobId"])][1]
            if j["kind"] != "stage":
                continue
            o = ct.t["order"][jcs(j["orderId"])][1]
            plan = o["plan"] if o["issuer"][0] in ("sys/mind", "sys/routine") else \
                ct.t["inbox"][jcs(o["issuer"])][1]["body"]["plan"]
            a, k = o["actorId"], int(j["stage"])
            if o["orderId"] in buymat_orders:
                if k == 0:                     # the dry run is at stage 0, on the holdings before the job
                    buymat_orders[o["orderId"]] = prev["bal"].get((a, "coin"), 0)
                if e["outcome"] == "ok" and any(op["kind"] == "BUY" for op in plan[k]["ops"]):
                    d_ = by_seq[e["deltaSeq"]]
                    paid = [int(c["before"]["qty"]) - int(c["after"]["qty"]) for c in d_["changes"]
                            if c["table"] == "balance" and c["key"] == [a, "coin"]]
                    spend0 = max(0, buymat_orders[o["orderId"]] - keep_coin)
                    check(sum(paid) <= spend0, "%s: %s's buymat BUY pays %d <= spendable %d at its dry run (P4 S7)"
                          % (label, a, sum(paid), spend0))
                    BUYMAT_PAID.append((label, a, sum(paid), spend0))
            bops = [op for op in plan[k]["ops"] if op["kind"] in ("MOVE", "WORK", "CRAFT", "ASSAY", "EXPERIMENT",
                                                                  "APPLY")]
            check(len(bops) <= 1, label + ": a stage holds at most one body op (P3 S3.4, C3 S6)")
            if e["outcome"] == "ok":
                d = by_seq[e["deltaSeq"]]
                if bops:
                    check(T >= ready.get(a, 0), label + ": a body op runs only at T >= readyTick (P3 S3.2)")
                    want_r = min(T + lw["ticksPerStep"] if bops[0]["kind"] == "MOVE" else T + 1,
                                 m.INT64_MAX)                                # P3 S10: capped
                    after_b = [c["after"] for c in d["changes"] if c["table"] == "body" and c["key"] == a]
                    eq([int(b_["readyTick"]) for b_ in after_b], [want_r],
                       label + ": readyTick = T + ticksPerStep after a MOVE, T + 1 after a WORK, CRAFT, ASSAY, "
                       "EXPERIMENT or APPLY (P3 S3.2, C3 S6)")
                    ready[a] = want_r
                    n_ = body_ops.get((a, T), 0) + 1
                    body_ops[(a, T)] = n_
                    eq(n_ <= 1, True, "%s: %s does at most one body op in tick %d (P3 S9)" % (label, a, T))
                    if bops[0]["kind"] == "MOVE":
                        mt = move_ticks.setdefault(a, [])
                        check(not mt or T - mt[-1] >= lw["ticksPerStep"],
                              "%s: %s's MOVEs are ticksPerStep apart (P3 S9)" % (label, a))
                        mt.append(T)
                else:
                    check(not any(c["table"] == "body" and c["key"] == a and c["before"]["readyTick"] !=
                                  c["after"]["readyTick"] for c in d["changes"]),
                          label + ": a stage without a body op leaves readyTick alone")
                for c in d["changes"]:
                    if c["table"] == "vital" and c["after"] is not None:
                        f0, f1 = int(c["before"]["fatigue"]), int(c["after"]["fatigue"])
                        if f1 > f0:
                            check(f0 < lw["fatigueMax"], label + ": a WORK or CRAFT ran below fatigueMax (P3 S4)")
                        fat[c["key"]] = f1
            elif e["reason"] == "PACE":
                check(bool(bops) and T < ready.get(a, 0),
                      label + ": PACE: the stage's body op came before readyTick (P3 S3.2)")
            elif e["reason"] == "EXHAUSTED":
                works = sum(1 for st_ in plan[k:] for op in st_["ops"]
                            if op["kind"] in ("WORK", "CRAFT", "ASSAY", "EXPERIMENT", "APPLY"))
                check(works >= 1 and fat.get(a, 0) + (works - 1 if k == 0 else 0) >= lw["fatigueMax"],
                      label + ": EXHAUSTED: fatigue (with the dry run's own WORKs) reached fatigueMax (P3 S4)")
        eq({k: int(r["readyTick"]) for _, (k_, r) in st.t["body"].items() for k in [r["actorId"]]
            if k in ready}, {k: v for k, v in ready.items() if jcs(k) in st.t["body"]},
           label + ": readyTick after the tick == the job-by-job derivation")
        check(all(int(r["fatigue"]) <= lw["fatigueMax"] for _, (k_, r) in st.t["vital"].items()),
              label + ": fatigue <= fatigueMax (P3 S4)")

    def cost_indep(plan, i):
        """S6 cost(i), typed out: 1 + ops(i) + (1 if a later stage exists) + (sum of ops + stages at 0)."""
        n = len(plan)
        ops = [len(st_["ops"]) for st_ in plan]
        return 1 + ops[i] + (1 if i < n - 1 else 0) + ((sum(ops) + n) if i == 0 else 0)

    def level_of(item, att):
        k = item["kind"]
        if k == "born":
            return "notify"
        if k == "order":
            lv = att["orderDone"] if item["status"] == "completed" else att["orderFailed"]
            return "notify" if item["routine"] and lv == "wake" else lv        # P3 S6: a routine order never wakes
        if k == "daily":
            return "wake" if int(item["hunger"]) >= int(att["hungerWake"]) else att["daily"]
        if k == "org":
            return {"low": "notify", "notify": "wake", "wake": "wake"}[att["org"]] if item.get("_raise") else att["org"]
        if k == "contract":
            lv = att["contract"]                                                  # C1 S7
            return {"low": "notify", "notify": "wake", "wake": "wake"}[lv] if item["event"] == "offered" else lv
        if k == "research":                                                       # C3 S9
            return {"low": "notify", "notify": "wake", "wake": "wake"}[att["research"]] if item.get("_raise") \
                else att["research"]
        return att["heard"] if k == "heard" else att["routineStopped"]

    def stop_reason(a, r, T, st):
        """P3 S5.2 step 3, in its order (NO_BODY, NO_AUTHORITY, FAILING, MAX_RUNS, EXPIRED, HUNGRY), on
        the rows after the jobs of tick T and with the failures of step 2."""
        act, bod = st.t["actor"].get(jcs(a)), st.t["body"].get(jcs(a))
        if act is None or act[1]["status"] != "active" or bod is None or T >= int(bod[1]["end"]):
            return "NO_BODY"
        owner = ct_box[0].t["muse"][jcs(a)][1]["owner"]
        auth = ct_box[0].t["authority"].get(jcs([owner, a]))
        if auth is None or not authority_indep(auth[1], "command", T + 1):
            return "NO_AUTHORITY"
        if int(r["failures"]) >= int(r["stopAfterFailures"]):
            return "FAILING"
        if int(r["runs"]) >= int(r["maxRuns"]):
            return "MAX_RUNS"
        if T >= int(r["untilTick"]):
            return "EXPIRED"
        vit = st.t["vital"].get(jcs(a))
        if vit is not None and int(vit[1]["hunger"]) >= int(r["stopIfHungerAtLeast"]):
            return "HUNGRY"
        return None

    def ready_of(st, a):
        b = st.t["body"].get(jcs(a))
        return None if b is None else int(b[1]["readyTick"])

    ct_box = [None]

    # ---- Phase 3 M3: an independent research model (C3 S5 - S10), kept from the records -----------------------
    rs_par = {k: int(v) for k, v in p["research"].items()}
    WORTH_ = {"grain": 1, "ore": 3, "tools": 7, "wood": 2}
    laws0 = {(r["method"], r["place"]): r for _, r in w0.state.rows("law")}
    grades0 = {k: r["grade"] for k, r in w0.state.rows("site")}
    fmodel, imodel, dmodel, kmodel = {}, {}, {}, {}       # the finding, invention, def and know rows expected
    def_order = []            # defIds in the order they were made (C3 S15: a use names an earlier definition)
    for (m_, k_), L in laws0.items():                     # C3 S4.2 / S15: the properties of every law
        ins, outs = L["inputs"], L["outputs"]
        check(len(outs) == 1 and not set(outs) & set(ins) and "tools" not in ins
              and sum(WORTH_[r] * int(q) for r, q in outs.items()) <= sum(WORTH_[r] * int(q) for r, q in ins.items())
              and (k_ != "centre" or L["minGrade"] == "0") and 0 <= int(L["minGrade"]) <= 9
              and all(1 <= int(q) <= rs_par["maxLawQty"] for q in ins.values()) and 1 <= len(ins) <= 2
              and list(outs.values())[0] in ("1", "2"),
              "%s: law %s,%s: one output not among the inputs, no tools input, worth kept or lost, a centre needs no "
              "grade (C3 S4.2, S15)" % (name, m_, k_))

    def worth_(bag):
        return sum(WORTH_[r] * int(q) for r, q in bag.items())

    def finding_id_h(m_, k_, X, outs):
        """C3 S7.1: hex24(H("finding", [m, k, X, outputs])) from typed bytes."""
        return sha(b'["finding",' + jcs([m_, k_, X, outs]) + b']')[:24]

    def place_at(st, x, y):
        """C3 S5 typed out: a settlement's centre, else the site's kind and grade, else no place."""
        for _, (k, r) in st.t["settlement"].items():
            if (int(r["x"]), int(r["y"])) == (x, y):
                return ("centre", None)
        site = st.t["site"].get(jcs("%d,%d" % (x, y)))
        return (site[1]["kind"], int(site[1]["grade"])) if site else None

    def outcome_indep(m_, place, grade, X):
        """C3 S6.2 typed out: (outcome, took, short, times, outputs)."""
        L = laws0.get((m_, place))
        act = sorted(r for r in X if L is not None and r in L["inputs"])
        if L is None or not act:
            return "none", [], [], 0, {}
        if place != "centre" and grade < int(L["minGrade"]):
            return "faint", [], [], 0, {}
        if all(int(X.get(r, "0")) >= int(q) for r, q in L["inputs"].items()):
            n = min(int(X[r]) // int(q) for r, q in L["inputs"].items())
            return "complete", [], [], n, {r: str(n * int(q)) for r, q in L["outputs"].items()}
        return "partial", act, [r for r in act if int(X[r]) < int(L["inputs"][r])], 0, {}

    def ritem(event, inv, def_, detail, up=False):
        it = {"kind": "research", "event": event, "invention": inv, "def": def_, "detail": detail}
        if up:
            it["_raise"] = True
        return it

    def alive_at(st, a, at):
        act, bod = st.t["actor"].get(jcs(a)), st.t["body"].get(jcs(a))
        return act is not None and act[1]["status"] == "active" and bod is not None and at < int(bod[1]["end"])

    def op_items(label, a, op, cur, d, st, T):
        """C3 S6.1, S9: the items (and finding rows) of one successful ASSAY / EXPERIMENT / APPLY at cur."""
        out = []
        pl = place_at(st, *cur)
        solo = all(o is op or o["kind"] in ("MOVE", "SAY") for o in d["ops"])   # the delta's holdings are this op's
        net = {}
        for c in d["changes"]:
            if c["table"] == "balance" and c["key"][0] == a:
                net[c["key"][1]] = int(c["after"]["qty"]) - (0 if c["before"] is None else int(c["before"]["qty"]))
        led = {}
        for c in d["changes"]:
            if c["table"] == "ledger":
                for side in ("sources", "sinks"):
                    for f_, v in c["after"][side].items():
                        dv = int(v) - int(c["before"][side][f_])
                        if dv:
                            led[(c["key"], side, f_)] = dv
        if op["kind"] == "ASSAY":
            check(pl is not None and pl[0] in ("field", "mine", "woodlot"), label + ": an ASSAY stands on a site")
            out.append((a, ritem("assayed", None, None, {"x": str(cur[0]), "y": str(cur[1]), "kind": pl[0],
                                                         "grade": str(pl[1])})))
            if solo:
                eq((net, led), ({}, {}), label + ": an ASSAY moves nothing (C3 S6.1)")
        elif op["kind"] == "EXPERIMENT":
            check(pl is not None, label + ": an EXPERIMENT has a place (C3 S5)")
            X = op["inputs"]
            oc, took, short, n, outs = outcome_indep(op["method"], pl[0], pl[1], X)
            fid_ = None
            if oc == "complete":
                fid_ = finding_id_h(op["method"], pl[0], X, outs)
                if (a, fid_) not in fmodel:
                    if sum(1 for (x, _) in fmodel if x == a) < 256:                       # maxFindings
                        fmodel[(a, fid_)] = {"actorId": a, "findingId": fid_, "method": op["method"], "place": pl[0],
                                             "inputs": X, "outputs": outs, "x": str(cur[0]), "y": str(cur[1]),
                                             "tick": str(T)}
                    else:
                        fid_ = None
            out.append((a, ritem("observed", None, None, {
                "method": op["method"], "place": pl[0], "x": str(cur[0]), "y": str(cur[1]), "inputs": X,
                "outcome": oc, "took": took, "short": short, "times": str(n), "outputs": outs, "finding": fid_})))
            if solo:
                eq((net, led), ({r: -int(q) for r, q in X.items()},
                                {(r, "sinks", "experiment"): int(q) for r, q in X.items()}),
                   label + ": an EXPERIMENT consumes its inputs into sinks.experiment, nothing comes out (C3 S6.1, "
                   "S6.2)")
        elif op["kind"] == "APPLY":
            dd = dmodel[op["def"]]
            check((a, op["def"]) in kmodel and pl is not None and pl[0] == dd["place"],
                  label + ": an APPLY of a known definition at its place (C3 S6.1)")
            check(all((m_, dd["place"]) in laws0 and (dd["place"] == "centre"
                                                      or pl[1] >= int(laws0[(m_, dd["place"])]["minGrade"]))
                      for m_ in dd["methods"]), label + ": every method of the definition reacts here (C3 S6.3)")
            want_net = {}
            for r, q in dd["inputs"].items():
                want_net[r] = want_net.get(r, 0) - int(q)
            for r, q in dd["outputs"].items():
                want_net[r] = want_net.get(r, 0) + int(q)
            want_led = {(r, "sinks", "transform"): int(q) for r, q in dd["inputs"].items()}
            want_led.update({(r, "sources", "transform"): int(q) for r, q in dd["outputs"].items()})
            if solo:
                eq((net, led), ({r: v for r, v in want_net.items() if v}, want_led),
                   label + ": an APPLY takes the inputs (sinks.transform) and gives the outputs (sources.transform), "
                   "gross (C3 S6.1)")
        return out

    def review_indep(inv):
        """C3 S8.2 decision table, typed out from the text on the proposer's own rows: (reasons, methods, flat)."""
        a, place = inv["actor"], inv["place"]
        fs = [r for (x, _), r in fmodel.items() if x == a]
        ks = sorted((d_ for (x, d_) in kmodel if x == a), key=lambda x: x.encode())
        reasons = []
        for i, st_ in enumerate(inv["steps"]):
            if st_["kind"] == "method":
                if not any((f["method"], f["place"], f["inputs"], f["outputs"])
                           == (st_["method"], place, st_["inputs"], st_["outputs"]) for f in fs):
                    reasons.append({"code": "NO_EVIDENCE", "step": str(i), "detail": None})
            elif st_["def"] not in ks:
                reasons.append({"code": "UNKNOWN_DEF", "step": str(i), "detail": None})
            elif dmodel[st_["def"]]["place"] != place:
                reasons.append({"code": "PLACE", "step": str(i), "detail": None})
        if reasons:
            return reasons, None, None
        pool = {r: int(q) for r, q in inv["inputs"].items()}
        for i, st_ in enumerate(inv["steps"]):
            if st_["kind"] == "method":
                need, make = st_["inputs"], st_["outputs"]
                mult = 1
            else:
                need, make = dmodel[st_["def"]]["inputs"], dmodel[st_["def"]]["outputs"]
                mult = int(st_["times"])
            for r in sorted(need):
                if pool.get(r, 0) < mult * int(need[r]):
                    return [{"code": "FLOW_SHORT", "step": str(i), "detail": {
                        "resource": r, "need": str(mult * int(need[r])), "have": str(pool.get(r, 0))}}], None, None
            for r, q in need.items():
                pool[r] = pool.get(r, 0) - mult * int(q)
            for r, q in make.items():
                pool[r] = pool.get(r, 0) + mult * int(q)
        left = {r: str(v) for r, v in pool.items() if v}
        if left != inv["outputs"]:
            return [{"code": "FLOW_END", "step": None, "detail": {"left": left}}], None, None
        flat = sum(1 if st_["kind"] == "method" else int(st_["times"]) * int(dmodel[st_["def"]]["flatSteps"])
                   for st_ in inv["steps"])
        methods = sorted({st_["method"] for st_ in inv["steps"] if st_["kind"] == "method"}
                         | {m_ for st_ in inv["steps"] if st_["kind"] == "use" for m_ in dmodel[st_["def"]]["methods"]})
        if flat > 64:                                                                      # maxFlatSteps
            reasons.append({"code": "TOO_COMPLEX", "step": None, "detail": None})
        mine = jcs({"place": place, "inputs": inv["inputs"], "outputs": inv["outputs"], "steps": inv["steps"]})
        for d_ in ks:
            dr = dmodel[d_]
            if jcs({"place": dr["place"], "inputs": dr["inputs"], "outputs": dr["outputs"], "steps": dr["steps"]}) == mine:
                reasons.append({"code": "DUPLICATE", "step": None, "detail": {"def": d_}})
                break
        if len(ks) >= 64:                                                                  # maxKnown
            reasons.append({"code": "LIMIT", "step": None, "detail": None})
        return reasons, methods, flat

    def research_phase_indep(label, st, T):
        """C3 S8.2 at tick T: the reviewing inventions due, (decideTick, inventionId) order."""
        out = []
        due = sorted((r for r in imodel.values() if r["status"] == "reviewing" and int(r["decideTick"]) <= T),
                     key=lambda r: (int(r["decideTick"]), r["inventionId"].encode()))
        for inv in due:
            iid, a = inv["inventionId"], inv["actor"]
            if not alive_at(st, a, T):
                imodel[iid] = dict(inv, status="abandoned")
                continue
            reasons, methods, flat = review_indep(inv)
            if reasons:
                imodel[iid] = dict(inv, status="rejected", reasons=reasons)
                out.append((a, ritem("rejected", iid, None, reasons, True)))
                continue
            d_ = "d/" + iid[2:]
            dmodel[d_] = {"defId": d_, "inventor": a, "nameB64": inv["nameB64"], "place": inv["place"],
                          "inputs": inv["inputs"], "outputs": inv["outputs"], "steps": inv["steps"],
                          "methods": methods, "flatSteps": str(flat), "createdTick": str(T), "invention": iid}
            def_order.append(d_)
            kmodel[(a, d_)] = {"actorId": a, "defId": d_, "tick": str(T), "via": "invented", "contract": None}
            imodel[iid] = dict(inv, status="accepted", **{"def": d_})
            out.append((a, ritem("accepted", iid, d_, None, True)))
        return out

    def research_accept_indep(label, rec, st, inbox, muse_before):
        """C3 S8.1 / S8.4 typed out: the conditions held, the rows made or deleted, the submitted item."""
        body, pid, kind = inbox["body"], inbox["principalId"], inbox["kind"]
        E = int(rec["tickBefore"]) + 1
        a = body["actor"]
        check(a in muse_before and muse_before[a]["owner"] == pid and alive_at(st, a, E),
              label + ": the actor is p's living body (C3 S8.1)")
        out = []
        if kind == "invent":
            iid = "i/" + sha(b'["invention-id",' + jcs([pid, body["key"]]) + b']')[:24]
            check(iid not in imodel, label + ": a new invention id (C3 S7.5)")
            open_ = sum(1 for r in imodel.values() if r["status"] == "reviewing"
                        and (muse_before.get(r["actor"]) or {}).get("owner") == pid and alive_at(st, r["actor"], E))
            check(open_ < 4, label + ": fewer than maxOpenInventions reviewing for p's living bodies (C3 S8.1)")
            decide = E + rs_par["reviewTicks"] + rs_par["reviewPerStep"] * sum(
                1 for st_ in body["steps"] if st_["kind"] == "method")
            imodel[iid] = {"inventionId": iid, "actor": a, "nameB64": body["nameB64"], "place": body["place"],
                           "inputs": body["inputs"], "outputs": body["outputs"], "steps": body["steps"],
                           "openedTick": str(E), "decideTick": str(decide), "status": "reviewing", "reasons": [],
                           "def": None}
            out.append((a, ritem("submitted", iid, None, {"decideTick": str(decide)})))
        elif body["def"] is not None:
            check((a, body["def"]) in kmodel, label + ": forget-v1 names a know row of the actor (C3 S8.4)")
            kmodel.pop((a, body["def"]), None)
        else:
            check((a, body["finding"]) in fmodel, label + ": forget-v1 names a finding row of the actor (C3 S8.4)")
            fmodel.pop((a, body["finding"]), None)
        cnt = [it for it in rec["control"] if it["table"] == "counters"][0]
        eq({k: int(v) - int(cnt["before"][k]) for k, v in cnt["after"].items() if k != "id"},
           {k: int(k == "acceptSeq") for k in cnt["after"] if k != "id"},
           label + ": invent-v1 / forget-v1 draw acceptSeq only (C3 S8.1: as C2 S5.1)")
        check({it["table"] for it in rec["control"]} <= {"counters", "exp", "finding", "inbox", "invention", "know",
                                                         "muse", "principal"},
              label + ": a research envelope makes no order and no job (C3 S8.1)")
        return out

    def research_props(label, rec, st, ct):
        """C3 S15 after every commit, and the models' rows against the replayed ones."""
        eq({(r["actorId"], r["findingId"]): r for _, (k, r) in ct.t["finding"].items()}, fmodel,
           label + ": every finding row equals the independent model's (C3 S6.2, S7.1, S8.4)")
        eq({r["inventionId"]: r for _, (k, r) in ct.t["invention"].items()}, imodel,
           label + ": every invention row equals the independent model's (C3 S7.2, S8.1, S8.2)")
        eq({r["defId"]: r for _, (k, r) in ct.t["def"].items()}, dmodel,
           label + ": every def row equals the independent model's (C3 S7.3, S8.2)")
        eq({(r["actorId"], r["defId"]): r for _, (k, r) in ct.t["know"].items()}, kmodel,
           label + ": every know row equals the independent model's (C3 S7.4, S8.2, S8.4, S10)")
        eq({(r["method"], r["place"]): r for _, (k, r) in st.t["law"].items()}, laws0,
           label + ": law rows never change after genesis (C3 S15)")
        eq({k: r["grade"] for _, (k, r) in st.t["site"].items()}, grades0,
           label + ": site grades never change after genesis (C3 S15)")
        for d_, dr in dmodel.items():
            check(worth_(dr["outputs"]) <= worth_(dr["inputs"]) and int(dr["flatSteps"]) <= 64
                  and all((m_, dr["place"]) in laws0 for m_ in dr["methods"]),
                  label + ": a definition keeps or loses worth, has at most maxFlatSteps and a law for every method "
                  "at its place (C3 S15)")
            check(all(st_["kind"] == "method" or (st_["def"] in dmodel and def_order.index(st_["def"]) < def_order.index(d_))
                      for st_ in dr["steps"]), label + ": a use names an earlier definition: no cycle (C3 S15)")
        per_k, per_f = {}, {}
        for (a, d_) in kmodel:
            per_k[a] = per_k.get(a, 0) + 1
            check(d_ in dmodel, label + ": a know row names an existing definition (C3 S15)")
        for (a, f_) in fmodel:
            per_f[a] = per_f.get(a, 0) + 1
        check(all(v <= 64 for v in per_k.values()) and all(v <= 256 for v in per_f.values()),
              label + ": at most maxKnown know rows and maxFindings finding rows per body (C3 S15)")

    # ---- Phase 3 M1: an independent contract model (C1 S4, S5, S7), kept from the records -----------
    co_lim = {k: int(v) for k, v in p["contract"].items()}
    cmodel = {}               # cid -> the contract row this model expects
    grants = {}               # (principal, actor) -> the authority row a grant made
    seen_states = {}          # (cid, term) -> the states the term has had
    FINAL = {"deposit": {"done"}, "deliver": {"delivered", "breached", "void"}, "pay": {"paid", "void"},
             "grant": {"ended", "revoked", "void"}, "teach": {"taught", "void"}}
    STEPS = {"deposit": {("open", "done")},
             "deliver": {("open", "delivered"), ("open", "breached"), ("open", "void")},
             "pay": {("open", "paid"), ("open", "void")},
             "grant": {("open", "granted"), ("open", "void"), ("open", "revoked"), ("granted", "ended"),
                       ("granted", "revoked")},
             "teach": {("open", "taught"), ("open", "void")}}                    # C3 S10

    def cid_of(pid, key):
        return "c/" + sha(b'["contract-id",' + jcs([pid, key]) + b']')[:24]

    def citem(cid, event, term, detail):
        return {"kind": "contract", "contract": cid, "event": event, "term": term, "detail": detail}

    def contract_accept_indep(label, rec, st, inbox, muse_before):
        """C1 S4.1 - S4.6 on an accept commit, typed out: the conditions held, the row it makes or
        rewrites, and the items it writes (offered / accepted)."""
        body, pid, kind = inbox["body"], inbox["principalId"], inbox["kind"]
        E = int(rec["tickBefore"]) + 1
        a = body["actor"]
        out = []
        mrow = muse_before.get(a)
        act, bod = st.t["actor"].get(jcs(a)), st.t["body"].get(jcs(a))
        check(mrow is not None and mrow["owner"] == pid and act is not None and act[1]["status"] == "active"
              and bod is not None and E < int(bod[1]["end"]),
              label + ": the actor is p's own living body (C1 S4.1 step 3)")
        if kind in ("contract", "accept"):
            def mine(actors):
                return any((muse_before.get(x) or {}).get("owner") == pid for x in actors)
            live = sum(1 for c in cmodel.values() if (c["status"] == "offered" and mine(c["accepted"]))
                       or (c["status"] == "active" and mine(c["parties"])))           # C1 S12
            check(live < co_lim["maxLivePerPrincipal"], label + ": p's live contracts below maxLivePerPrincipal")
        if kind == "contract":
            cid = cid_of(pid, body["key"])
            check(cid not in cmodel, label + ": a new contract id (C1 S4.2)")
            for x in body["parties"]:
                xa, xb = st.t["actor"].get(jcs(x)), st.t["body"].get(jcs(x))
                check((x in omodel and omodel[x]["status"] == "active") or (
                    x in muse_before and xa is not None and xa[1]["kind"] == "person"
                    and xa[1]["status"] == "active" and xb is not None),
                      label + ": every party is an active person with a muse row and a body, or an active org (C2 S8)")
            check(all(tm["from"] in muse_before and tm["to"] in muse_before for tm in body["terms"]
                      if tm["kind"] in ("grant", "teach")), label + ": a grant or a teach names bodies (C2 S8.3, C3 S10)")
            row = {"contractId": cid, "proposer": a, "parties": list(body["parties"]), "terms": body["terms"],
                   "acceptBy": body["acceptBy"], "status": "offered", "reason": None, "accepted": [a],
                   "activeTick": None, "endTick": None, "termState": ["open"] * len(body["terms"]), "lots": [],
                   "fulfil": [], "withdraw": []}
            text = {"proposer": a, "parties": body["parties"], "acceptBy": body["acceptBy"], "terms": body["terms"]}
            out += [(b, citem(cid, "offered", None, text)) for b in write_list(body["parties"], a)]     # C3 S12
        else:
            cid = body["contract"]
            check(cid in cmodel, label + ": the contract exists")
            row = dict(cmodel[cid])
            if kind == "accept":
                check(row["status"] == "offered" and E <= int(row["acceptBy"]) and a in row["parties"]
                      and a not in row["accepted"], label + ": accept-v1 conditions (C1 S4.3)")
                row["accepted"] = sorted(row["accepted"] + [a], key=lambda x: x.encode())
                out += [(b, citem(cid, "accepted", None, a)) for b in write_list(row["parties"])]
            elif kind == "fulfil":
                i = int(body["term"])
                tm = row["terms"][i]
                check(row["status"] == "active" and tm["kind"] == "deliver" and tm["party"] == a
                      and row["termState"][i] == "open" and body["term"] not in row["fulfil"],
                      label + ": fulfil-v1 conditions (C1 S4.4)")
                row["fulfil"] = sorted(row["fulfil"] + [body["term"]], key=int)
            elif kind == "revoke":
                i = int(body["term"])
                tm = row["terms"][i]
                check(row["status"] == "active" and tm["kind"] == "grant" and tm["from"] == a
                      and row["termState"][i] in ("open", "granted"), label + ": revoke-v1 conditions (C1b S4)")
                # C1b S4: in this commit: a granted term's authority row goes; the term is revoked; every party
                # is told at the acceptance tick
                key = (muse_before[tm["to"]]["owner"], tm["from"])
                if row["termState"][i] == "granted":
                    check(key in grants, label + ": the granted term's row exists")
                    grants.pop(key, None)
                gone = [it for it in rec["control"] if it["table"] == "authority"]
                eq([(tuple(it["key"]), it["after"]) for it in gone],
                   [(key, None)] if row["termState"][i] == "granted" else [],
                   label + ": the revocation deletes the grant's authority row in its acceptance commit (C1b S4)")
                row["termState"] = list(row["termState"])
                row["termState"][i] = "revoked"
                out += [(b, citem(cid, "revoked", body["term"], None)) for b in write_list(row["parties"])]
            else:
                check(row["status"] in ("offered", "active") and a in row["parties"] and a not in row["withdraw"],
                      label + ": withdraw-v1 conditions (C1 S4.6)")
                row["withdraw"] = sorted(row["withdraw"] + [a], key=lambda x: x.encode())
        cmodel[cid] = row
        cnt = [it for it in rec["control"] if it["table"] == "counters"][0]
        eq({k: int(v) - int(cnt["before"][k]) for k, v in cnt["after"].items() if k != "id"},
           {k: int(k == "acceptSeq") for k in cnt["after"] if k != "id"},
           label + ": a contract envelope draws acceptSeq only (C1 S4.1 step 5: no job, no enqueueSeq)")
        tables = sorted({it["table"] for it in rec["control"]})
        check(set(tables) <= {"authority", "contract", "counters", "exp", "inbox", "muse", "principal"}
              and ("authority" not in tables or kind == "revoke"),
              label + ": a contract envelope makes no order and no job (C1 S4.1 step 5): " + str(tables))
        return out

    def contract_phase_indep(label, rec, st, ct, T, muse_before):
        """C1 S5 at tick T, typed out on the rows before the phase (the state after the commit with the
        contract deltas undone; the authority rows of the grants from this model): every live contract
        in contractId byte order, its delta, its control row and its items."""
        out = []
        cds = [d for d in world.deltas if d["tick"] == str(T) and d["cause"]["jobId"].startswith("sys/contract/")]
        ods = [d for d in world.deltas if d["tick"] == str(T) and d["cause"]["jobId"].startswith("sys/org/")]
        bal = {(r["actorId"], r["resource"]): int(r["qty"]) for _, (k, r) in st.t["balance"].items()}
        actors = {r["actorId"]: r for _, (k, r) in st.t["actor"].items()}
        for d in reversed(cds + ods):                       # C2 S3: the org phase follows the contract phase
            for c in d["changes"]:
                if c["table"] == "balance":
                    key = tuple(c["key"])
                    if c["before"] is None:
                        bal.pop(key, None)
                    else:
                        bal[key] = int(c["before"]["qty"])
                elif c["table"] == "actor":
                    if c["before"] is None:
                        actors.pop(c["key"], None)
                    else:
                        actors[c["key"]] = c["before"]
        auth = {tuple(k): r for _, (k, r) in ct.t["authority"].items() if r.get("grant") is None}
        auth.update(grants)
        owner = {a: r["owner"] for a, r in muse_before.items()}
        bodies = {r["actorId"]: r for _, (k, r) in st.t["body"].items()}
        n_exec = str(len(rec["executed"]))
        made = []
        for cid in sorted((c for c, r in cmodel.items() if r["status"] in ("offered", "active")),
                          key=lambda x: x.encode()):
            c = dict(cmodel[cid])
            c["termState"] = list(c["termState"])
            c["lots"] = [dict(x) for x in c["lots"]]
            terms, k_ = c["terms"], "k/" + cid[2:]
            wb, wa = dict(bal), dict(actors)

            def everyone(event, term, detail):
                out.extend((b, citem(cid, event, term, detail)) for b in write_list(c["parties"]))     # C3 S12

            def move(frm, to, r, q):
                wb[(frm, r)] = wb.get((frm, r), 0) - q
                wb[(to, r)] = wb.get((to, r), 0) + q

            def pay(j):
                tm = terms[j]
                r, q = tm["resource"], int(tm["qty"])
                pool = sum(int(x["qty"]) for x in c["lots"] if x["resource"] == r)
                to_st = wa.get(tm["to"], {}).get("status")
                if pool < q or not (to_st == "active" or (tm["to"] in omodel and to_st == "dissolved")):
                    c["termState"][j] = "void"
                    everyone("void", str(j), None)
                    return
                left = q
                for x in c["lots"]:
                    if x["resource"] == r and left:
                        use = min(left, int(x["qty"]))
                        x["qty"] = str(int(x["qty"]) - use)
                        left -= use
                move(k_, tm["to"], r, q)
                c["termState"][j] = "paid"
                everyone("paid", str(j), {"to": tm["to"], "resource": r, "qty": tm["qty"]})

            ended = False
            if c["status"] == "offered":
                if c["withdraw"]:
                    c.update(status="withdrawn", endTick=str(T))
                    everyone("withdrawn", None, None)
                    ended = True
                elif sorted(c["accepted"]) == sorted(c["parties"]):
                    why = None
                    for x in c["parties"]:
                        if x in omodel:
                            if omodel[x]["status"] != "active":                     # C2 S8
                                why = NA
                        elif not (wa.get(x, {}).get("kind") == "person" and wa[x]["status"] == "active"
                                  and x in bodies and T < int(bodies[x]["end"])):
                            why = NA
                    if why is None and any(tm["kind"] == "grant" and (owner[tm["to"]], tm["from"]) in auth
                                           for tm in terms):
                        why = NA
                    if why is None and not all(
                            (tm["from"], tm["def"]) in kmodel and (tm["spec"] is None or tm["spec"] == {
                                k_: dmodel[tm["def"]][k_] for k_ in ("place", "inputs", "outputs")})
                            for tm in terms if tm["kind"] == "teach"):
                        why = NA                                       # C3 S10: the teach check after a.2.2
                    if why is None:
                        wa[k_] = {"actorId": k_, "capabilities": [], "kind": "escrow", "status": "active"}
                        for r in RES5:
                            wb[(k_, r)] = 0
                        lots = []
                        for i, tm in enumerate(terms):
                            if tm["kind"] == "deposit":
                                if wb.get((tm["party"], tm["resource"]), 0) < int(tm["qty"]):
                                    why = INS
                                    break
                                move(tm["party"], k_, tm["resource"], int(tm["qty"]))
                                lots.append({"term": str(i), "party": tm["party"], "resource": tm["resource"],
                                             "qty": tm["qty"]})
                    if why is not None:
                        wb, wa = dict(bal), dict(actors)
                        c.update(status="failed", reason=why, endTick=str(T))
                        everyone("failed", None, why)
                        ended = True
                    else:
                        c.update(status="active", activeTick=str(T), lots=lots)
                        for i, tm in enumerate(terms):
                            if tm["kind"] == "deposit":
                                c["termState"][i] = "done"
                        everyone("activated", None, None)
                elif T > int(c["acceptBy"]):
                    c.update(status="expired", endTick=str(T))
                    everyone("expired", None, None)
                    ended = True
                else:
                    ended = True                    # still offered: nothing happens
            if not ended:
                A = int(c["activeTick"])
                mutual = sorted(c["withdraw"]) == sorted(c["parties"])
                if mutual:                                                                    # b
                    c["fulfil"] = []                                                    # C1 S12
                    for i, tm in enumerate(terms):
                        st_ = c["termState"][i]
                        if tm["kind"] in ("deliver", "pay", "teach") and st_ == "open":            # C3 S10
                            c["termState"][i] = "void"
                            everyone("void", str(i), None)
                        elif tm["kind"] == "grant" and st_ == "granted":
                            auth.pop((owner[tm["to"]], tm["from"]), None)
                            grants.pop((owner[tm["to"]], tm["from"]), None)
                            c["termState"][i] = "ended"
                            everyone("ended", str(i), None)
                        elif tm["kind"] == "grant" and st_ == "open":
                            c["termState"][i] = "void"
                            everyone("void", str(i), None)
                else:
                    for f in sorted(c["fulfil"], key=int):                                    # c
                        i = int(f)
                        tm = terms[i]
                        if c["termState"][i] != "open":
                            continue
                        if wb.get((tm["party"], tm["resource"]), 0) >= int(tm["qty"]):
                            move(tm["party"], k_, tm["resource"], int(tm["qty"]))
                            c["lots"].append({"term": f, "party": tm["party"], "resource": tm["resource"],
                                              "qty": tm["qty"]})
                            c["termState"][i] = "delivered"
                            everyone("delivered", f, None)
                            for j, pj in enumerate(terms):
                                if pj["kind"] == "pay" and pj["onDelivery"] == f and c["termState"][j] == "open":
                                    pay(j)
                            for j, pj in enumerate(terms):                         # C1b S3.2 c
                                if pj["kind"] == "pay" and pj["onBreach"] == f and c["termState"][j] == "open":
                                    c["termState"][j] = "void"
                                    everyone("void", str(j), None)
                        else:
                            out.extend((b, citem(cid, "fulfilFailed", f, None)) for b in recipients(tm["party"]))
                    c["fulfil"] = []
                    for j, pj in enumerate(terms):                         # d: dated pays and teaches (C3 S10)
                        if (pj["kind"] == "pay" and pj["onDelivery"] is None and pj["onBreach"] is None
                                and c["termState"][j] == "open" and A + int(pj["after"]) == T):
                            pay(j)
                        elif pj["kind"] == "teach" and c["termState"][j] == "open" and A + int(pj["after"]) == T:
                            def alive(x):
                                return (wa.get(x, {}).get("status") == "active" and x in bodies
                                        and T < int(bodies[x]["end"]))
                            if not (alive(pj["from"]) and alive(pj["to"])):
                                c["termState"][j] = "void"
                                everyone("void", str(j), None)
                                continue
                            if (pj["to"], pj["def"]) not in kmodel:
                                if sum(1 for (x, _) in kmodel if x == pj["to"]) >= 64:      # maxKnown
                                    c["termState"][j] = "void"
                                    everyone("void", str(j), None)
                                    continue
                                kmodel[(pj["to"], pj["def"])] = {"actorId": pj["to"], "defId": pj["def"],
                                                                 "tick": str(T), "via": "taught", "contract": cid}
                            c["termState"][j] = "taught"
                            everyone("taught", str(j), {"def": pj["def"], "to": pj["to"]})
                    for i, tm in enumerate(terms):                                            # e
                        if tm["kind"] == "deliver" and c["termState"][i] == "open" and A + int(tm["within"]) == T:
                            c["termState"][i] = "breached"
                            everyone("breached", str(i), None)
                            for j, pj in enumerate(terms):
                                if pj["kind"] == "pay" and pj["onDelivery"] == str(i) and c["termState"][j] == "open":
                                    c["termState"][j] = "void"
                                    everyone("void", str(j), None)
                            for j, pj in enumerate(terms):                         # C1b S3.2 e
                                if pj["kind"] == "pay" and pj["onBreach"] == str(i) and c["termState"][j] == "open":
                                    pay(j)
                    for i, tm in enumerate(terms):                                            # f
                        if tm["kind"] != "grant":
                            continue
                        key = (owner[tm["to"]], tm["from"])
                        st_ = c["termState"][i]
                        if st_ == "open" and A + int(tm["after"]) == T:
                            if key in auth:
                                c["termState"][i] = "void"
                                everyone("void", str(i), None)
                            else:
                                row = {"principalId": key[0], "actorId": key[1], "ops": tm["ops"],
                                       "fromTick": str(T + 1), "untilTick": str(A + int(tm["until"])),
                                       "revision": "0", "grant": {"contract": cid, "term": str(i)}}
                                auth[key] = grants[key] = row
                                c["termState"][i] = "granted"
                                everyone("granted", str(i), None)
                        elif st_ == "granted" and A + int(tm["until"]) == T:
                            auth.pop(key, None)
                            grants.pop(key, None)
                            c["termState"][i] = "ended"
                            everyone("ended", str(i), None)
                if all(x not in ("open", "granted") for x in c["termState"]):                # g
                    back = {}
                    for x in c["lots"]:
                        if int(x["qty"]) > 0:
                            move(k_, x["party"], x["resource"], int(x["qty"]))
                            back.setdefault(x["party"], {})
                            back[x["party"]][x["resource"]] = back[x["party"]].get(x["resource"], 0) + int(x["qty"])
                            x["qty"] = "0"
                    wa[k_] = dict(wa[k_], status="closed")
                    for x in c["parties"]:
                        for r, q in back.get(x, {}).items():
                            out.extend((b, citem(cid, "refunded", None, {"resource": r, "qty": str(q)}))
                                       for b in recipients(x))
                    if mutual:
                        c.update(status="cancelled", endTick=str(T))
                        everyone("cancelled", None, None)
                    else:
                        why = "BREACHED" if "breached" in c["termState"] else None
                        c.update(status="completed", reason=why, endTick=str(T))
                        everyone("completed", None, why)
            # the delta this contract makes: the rows it changed, before and after
            ch = []
            for key in set(bal) | set(wb):
                if bal.get(key) != wb.get(key):
                    ch.append(("balance", jcs(list(key)), list(key),
                               None if key not in bal else {"actorId": key[0], "resource": key[1], "qty": str(bal[key])},
                               {"actorId": key[0], "resource": key[1], "qty": str(wb[key])}))
            for key in set(actors) | set(wa):
                if actors.get(key) != wa.get(key):
                    ch.append(("actor", jcs(key), key, actors.get(key), wa.get(key)))
            if ch:
                ch.sort(key=lambda t_: (t_[0].encode(), t_[1]))
                made.append({"tick": str(T), "execIndex": n_exec, "class": "V",
                             "cause": {"jobId": "sys/contract/" + cid, "orderId": None, "stage": None},
                             "ops": [], "rng": [],
                             "changes": [{"table": t_[0], "key": t_[2], "before": t_[3], "after": t_[4]} for t_ in ch]})
            bal, actors = wb, wa
            cmodel[cid] = c
        eq([{k: v for k, v in d.items() if k not in ("deltaSeq", "rules")} for d in cds], made,
           label + ": the contract deltas, one per contract that changed the state, typed out (C1 S5, S5.2)")
        n_job = len(rec["deltas"]) - len(cds) - len(ods)
        eq(rec["deltas"][n_job:], [sha(b'["delta-v2",' + jcs(d) + b']') for d in cds + ods],
           label + ": the contract deltas, then the org deltas, close the commit's delta list (C1 S5, C2 S6)")
        eq(n_job, sum(1 for e in rec["executed"] if e["deltaSeq"] is not None),
           label + ": the executed list names the job deltas only (C1 S5, C2 S6: not the contract or org deltas)")
        return out, bal, actors, ods

    def contract_props(label, rec, st, ct):
        """C1 S10 on the rows after every commit, and the model's rows against the replayed ones."""
        rows = {r["contractId"]: r for _, (k, r) in ct.t["contract"].items()}
        eq(rows, cmodel, label + ": every contract row equals the independent model's (C1 S3.3 - S5)")
        gr = {(r["principalId"], r["actorId"]): r for _, (k, r) in ct.t["authority"].items()
              if r.get("grant") is not None}
        eq(gr, grants, label + ": the grant authority rows equal the model's (C1 S5.3 f)")
        bal = {(r["actorId"], r["resource"]): int(r["qty"]) for _, (k, r) in st.t["balance"].items()}
        want_g = {}
        for cid, c in rows.items():
            k_ = "k/" + cid[2:]
            act = st.t["actor"].get(jcs(k_))
            held = {r: bal.get((k_, r), 0) for r in RES5}
            lots = {r: sum(int(x["qty"]) for x in c["lots"] if x["resource"] == r) for r in RES5}
            eq(held, lots, label + ": the escrow holds the sum of the lots, per resource (C1 S10)")
            if c["status"] == "active":
                check(act is not None and act[1]["status"] == "active" and act[1]["kind"] == "escrow",
                      label + ": an active contract has an active escrow")
            elif act is not None:
                eq((act[1]["status"], set(held.values())), ("closed", {0}),
                   label + ": an ended contract's escrow is closed and holds nothing (C1 S10)")
            for i, tm in enumerate(c["terms"]):
                stt = c["termState"][i]
                hist = seen_states.setdefault((cid, i), ["open"])
                if stt != hist[-1]:
                    check((hist[-1], stt) in STEPS[tm["kind"]] and hist[-1] not in FINAL[tm["kind"]],
                          "%s: term %d of %s moves %s -> %s once (C1 S5.1, S10)" % (label, i, cid, hist[-1], stt))
                    hist.append(stt)
                if stt == "granted":
                    A = int(c["activeTick"])
                    want_g[(muse_owner(ct, tm["to"]), tm["from"])] = {
                        "principalId": muse_owner(ct, tm["to"]), "actorId": tm["from"], "ops": tm["ops"],
                        "fromTick": str(A + int(tm["after"]) + 1), "untilTick": str(A + int(tm["until"])),
                        "revision": "0", "grant": {"contract": cid, "term": str(i)}}
        eq(gr, want_g, label + ": grant rows one-to-one with granted terms, ticks from the term (C1 S10)")
        for d in world.deltas:
            if d["tick"] == rec["tickAfter"] and rec["kind"] == "tick" and d["cause"]["jobId"].startswith("sys/contract/"):
                net = {}
                for c_ in d["changes"]:
                    check(c_["table"] in ("actor", "balance"), label + ": a contract delta changes actors and balances")
                    if c_["table"] == "balance":
                        b0 = 0 if c_["before"] is None else int(c_["before"]["qty"])
                        net[c_["key"][1]] = net.get(c_["key"][1], 0) + int(c_["after"]["qty"]) - b0
                eq({r: v for r, v in net.items() if v}, {}, label + ": a contract delta neither makes nor destroys (C1 S10)")

    # ---- Phase 3 M2: an independent organisation model (C2 S5 - S8), kept from the records ------------------
    omodel = {}               # orgId -> the org row this model expects
    pmodel = {}               # proposalId -> the proposal row this model expects
    p_hist = {}               # proposalId -> the statuses it has had
    dissolved_treasury = {}   # orgId -> its treasury when it was dissolved (C2 S11)
    UP = {"low": "notify", "notify": "wake", "wake": "wake"}

    def org_id_h(pid, key):
        return "g/" + sha(b'["org-id",' + jcs([pid, key]) + b']')[:24]

    def prop_id_h(pid, key):
        return "q/" + sha(b'["proposal-id",' + jcs([pid, key]) + b']')[:24]

    def oitem(oid, event, prop, detail, up=False):
        it = {"kind": "org", "org": oid, "event": event, "proposal": prop, "detail": detail}
        if up:
            it["_raise"] = True
        return it

    def recipients(x):
        """C2 S8.3: an organisation party's items go to its members' bodies, members order."""
        return [m_["actor"] for m_ in omodel[x]["members"]] if x in omodel else [x]

    def write_list(parties, proposer=None):
        """C3 S12, typed out: parties in order, a body itself, an organisation its members of the moment; a body
        already listed is not added again.  For offered: the parties but the proposer, then the proposer's body out."""
        lst = []
        for x in parties:
            if x == proposer:
                continue
            for b in recipients(x):
                if b not in lst:
                    lst.append(b)
        return [b for b in lst if proposer is None or proposer in omodel or b != proposer]

    def mem(org):
        return [m_["actor"] for m_ in org["members"]]

    def to_members(org, event, prop, detail):
        return [(b, oitem(org["orgId"], event, prop, detail)) for b in mem(org)]

    def without(org, a):
        rest = [m_ for m_ in org["members"] if m_["actor"] != a]
        head = org["head"]
        if head == a:
            head = rest[0]["actor"] if rest else None
        return dict(org, members=rest, head=head)

    def verdict(org, q):
        """C2 S6.3 by the votes of the present members."""
        ms = mem(org)
        yes = len([a for a in ms if q["votes"].get(a) == "yes"])
        no = len([a for a in ms if q["votes"].get(a) == "no"])
        if org["charter"]["decision"] == "head":
            v = q["votes"].get(org["head"]) if org["head"] in ms else None
            return {"yes": "passed", "no": "rejected"}.get(v)
        if 2 * yes > len(ms):
            return "passed"
        return "rejected" if ms and 2 * no >= len(ms) else None

    def judge(org, q, at):
        out = []
        v = verdict(org, q)
        if v == "passed":
            q = dict(q, status="passed", passedTick=str(at))
            out += to_members(org, "passed", q["proposalId"], None)
        elif v == "rejected":
            q = dict(q, status="rejected", reason="VOTED_DOWN")
            out += to_members(org, "rejected", q["proposalId"], "VOTED_DOWN")
        pmodel[q["proposalId"]] = q
        return out

    def memberships(pid, muse_before):
        return len([o for o in omodel.values() if o["status"] in ("founding", "active")
                    and any((muse_before.get(a) or {}).get("owner") == pid for a in mem(o))])

    def org_accept_indep(label, rec, st, inbox, muse_before):
        """C2 S5, typed out: the conditions held, the rows made or rewritten, the items in order."""
        body, pid, kind = inbox["body"], inbox["principalId"], inbox["kind"]
        t = int(rec["tickBefore"])
        E = t + 1
        a = body["actor"]
        act, bod = st.t["actor"].get(jcs(a)), st.t["body"].get(jcs(a))
        check(a in muse_before and muse_before[a]["owner"] == pid and act is not None and act[1]["status"] == "active"
              and bod is not None and E < int(bod[1]["end"]), label + ": the actor is p's living body (C2 S5.1)")
        out = []
        if kind == "org-found":
            oid = org_id_h(pid, body["key"])
            check(oid not in omodel and memberships(pid, muse_before) < 4, label + ": a new org within 4 memberships")
            omodel[oid] = {"orgId": oid, "nameB64": body["nameB64"], "founder": a, "status": "founding",
                           "charter": body["charter"], "head": a, "members": [{"actor": a, "joinedTick": str(E)}],
                           "invited": [], "wages": [], "wageSeq": "0", "createdTick": None, "endTick": None}
            out.append((a, oitem(oid, "founded", None, None)))
        elif kind == "org-propose":
            org = omodel[body["org"]]
            act_ = body["action"]
            check(org["status"] == "active" and a in mem(org), label + ": a member of an active org proposes")
            if act_["kind"] in ("pay", "wage"):
                pr = st.t["actor"].get(jcs(act_["to"]))
                check((pr is not None and pr[1]["kind"] == "person") or act_["to"] in omodel,
                      label + ": the payee is a person or an organisation (C2 S12)")
            if act_["kind"] == "admit":
                check(act_["actor"] in muse_before and act_["actor"] not in mem(org)
                      and act_["actor"] not in org["invited"], label + ": admit a body not in, not invited")
            if act_["kind"] in ("expel", "head"):
                check(act_["actor"] in mem(org), label + ": expel / head a member")
            if act_["kind"] == "stopWage":
                check(act_["wageId"] in [w["wageId"] for w in org["wages"]], label + ": stop an existing wage")
            check(len([q for q in pmodel.values() if q["org"] == org["orgId"] and q["status"] in ("open", "passed")]) < 16,
                  label + ": fewer than orgMaxOpenProposals open or passed")
            qid_ = prop_id_h(pid, body["key"])
            q = {"proposalId": qid_, "org": org["orgId"], "proposer": a, "action": act_, "openedTick": str(E),
                 "closeTick": str(E + int(org["charter"]["votingTicks"])), "status": "open", "reason": None,
                 "votes": {a: "yes"}, "passedTick": None}
            maj = org["charter"]["decision"] == "majority"
            out += [(b, oitem(org["orgId"], "proposed", qid_, act_, up=maj and b != a)) for b in mem(org)]
            out += judge(org, q, E)
        elif kind == "org-vote":
            q = pmodel[body["proposal"]]
            org = omodel[q["org"]]
            check(q["status"] == "open" and a in mem(org) and a not in q["votes"], label + ": a member's first vote")
            votes = dict(q["votes"])
            votes[a] = body["vote"]
            q = dict(q, votes={k_: votes[k_] for k_ in sorted(votes, key=lambda x: x.encode())})
            out += to_members(org, "voted", q["proposalId"], {"actor": a, "vote": body["vote"]})
            out += judge(org, q, E)
        else:
            org = omodel[body["org"]]
            oid = org["orgId"]
            if kind == "org-join":
                check(org["status"] == "active" and a in org["invited"] and len(org["members"]) < 16
                      and memberships(pid, muse_before) < 4, label + ": an invited body joins (C2 S5.5)")
                org = dict(org, invited=[x for x in org["invited"] if x != a],
                           members=org["members"] + [{"actor": a, "joinedTick": str(E)}])
                out += to_members(org, "joined", None, {"actor": a})
            elif kind == "org-leave":
                check(org["status"] in ("founding", "active") and a in mem(org), label + ": a member leaves")
                org = without(org, a)
                out += [(b, oitem(oid, "left", None, {"actor": a, "reason": "LEFT"})) for b in mem(org) + [a]]
            else:
                check(a in org["invited"], label + ": an invited body declines")
                org = dict(org, invited=[x for x in org["invited"] if x != a])
                out += to_members(org, "declined", None, {"actor": a})
            omodel[oid] = org
        tables = {it["table"] for it in rec["control"]}
        check(tables <= {"counters", "exp", "inbox", "muse", "org", "principal", "proposal"},
              label + ": an org envelope makes no order, no job, no state (C2 S5.1): " + str(sorted(tables)))
        cnt = [it for it in rec["control"] if it["table"] == "counters"][0]
        eq({k: int(v) - int(cnt["before"][k]) for k, v in cnt["after"].items() if k != "id"},
           {k: int(k == "acceptSeq") for k in cnt["after"] if k != "id"},
           label + ": an org envelope draws acceptSeq only (C2 S5.1)")
        return out

    def org_phase_indep(label, rec, st, ct, T, muse_before, bal, actors, ods):
        """C2 S6 at tick T, typed out on the rows after the contract phase: founding orgs, then active ones,
        orgId byte order; the deltas (listed in orgId order), the rows and the items."""
        out = []
        bodies = {r["actorId"]: r for _, (k, r) in st.t["body"].items()}
        n_exec = str(len(rec["executed"]))
        made = {}

        def alive(x, wa):
            return (wa.get(x, {}).get("status") == "active" and x in bodies and T < int(bodies[x]["end"]))

        def diff(b0, b1, a0, a1):
            ch = []
            for key in set(b0) | set(b1):
                if b0.get(key) != b1.get(key):
                    ch.append(("balance", jcs(list(key)), list(key),
                               None if key not in b0 else {"actorId": key[0], "resource": key[1], "qty": str(b0[key])},
                               {"actorId": key[0], "resource": key[1], "qty": str(b1[key])}))
            for key in set(a0) | set(a1):
                if a0.get(key) != a1.get(key):
                    ch.append(("actor", jcs(key), key, a0.get(key), a1.get(key)))
            ch.sort(key=lambda t_: (t_[0].encode(), t_[1]))
            return [{"table": t_[0], "key": t_[2], "before": t_[3], "after": t_[4]} for t_ in ch]

        for oid in sorted((o for o, r in omodel.items() if r["status"] == "founding"), key=lambda x: x.encode()):
            org = omodel[oid]
            wb, wa = dict(bal), dict(actors)
            if org["founder"] in mem(org) and alive(org["founder"], wa):                    # 6.1 (C2 S12)
                wa[oid] = {"actorId": oid, "capabilities": [], "kind": "org", "status": "active"}
                for r in RES5:
                    wb[(oid, r)] = 0
                omodel[oid] = dict(org, status="active", createdTick=str(T))
            else:
                omodel[oid] = dict(org, status="dissolved", endTick=str(T))
            made[oid] = diff(bal, wb, actors, wa)
            bal, actors = wb, wa
        for oid in sorted((o for o, r in omodel.items() if r["status"] == "active" and o not in made),
                          key=lambda x: x.encode()):
            wb, wa = dict(bal), dict(actors)
            org = omodel[oid]

            def give(frm, to, r, q):
                wb[(frm, r)] = wb.get((frm, r), 0) - q
                wb[(to, r)] = wb.get((to, r), 0) + q
            for a in mem(org):                                                            # 6.2
                if not alive(a, wa):
                    org = without(org, a)
                    out += [(b, oitem(oid, "left", None, {"actor": a, "reason": "NO_BODY"})) for b in mem(org) + [a]]
            for qid_ in sorted((q for q, r in pmodel.items() if r["org"] == oid and r["status"] == "open"),
                               key=lambda x: x.encode()):                                 # 6.3
                out += judge(org, pmodel[qid_], T)
                q = pmodel[qid_]
                if q["status"] == "open" and T >= int(q["closeTick"]):
                    pmodel[qid_] = dict(q, status="rejected", reason="EXPIRED")
                    out += to_members(org, "rejected", qid_, "EXPIRED")
            todo = sorted((q for q in pmodel.values() if q["org"] == oid and q["status"] == "passed"),
                          key=lambda q: (int(q["passedTick"]), q["proposalId"].encode()))
            for q in todo:                                                                # 6.4
                qid_ = q["proposalId"]
                if org["status"] != "active":
                    pmodel[qid_] = dict(q, status="failed", reason=NA)
                    out += to_members(org, "failed", qid_, NA)
                    continue
                act_ = q["action"]
                k_ = act_["kind"]
                why = None
                effects = []
                if k_ == "pay":
                    tr = wa.get(act_["to"])
                    if tr is None or tr["status"] != "active" or not (tr["kind"] == "person" or act_["to"] in omodel):
                        why = NA
                    elif wb.get((oid, act_["resource"]), 0) < int(act_["qty"]):
                        why = INS
                    else:
                        give(oid, act_["to"], act_["resource"], int(act_["qty"]))
                elif k_ == "admit":
                    x = act_["actor"]
                    if (x not in muse_before or wa.get(x, {}).get("kind") != "person"
                            or wa[x]["status"] != "active" or x in mem(org) or x in org["invited"]):
                        why = NA
                    else:
                        effects.append((x, oitem(oid, "invited", None, {"nameB64": org["nameB64"],
                                                                        "charter": org["charter"],
                                                                        "members": mem(org)}, up=True)))
                        org = dict(org, invited=sorted(org["invited"] + [x], key=lambda y: y.encode()))
                elif k_ == "expel":
                    x = act_["actor"]
                    if x not in mem(org):
                        why = NA
                    else:
                        org = without(org, x)
                        effects += [(b, oitem(oid, "left", None, {"actor": x, "reason": "EXPELLED"}))
                                    for b in mem(org) + [x]]
                elif k_ == "wage":
                    if len(org["wages"]) >= 16:
                        why = NA
                    else:
                        org = dict(org, wages=org["wages"] + [{
                            "wageId": org["wageSeq"], "to": act_["to"], "resource": act_["resource"], "qty": act_["qty"],
                            "everyTicks": act_["everyTicks"], "nextTick": str(T + int(act_["everyTicks"])),
                            "untilTick": act_["untilTick"]}], wageSeq=str(int(org["wageSeq"]) + 1))
                elif k_ == "stopWage":
                    if act_["wageId"] not in [w["wageId"] for w in org["wages"]]:
                        why = NA
                    else:
                        org = dict(org, wages=[w for w in org["wages"] if w["wageId"] != act_["wageId"]])
                elif k_ == "charter":
                    org = dict(org, charter={"decision": act_["decision"], "votingTicks": act_["votingTicks"]})
                elif k_ == "head":
                    if act_["actor"] not in mem(org):
                        why = NA
                    else:
                        org = dict(org, head=act_["actor"])
                elif k_ == "dissolve":
                    ms = mem(org)
                    shares = {b: {} for b in ms}
                    if ms:
                        for r in RES5:
                            total = wb.get((oid, r), 0)
                            for idx, b in enumerate(ms):
                                g_ = total // len(ms) + (1 if idx < total % len(ms) else 0)
                                if g_:
                                    give(oid, b, r, g_)
                                    shares[b][r] = str(g_)
                    effects += [(b, oitem(oid, "dissolved", None, shares[b])) for b in ms]
                    org = dict(org, status="dissolved", endTick=str(T))
                    wa[oid] = dict(wa[oid], status="dissolved")
                    dissolved_treasury[oid] = {r: wb.get((oid, r), 0) for r in RES5}
                    for q2 in sorted((x for x in pmodel.values() if x["org"] == oid and x["status"] == "open"),
                                     key=lambda x: x["proposalId"].encode()):
                        pmodel[q2["proposalId"]] = dict(q2, status="rejected", reason="DISSOLVED")
                        effects += to_members(org, "rejected", q2["proposalId"], "DISSOLVED")
                else:
                    why, effects = org_contract_act(org, q, T, muse_before, wa, bodies)
                omodel[oid] = org
                out += effects
                if why is None:
                    pmodel[qid_] = dict(q, status="executed")
                    out += to_members(org, "executed", qid_, None)
                else:
                    pmodel[qid_] = dict(q, status="failed", reason=why)
                    out += to_members(org, "failed", qid_, why)
            if org["status"] == "active":                                                 # 6.5
                keep = []
                for w in sorted(org["wages"], key=lambda w_: int(w_["wageId"])):
                    if int(w["nextTick"]) > T:
                        keep.append(w)
                        continue
                    if T > int(w["untilTick"]):
                        ev = "wageEnded"
                    else:
                        tr = wa.get(w["to"], {})
                        if tr.get("status") == "active" and (tr.get("kind") == "person" or w["to"] in omodel) \
                                and wb.get((oid, w["resource"]), 0) >= int(w["qty"]):
                            give(oid, w["to"], w["resource"], int(w["qty"]))
                            ev = "wagePaid"
                        else:
                            ev = "wageUnpaid"
                        keep.append(dict(w, nextTick=str(int(w["nextTick"]) + int(w["everyTicks"]))))
                    d_ = {"wageId": w["wageId"], "to": w["to"], "resource": w["resource"], "qty": w["qty"]}
                    who = mem(org) + ([w["to"]] if w["to"] in muse_before and w["to"] not in mem(org) else [])
                    out += [(b, oitem(oid, ev, None, d_)) for b in who]
                org = dict(org, wages=keep)
            omodel[oid] = org
            made[oid] = diff(bal, wb, actors, wa)
            bal, actors = wb, wa
        want_d = [{"tick": str(T), "execIndex": n_exec, "class": "V",
                   "cause": {"jobId": "sys/org/" + oid, "orderId": None, "stage": None}, "ops": [], "rng": [],
                   "changes": made[oid]} for oid in sorted(made, key=lambda x: x.encode()) if made[oid]]
        eq([{k: v for k, v in d.items() if k not in ("deltaSeq", "rules")} for d in ods], want_d,
           label + ": the org deltas, one per organisation that changed the state, orgId order (C2 S6)")
        for d in ods:
            net = {}
            for c_ in d["changes"]:
                check(c_["table"] in ("actor", "balance"), label + ": an org delta changes actors and balances")
                if c_["table"] == "balance":
                    net[c_["key"][1]] = net.get(c_["key"][1], 0) + int(c_["after"]["qty"]) - (
                        0 if c_["before"] is None else int(c_["before"]["qty"]))
            eq({r: v for r, v in net.items() if v}, {}, label + ": the org phase neither makes nor destroys (C2 S11)")
        return out

    def org_contract_act(org, q, T, muse_before, wa, bodies):
        """C2 S8.1 / S8.2 on the contract model: (reason or None, items)."""
        oid = org["orgId"]
        act_ = q["action"]
        items = []
        live = len([c for c in cmodel.values() if (c["status"] == "offered" and oid in c["accepted"])
                    or (c["status"] == "active" and oid in c["parties"])])
        if act_["kind"] == "offer":
            b_ = act_["contract"]
            cid = "c/" + sha(b'["contract-id",' + jcs([oid, q["proposalId"]]) + b']')[:24]
            ok_ = cid not in cmodel and live < 8 and T <= int(b_["acceptBy"])
            for x in b_["parties"]:
                if x in omodel:
                    ok_ = ok_ and omodel[x]["status"] == "active"
                else:
                    ok_ = ok_ and x in muse_before and wa.get(x, {}).get("kind") == "person" \
                        and wa[x]["status"] == "active" and x in bodies
            ok_ = ok_ and all(tm["from"] in muse_before and tm["to"] in muse_before for tm in b_["terms"]
                              if tm["kind"] in ("grant", "teach"))                     # C3 S10
            if not ok_:
                return NA, []
            cmodel[cid] = {"contractId": cid, "proposer": oid, "parties": b_["parties"], "terms": b_["terms"],
                           "acceptBy": b_["acceptBy"], "status": "offered", "reason": None, "accepted": [oid],
                           "activeTick": None, "endTick": None, "termState": ["open"] * len(b_["terms"]), "lots": [],
                           "fulfil": [], "withdraw": []}
            text = {"proposer": oid, "parties": b_["parties"], "acceptBy": b_["acceptBy"], "terms": b_["terms"]}
            items += [(r, citem(cid, "offered", None, text)) for r in write_list(b_["parties"], oid)]   # C3 S12
            return None, items
        c = cmodel.get(act_["contract"])
        if c is None:
            return NA, []
        if act_["kind"] == "accept":
            if not (c["status"] == "offered" and oid in c["parties"] and oid not in c["accepted"]
                    and T <= int(c["acceptBy"]) and live < 8):
                return NA, []
            c = dict(c, accepted=sorted(c["accepted"] + [oid], key=lambda x: x.encode()))
            items += [(r, citem(c["contractId"], "accepted", None, oid)) for r in write_list(c["parties"])]
        elif act_["kind"] == "fulfil":
            i = int(act_["term"])
            if not (c["status"] == "active" and i < len(c["terms"]) and c["terms"][i]["kind"] == "deliver"
                    and c["terms"][i]["party"] == oid and c["termState"][i] == "open" and act_["term"] not in c["fulfil"]):
                return NA, []
            c = dict(c, fulfil=sorted(c["fulfil"] + [act_["term"]], key=int))
        else:
            if not (c["status"] in ("offered", "active") and oid in c["parties"] and oid not in c["withdraw"]):
                return NA, []
            c = dict(c, withdraw=sorted(c["withdraw"] + [oid], key=lambda x: x.encode()))
        cmodel[c["contractId"]] = c
        return None, items

    P_STEPS = {("open", "passed"), ("open", "rejected"), ("passed", "executed"), ("passed", "failed")}

    def org_props(label, rec, st, ct):
        """C2 S11 after every commit, and the model's rows against the replayed ones."""
        eq({r["orgId"]: r for _, (k, r) in ct.t["org"].items()}, omodel,
           label + ": every org row equals the independent model's (C2 S4.3, S5, S6)")
        eq({r["proposalId"]: r for _, (k, r) in ct.t["proposal"].items()}, pmodel,
           label + ": every proposal row equals the independent model's (C2 S4.4, S5.3, S6)")
        for oid, o in omodel.items():
            check(len(o["members"]) <= 16 and (o["head"] is None or o["head"] in mem(o)),
                  label + ": members within orgMaxMembers; the head is a member or null (C2 S11)")
            act = st.t["actor"].get(jcs(oid))
            if o["status"] == "active":
                check(act is not None and act[1]["kind"] == "org" and act[1]["status"] == "active",
                      label + ": an active org has its active actor")
            if o["status"] == "dissolved" and oid in dissolved_treasury:
                now = {r: int(st.t["balance"][jcs([oid, r])][1]["qty"]) for r in RES5}
                check(all(now[r] >= dissolved_treasury[oid][r] for r in RES5),
                      label + ": a dissolved org's treasury only grows (C2 S11)")
        for d in world.deltas:
            if d["tick"] != rec["tickAfter"] or rec["kind"] != "tick":
                continue
            for c_ in d["changes"]:
                if c_["table"] == "balance" and c_["key"][0] in dissolved_treasury and c_["before"] is not None \
                        and omodel.get(c_["key"][0], {}).get("status") == "dissolved" \
                        and not d["cause"]["jobId"].startswith("sys/org/"):
                    check(d["cause"]["jobId"].startswith("sys/contract/")
                          and int(c_["after"]["qty"]) >= int(c_["before"]["qty"]),
                          label + ": after its dissolution an org's treasury takes only its contracts' inflows (C2 S11)")
        for qid_, q in pmodel.items():
            hist = p_hist.setdefault(qid_, ["open"])
            if q["status"] != hist[-1]:
                for x in (["passed", q["status"]] if hist[-1] == "open" and q["status"] in ("executed", "failed")
                          else [q["status"]]):
                    check((hist[-1], x) in P_STEPS, "%s: proposal %s moves %s -> %s once (C2 S11)" % (label, qid_, hist[-1], x))
                    hist.append(x)

    def muse_owner(ct, a):
        return ct.t["muse"][jcs(a)][1]["owner"]

    def order_items(o, muse_before):
        """P2 S4.3 with C1b S5, typed out: the item to the body moved (actor; orderKey only for its owner's
        orders), then, for a principal q (not sys/) other than that owner, one item to each body q owns, in
        actorId byte order, with q's key and routine false."""
        a, q = o["actorId"], o["issuer"][0]
        own = q == muse_before[a]["owner"]
        res = [(a, {"kind": "order", "actor": a, "orderKey": o["issuer"][1] if own else None,
                    "routine": q == "sys/routine", "status": o["status"], "reason": o["reason"], "pc": o["pc"]})]
        if not q.startswith("sys/") and not own:
            for b in sorted((x for x, r in muse_before.items() if r["owner"] == q), key=lambda x: x.encode()):
                res.append((b, {"kind": "order", "actor": a, "orderKey": o["issuer"][1], "routine": False,
                                "status": o["status"], "reason": o["reason"], "pc": o["pc"]}))
        return res

    def p2_checks(label, rec, st, ct):
        ct_box[0] = ct
        T = int(rec["tickAfter"])
        muse_before = prev["muse"]
        muses = {r["actorId"]: r for _, (k, r) in ct.t["muse"].items()}
        npc_now = {r["actorId"]: r for _, (k, r) in st.t["npc"].items()}
        # muse rows exactly for the external persons (P2 S4.1); fields
        eq(sorted(muses), sorted(a for a, r in npc_now.items() if r["controller"] == "external"),
           label + ": a muse row for every external person and for nobody else (P2 S4.1)")
        for a, r in muses.items():
            eq(sorted(r), ["actorId", "attention", "expSeq", "owner", "routine"], label + ": muse row fields")
            eq(sorted(r["attention"]), sorted(ATT_DEFAULT), label + ": attention has the nine fields (C3 S9)")
            check(r["routine"] is None or sorted(r["routine"]) == [
                "everyTicks", "failures", "lastOrder", "lastRunTick", "maxRuns", "plan", "runs", "stopAfterFailures",
                "stopIfHungerAtLeast", "untilTick"], label + ": routine row fields (P3 S5.1)")
            if r["routine"] is not None:
                rr = r["routine"]
                check(int(rr["runs"]) <= int(rr["maxRuns"]) and int(rr["failures"]) <= int(rr["runs"]),
                      label + ": runs <= maxRuns and failures <= runs (P3 S9)")
            if a in owners0:
                eq(r["owner"], owners0[a], label + ": the genesis owner is the first principal by key bytes")
        # exp: append-only, contiguous, only for actors with a muse row (P2 S4.2, S11)
        exp_items = [it for it in rec["control"] if it["table"] == "exp"]
        check(all(it["before"] is None and it["after"] is not None for it in exp_items),
              label + ": experience rows are only appended, never rewritten or deleted (P2 S4.2)")
        seqs = {}
        for _, (k, r) in ct.t["exp"].items():
            eq((k, r["actorId"], r["seq"]), ([r["actorId"], r["seq"]], k[0], k[1]), label + ": exp key")
            seqs.setdefault(k[0], set()).add(int(k[1]))
        check(set(seqs) <= set(muses), label + ": no experience row without a muse row (P2 S11)")
        for a, r in muses.items():
            eq(seqs.get(a, set()), set(range(1, int(r["expSeq"]) + 1)),
               "%s: %s's experience rows are exactly 1 .. expSeq (P2 S11)" % (label, a))
        # the items this commit must append, in order (P2 S4.3), typed out
        want = []
        kind = rec["kind"]
        if kind == "incarnate":
            new = [it["key"] for it in rec["control"] if it["table"] == "muse" and it["before"] is None]
            eq(len(new), 1, label + ": an incarnation makes one muse row")
            a = new[0]
            s_ = rec["input"]["settlementId"]
            srow = st.t["settlement"][jcs(s_)][1]
            want.append((a, {"kind": "born", "settlementId": s_, "x": srow["x"], "y": srow["y"]}))
        elif kind == "rules":
            for it in rec["control"]:
                if it["table"] == "order" and it["after"]["actorId"] in muse_before:
                    o = it["after"]
                    want += order_items(o, muse_before)
        elif kind == "tick":
            if not by_seq:
                by_seq.update({d["deltaSeq"]: d for d in world.deltas})
            actors_now = {r["actorId"]: r for _, (k, r) in st.t["actor"].items()}
            if T % tpd == 0:
                info = {}
                daily_indep(p, T, prev["bal"], prev["persons"], prev["homes"], prev["pop"], prev["prices"],
                            prev["boards"], centre_of, world_map, prev["sites"], info)
                for a in sorted(muse_before, key=lambda x: x.encode()):
                    if a not in info["ate"]:
                        continue
                    v = prev["vital"][a]
                    hunger = 0 if info["ate"][a] else min(lw["hungerMax"], int(v["hunger"]) + 1)
                    want.append((a, {"kind": "daily", "ate": info["ate"][a], "hunger": str(hunger),
                                     "fatigue": str(max(0, int(v["fatigue"]) - lw["fatigueRecovery"])),
                                     "taxPaid": str(info["paid"][a])}))
            where = dict(prev["bodies"])
            for e in rec["executed"]:
                if e["jobId"].startswith("sys/"):
                    continue
                j = ct.t["job"][jcs(e["jobId"])][1]
                o = ct.t["order"][jcs(j["orderId"])][1]
                if e["deltaSeq"] is not None:
                    d = by_seq[e["deltaSeq"]]
                    spk = o["actorId"]
                    cur = where.get(spk)
                    for op in d["ops"]:
                        if op["kind"] == "MOVE":
                            cur = (int(op["toX"]), int(op["toY"]))
                        elif op["kind"] in ("ASSAY", "EXPERIMENT", "APPLY"):                # C3 S6.1, S9
                            want += op_items(label, spk, op, cur, d, st, T)
                        elif op["kind"] == "SAY":
                            for h in sorted(muse_before, key=lambda x: x.encode()):
                                if (h != spk and h in where and actors_now[h]["status"] == "active"
                                        and max(abs(where[h][0] - cur[0]), abs(where[h][1] - cur[1])) <= mu["hearRadius"]):
                                    want.append((h, {"kind": "heard", "speaker": spk, "x": str(cur[0]), "y": str(cur[1]),
                                                     "textB64": op["textB64"]}))
                    for c in d["changes"]:
                        if c["table"] == "body" and c["after"] is not None:
                            where[c["key"]] = (int(c["after"]["x"]), int(c["after"]["y"]))
                    eq(where.get(spk), cur, label + ": the speaker ends where its MOVEs took it")
                if j["kind"] == "cancel":
                    ended = e["outcome"] == "cancelled"
                else:
                    ended = e["outcome"] != "ok" or int(j["stage"]) + 1 == int(o["stageCount"])
                if ended:
                    check(o["status"] not in LIVE_STATES, label + ": the order has ended")
                    if o["actorId"] in muse_before:
                        want += order_items(o, muse_before)
            # C1 S5: the contract phase, after the jobs, before the routine phase
            c_out, bal_c, act_c, ods = contract_phase_indep(label, rec, st, ct, T, muse_before)
            want += c_out
            # C2 S3, S6: the organisation phase
            want += org_phase_indep(label, rec, st, ct, T, muse_before, bal_c, act_c, ods)
            # C3 S8.2, S11: the research phase, after the organisation phase, before the routine phase
            want += research_phase_indep(label, st, T)
            # the routine phase (P3 S5.2), actorId byte order
            for a in sorted(muse_before, key=lambda x: x.encode()):
                r = muse_before[a]["routine"]
                if r is None:
                    continue
                oid = "r/%d/%s" % (T, a)
                live = [o for _, (k, o) in ct.t["order"].items()
                        if o["actorId"] == a and o["status"] in LIVE_STATES and o["orderId"] != oid]
                if live:                                                                     # step 1
                    eq(muses[a]["routine"], r, "%s: %s's routine waits for a live order, unchanged" % (label, a))
                    check(jcs(oid) not in ct.t["order"], label + ": no routine order beside a live order")
                    continue
                r2 = dict(r)
                if r2["lastOrder"] is not None:                                              # step 2
                    last = ct.t["order"][jcs(r2["lastOrder"])][1]
                    check(last["status"] not in LIVE_STATES, label + ": the last routine order has ended")
                    r2["failures"] = "0" if last["status"] == "completed" else str(int(r2["failures"]) + 1)
                    r2["lastOrder"] = None
                    fails = routine_fails.setdefault(a, [])
                    fails.append(last["status"] != "completed")
                    tail = 0
                    for f in reversed(fails):
                        if not f:
                            break
                        tail += 1
                    eq(int(r2["failures"]), tail, "%s: %s's failures == its consecutive failed runs (P3 S9)"
                       % (label, a))
                why = stop_reason(a, r2, T, st)                                              # step 3
                if why is not None:
                    eq(muses[a]["routine"], None, "%s: %s's routine stops (%s)" % (label, a, why))
                    want.append((a, {"kind": "routineStopped", "reason": why, "runs": r2["runs"]}))
                    check(jcs(oid) not in ct.t["order"], label + ": a stopped routine makes no order")
                    routine_fails.pop(a, None)
                    continue
                if r2["lastRunTick"] is not None and T < int(r2["lastRunTick"]) + int(r2["everyTicks"]):   # step 4
                    eq(muses[a]["routine"], r2, "%s: %s waits for everyTicks (step 2 stays)" % (label, a))
                    check(jcs(oid) not in ct.t["order"], label + ": no routine order within everyTicks")
                    continue
                check(jcs(oid) in ct.t["order"], "%s: %s gets a routine order (P3 S5.2 step 5)" % (label, a))
                o = ct.t["order"][jcs(oid)][1]
                span = sum(int(st_["after"]) for st_ in r["plan"])
                eq(o, {"orderId": oid, "issuer": ["sys/routine", a], "actorId": a, "plan": r["plan"], "pc": "0",
                       "stageCount": str(len(r["plan"])), "status": "pending", "reason": None,
                       "expiresTick": str(T + 1 + span + tpd), "budgetUsed": "0", "resultTick": None,
                       "deltaSeqs": []}, label + ": the routine order row (P2 S8)")
                jr = ct.t["job"][jcs(oid + "/0")][1]
                due_ = max(T + 1, ready_of(st, a))                                           # P3 S3.3
                eq({k: v for k, v in jr.items() if k != "enqueueSeq"},
                   {"jobId": oid + "/0", "kind": "stage", "orderId": oid, "stage": "0", "issuer": ["sys/routine", a],
                    "dueTick": str(due_), "status": "pending", "outcome": None},
                   label + ": its first job, due max(T + 1, readyTick)")
                eq(muses[a]["routine"], dict(r2, runs=str(int(r2["runs"]) + 1), lastRunTick=str(T), lastOrder=oid),
                   label + ": runs + 1, lastRunTick T, lastOrder (P3 S5.2 step 5)")
            # P3 S3.2: the body's pace, job by job through the tick's deltas
            pace_checks(label, rec, st, ct, T)
            # P2 S3: the two pools, typed out from the jobs before the tick
            due = sorted((jr for jr in prev["jobs"].values() if jr["status"] == "pending" and int(jr["dueTick"]) <= T),
                         key=lambda jr: (int(jr["dueTick"]), int(jr["enqueueSeq"])))
            room = {"principal": lim_all["tickBudget"], "mind": lim_all["mindBudget"]}
            cut, ran = set(), []
            for jr in due:
                if ct.t["job"][jcs(jr["jobId"])][1]["status"] == "cancelled":
                    continue                     # cancelled earlier in this tick: skipped
                o = ct.t["order"][jcs(jr["orderId"])][1]
                if jr["kind"] == "cancel":
                    c = 1
                else:
                    plan = o["plan"] if o["issuer"][0] in ("sys/mind", "sys/routine") else \
                        ct.t["inbox"][jcs(o["issuer"])][1]["body"]["plan"]
                    c = cost_indep(plan, int(jr["stage"]))
                pool = "mind" if jr["issuer"][0] == "sys/mind" else "principal"
                if pool in cut:
                    continue
                if room[pool] < c:
                    cut.add(pool)
                    continue
                room[pool] -= c
                ran.append(jr["jobId"])
            eq([e["jobId"] for e in rec["executed"] if not e["jobId"].startswith("sys/")], ran,
               label + ": the jobs run are those the two pools admit, each pool cut at its own head (P2 S3)")
            check(room["principal"] >= 0 and room["mind"] >= 0,
                  label + ": per pool, the costs spent are within tickBudget and mindBudget (P2 S11)")
            # at most one live routine order per body; a routine order is only made into an idle body
            per = {}
            for _, (k, o) in ct.t["order"].items():
                if o["issuer"][0] == "sys/routine" and o["status"] in LIVE_STATES:
                    per[o["actorId"]] = per.get(o["actorId"], 0) + 1
            check(all(v == 1 for v in per.values()), label + ": at most one live routine order per body (P2 S11)")
        elif kind == "accept":
            inbox = [it["after"] for it in rec["control"] if it["table"] == "inbox"][0]
            if inbox["kind"] in ("contract", "accept", "fulfil", "revoke", "withdraw"):
                want += contract_accept_indep(label, rec, st, inbox, muse_before)
            if inbox["kind"].startswith("org-"):
                want += org_accept_indep(label, rec, st, inbox, muse_before)
            if inbox["kind"] in ("invent", "forget"):
                want += research_accept_indep(label, rec, st, inbox, muse_before)
            if inbox["kind"] == "command":
                E = int(rec["tickBefore"]) + 1
                a = inbox["body"]["actor"]
                rd_ = ready_of(st, a)
                due_ = E if rd_ is None else max(E, rd_)                                     # P3 S3.3
                jr = [it["after"] for it in rec["control"] if it["table"] == "job"][0]
                eq((inbox["eligibleTick"], jr["dueTick"]), (str(E), str(due_)),
                   label + ": a command's first job is due max(E, readyTick); the inbox row keeps E (P3 S3.3, S10)")
                o = [it["after"] for it in rec["control"] if it["table"] == "order"][0]
                eq(o["expiresTick"], inbox["body"]["expiresTick"], label + ": expiresTick is not moved (P3 S3.3)")
                check(due_ + sum(int(st_["after"]) for st_ in inbox["body"]["plan"]) < int(o["expiresTick"]),
                      label + ": reachable from the shifted first due tick (P3 S10)")
                check(structure_ok_indep(inbox["body"]["plan"], lw["ticksPerStep"]),
                      label + ": an accepted plan has one body op a stage and the MOVE spacing (P3 S3.4)")
            if inbox["kind"] == "config":
                body = inbox["body"]
                a = body["actor"]
                after = dict(muse_before[a])
                if "attention" in body:
                    after["attention"] = body["attention"]
                if "routine" in body:
                    after["routine"] = None if body["routine"] is None else dict(
                        body["routine"], runs="0", failures="0", lastRunTick=None, lastOrder=None)   # P3 S5.1
                    routine_fails.pop(a, None)
                eq(muses[a], after, label + ": a config rewrites the muse row in its accept commit (P2 S7)")
                eq(sorted({it["table"] for it in rec["control"]}), ["counters", "inbox", "muse", "principal"],
                   label + ": a config makes no order and no job (P2 S7)")
                eq(muse_before[a]["owner"], inbox["principalId"], label + ": only the owner configures")
        got = {}
        for it in sorted(exp_items, key=lambda it: int(it["key"][1])):
            got.setdefault(it["key"][0], []).append(it["after"])
        expect = {}
        for a, item in want:
            base_seq = int(muse_before[a]["expSeq"]) if a in muse_before else 0
            att = (muse_before.get(a) or muses[a])["attention"]
            lst = expect.setdefault(a, [])
            lst.append(dict({k_: v_ for k_, v_ in item.items() if k_ != "_raise"}, actorId=a,
                            seq=str(base_seq + len(lst) + 1), tick=str(T), attention=level_of(item, att)))
        eq(got, expect, label + ": the experience items appended, in order, with their levels (P2 S4.2, S4.3)")
        contract_props(label, rec, st, ct)
        org_props(label, rec, st, ct)
        research_props(label, rec, st, ct)
        prev["muse"] = muses
        prev["vital"] = {r["actorId"]: r for _, (k, r) in st.t["vital"].items()}
        prev["bodies"] = {r["actorId"]: (int(r["x"]), int(r["y"])) for _, (k, r) in st.t["body"].items()}
        prev["ready"] = {r["actorId"]: int(r["readyTick"]) for _, (k, r) in st.t["body"].items()}
        prev["jobs"] = {r["jobId"]: r for _, (k, r) in ct.t["job"].items()}


    def hook(label, rec, st, ct):
        if rec["kind"] == "rules":
            rules_box[0] = rec["input"]["rules"]
        p2_checks(label, rec, st, ct)
        held = dict.fromkeys(RES5, 0)
        neg = 0
        org_now = {s: {} for s in orgs}
        for _, (key, row) in st.t["balance"].items():
            q = int(row["qty"])
            neg += q < 0
            held[row["resource"]] = held.get(row["resource"], 0) + q
            if row["actorId"] in org_now:
                org_now[row["actorId"]][row["resource"]] = q
        eq(neg, 0, label + ": no negative balance, the markets' stock and coin included (M3 S10)")
        eq(sorted(held), list(RES5), label + ": only the five resources are held")
        for _, (res, row) in st.t["ledger"].items():
            s, k = row["sources"], row["sinks"]
            want = (int(row["genesis"]) + int(s["craft"]) + int(s["harvest"]) + int(s["transform"])
                    - int(k["craft"]) - int(k["eat"]) - int(k["wear"]) - int(k["build"]) - int(k["experiment"])
                    - int(k["transform"]))
            eq(held[res], want, "%s: ledger invariant for %s (M1 S3.6, M3 S10, C3 S4.4)" % (label, res))
            eq((sorted(s), sorted(k)), (["craft", "harvest", "transform"],
                                        ["build", "craft", "eat", "experiment", "transform", "wear"]),
               label + ": ledger categories (C3 S4.4)")
        T = int(rec["tickAfter"])
        over = [key for _, (key, row) in st.t["site"].items()
                if not 0 <= int(row["stock"]) <= caps[row["kind"]]
                or not 0 <= avail_indep(p, row, T) <= caps[row["kind"]]]
        eq(over, [], label + ": every site stock within its cap")
        bad = [key for _, (key, row) in st.t["vital"].items()
               if not (int(row["toolWear"]) < lw["toolLife"] and int(row["hunger"]) <= lw["hungerMax"]
                       and int(row["fatigue"]) >= 0)]
        eq(bad, [], label + ": toolWear < toolLife, hunger <= hungerMax, fatigue >= 0")
        # markets (M3 S6, S10)
        prices = {r["settlementId"]: {res: int(v) for res, v in r["prices"].items()}
                  for _, (k, r) in st.t["market"].items()}
        eq(sorted(prices), orgs, label + ": one market row per settlement")
        eq([(s, res) for s, pr in prices.items() for res, v in pr.items() if not pmin <= v <= pmax], [],
           label + ": every price within [priceMin, priceMax] (M3 S10)")
        # population (M4 S3) and boards (M4 S7)
        pops = {s: {k: v for k, v in row.items() if k != "settlementId"} for _, (s, row) in st.t["population"].items()}
        boards = {(r["host"], r["about"]): r for _, (k, r) in ct.t["board"].items()}
        counts = {s: {k: int(v) for k, v in row.items()} for s, row in pops.items()}
        eq([s for s, c in counts.items() if min(c.values()) < 0], [], label + ": population fields >= 0")
        pp_ = {k: int(v) for k, v in p["population"].items()}
        eq([s for s, c in counts.items() if c["birthAcc"] >= 1000 or c["count"] > pp_["max"] or c["toolAcc"] > 999], [],
           label + ": birthAcc < 1000, toolAcc <= 999 and count <= max (M4 S3, S6; M5 S4b)")
        if pp_["grainPerMille"] >= 1:
            eq([s for s, c in counts.items() if c["count"] >= 1 and (c["count"] * pp_["grainPerMille"] + 999) // 1000 == 0],
               [], label + ": no population of 1 or more needs 0 grain (M4 S6.1, rounded up)")
        eq((sum(c["count"] for c in counts.values()),
            sum(c["migratedIn"] for c in counts.values())),
           (pop_start + sum(c["births"] for c in counts.values()) - sum(c["deaths"] for c in counts.values())
            - sum(c["incarnated"] for c in counts.values()),
            sum(c["migratedOut"] for c in counts.values())),
           label + ": the population invariant, incarnations included (M4 S3, P2 S5)")
        for (h, u), r in boards.items():
            check(h != u and int(r["seenAt"]) <= T, label + ": a board is about another settlement, seen by now")
        bal_now = {(row["actorId"], row["resource"]): int(row["qty"]) for _, (k, row) in st.t["balance"].items()}
        if rec["kind"] == "tick" and T % tpd == 0:
            # the daily job (M4 S4) recomputed from the previous commit's rows
            # (the site rows before the daily delta: the previous commit's, M5 S4a)
            want_bal, eaten, pop_eat, want_pops, want_prices, want_boards, want_sites, produced, worn, built = daily_indep(
                p, T, prev["bal"], prev["persons"], prev["homes"], prev["pop"], prev["prices"], prev["boards"],
                centre_of, world_map, prev["sites"])
            eq(prices, want_prices, label + ": the day start adjusts every price from the stock after "
               "meals, tax and population (M3 S6, M4 S4)")
            eq(pops, want_pops, label + ": the background population of the day (M4 S6)")
            eq(boards, want_boards, label + ": the boards of the day (M4 S7)")
            daily = [d for d in world.deltas if d["tick"] == str(T) and d["cause"]["jobId"] == "sys/day/%d" % (T // tpd)][0]
            after = dict(prev["bal"])
            for c in daily["changes"]:
                if c["table"] == "balance":
                    after[c["after"]["actorId"], c["after"]["resource"]] = int(c["after"]["qty"])
            eq(after, want_bal, label + ": the daily delta's balances: meals, head tax, population meals (M4 S4-S6)")
            # M4 S8a affordability, right after the daily delta (later jobs of the tick may trade):
            # below the target, the market can pay its bid for the whole shortfall unless the
            # price sits at priceMin
            pmin_ = int(mk["priceMin"])
            for s in orgs:
                for r in TRADE4:
                    I, G = after[s, r], int(mk["target"][r])
                    if I < G and prices[s][r] != pmin_:
                        check(bid_indep(p, prices[s][r]) * (G - I) <= after[s, "coin"],
                              "%s: %s's %s bid x shortfall <= coin after the daily delta (M4 S8a)" % (label, s, r))
            led = [c for c in daily["changes"] if c["table"] == "ledger" and c["key"] == "grain"]
            eq([int(c["after"]["sinks"]["eat"]) - int(c["before"]["sinks"]["eat"]) for c in led],
               [eaten + pop_eat] if eaten + pop_eat or produced else [],
               label + ": grain.sinks.eat grows by the persons' and the population's meals (M4 S6.1)")
            eq([int(c["after"]["sources"]["harvest"]) - int(c["before"]["sources"]["harvest"]) for c in led],
               [produced] if eaten + pop_eat or produced else [],
               label + ": grain.sources.harvest grows by the population's production (M5 S4a)")
            sites_after = dict(prev["sites"])
            for c in daily["changes"]:
                if c["table"] == "site":
                    sites_after[c["key"]] = c["after"]
            eq(sites_after, want_sites, label + ": the fields after the population's work (M5 S4a)")
            delta_led = {c["key"]: c for c in led}
            led_all = {c["key"]: c for c in daily["changes"] if c["table"] == "ledger"}
            dw = led_all.get("tools")
            eq(int(dw["after"]["sinks"]["wear"]) - int(dw["before"]["sinks"]["wear"]) if dw else 0, worn,
               label + ": tools.sinks.wear grows by the population's worn tools (M5 S4b)")
            db = led_all.get("wood")
            eq(int(db["after"]["sinks"]["build"]) - int(db["before"]["sinks"]["build"]) if db else 0, built,
               label + ": wood.sinks.build grows by the wood of the births (M5 S4b)")
        else:
            eq(prices, prev["prices"], label + ": prices change only at a day start (M3 S5, S6)")
            want_pop = json.loads(json.dumps(prev["pop"]))
            if rec["kind"] == "incarnate":            # P2 S5: count - 1, incarnated + 1 at the settlement
                r_ = want_pop[rec["input"]["settlementId"]]
                r_["count"], r_["incarnated"] = str(int(r_["count"]) - 1), str(int(r_["incarnated"]) + 1)
            eq(pops, want_pop, label + ": population rows change only at a day start or by an incarnation "
               "(M4 S4, P2 S5)")
            eq(boards, prev["boards"], label + ": board rows change only at a day start (M4 S11)")
        prev["prices"], prev["bal"], prev["pop"], prev["boards"] = prices, bal_now, pops, boards
        prev["persons"] = sorted((r["actorId"] for _, (k, r) in st.t["actor"].items()
                                  if r["kind"] == "person" and r["status"] == "active"), key=lambda a: a.encode())
        prev["homes"] = {r["actorId"]: r["home"] for _, (k, r) in st.t["npc"].items()}
        prev["sites"] = {k: r for _, (k, r) in st.t["site"].items()}
        npc = {r["actorId"]: r for _, (k, r) in st.t["npc"].items()}
        minds = {r["actorId"]: r for _, (k, r) in ct.t["mind"].items()}
        # beliefs (M3 S3, S7.2, S10)
        beliefs = {(r["actorId"], r["settlementId"]): r for _, (k, r) in ct.t["belief"].items()}
        for (a, s), r in beliefs.items():
            check(npc[a]["controller"] == "internal", label + ": only internal NPCs hold beliefs")
            check(int(r["seenAt"]) <= T, "%s: belief %s/%s seenAt %s <= T (M3 S10)" % (label, a, s, r["seenAt"]))
            eq(sorted(r), ["actorId", "askDepth", "bidDepth", "prices", "seenAt", "settlementId", "x", "y"],
               label + ": belief fields (M3 S7.2)")
        belief_items = [it for it in rec["control"] if it["table"] == "belief"]
        for it in belief_items:
            eq(it["key"], [it["after"]["actorId"], it["after"]["settlementId"]], label + ": belief key")
            if it["after"]["seenAt"] != str(T):
                # not seen now and not learned from a failure now (M4 S8c: seenAt T): a board's
                # row, newer than the belief (M4 S8.2)
                b_, a_ = it["before"], it["after"]
                content = {k: v for k, v in a_.items() if k not in ("actorId", "settlementId")}
                from_board = any({k: v for k, v in br.items() if k not in ("host", "about")} == content
                                 and br["about"] == a_["settlementId"] for br in boards.values())
                check(from_board and (b_ is None or int(a_["seenAt"]) > int(b_["seenAt"])),
                      label + ": a belief not seen now is a board's row, newer than the belief (M4 S8.2, S8c)")
        # M2 S11: a mind order is identified by issuer[0] == "sys/mind"
        mind_orders = [r for _, (k, r) in ct.t["order"].items() if r["issuer"][0] == "sys/mind"]
        check(all(("plan" in r) == (r["issuer"][0] in ("sys/mind", "sys/routine")) for _, (k, r) in ct.t["order"].items()),
              label + ": exactly the mind and routine orders carry a plan (M2 S5, P2 S8)")
        check(not any(r["issuer"][0].startswith("sys/") and r["issuer"][0] not in ("sys/mind", "sys/routine")
                      for _, (k, r) in ct.t["order"].items()), label + ": no other sys/ issuer")
        lim = {k: int(v) for k, v in p["limits"].items()}
        live = {}
        for o in mind_orders:
            eq((o["issuer"], o["orderId"].split("/")[0]), (["sys/mind", o["actorId"]], "m"),
               label + ": a mind order is issued by sys/mind")
            check(npc[o["actorId"]]["controller"] == "internal", label + ": no mind order for an external NPC")
            if o["status"] in LIVE_STATES:
                live[o["actorId"]] = live.get(o["actorId"], 0) + 1
            # no mind order exceeds the structural limits of profile S6.4 step 1 (M2 S6.7)
            k_ = len(o["plan"])
            ops = [len(st_["ops"]) for st_ in o["plan"]]
            cost0 = 1 + ops[0] + (1 if k_ > 1 else 0) + sum(ops) + k_
            root = cost0 + sum(1 + ops[i] + (1 if i < k_ - 1 else 0) for i in range(1, k_))
            span = sum(int(st_["after"]) for st_ in o["plan"])
            check(1 <= k_ <= lim["maxStages"] and ops == [1] * k_ and cost0 <= min(lim["tickBudget"], lim["mindBudget"])
                  and root <= lim["rootBudget"] and span <= lim["maxSpanTicks"]
                  and o["plan"][0]["after"] == "0",
                  "%s: mind order %s within maxStages, min(tickBudget, mindBudget), rootBudget, maxSpanTicks (P2 S12)"
                  % (label, o["orderId"]))
            for st_ in o["plan"]:
                for op in st_["ops"]:
                    if op["kind"] in ("SELL", "BUY"):
                        check(1 <= int(op["qty"]) <= int(mk["maxTradeQty"]) and op["resource"] in TRADE4,
                              label + ": a mind order's trade is well-formed (M3 S5)")
        check(all(v == 1 for v in live.values()), label + ": at most one live mind order per NPC")
        eq(sorted(minds), sorted(a for a, r in npc.items() if r["controller"] == "internal"),
           label + ": one mind row per internal NPC")
        changed_minds = {it["key"] for it in rec["control"] if it["table"] == "mind"}
        for a, r in minds.items():
            eq(sorted(r), ["actorId", "intent", "lastOrder", "thinkAt"], label + ": mind row fields (M3 S7.2, S7.5)")
            if r["lastOrder"] is not None:
                check(r["lastOrder"].startswith("m/") and r["lastOrder"].endswith("/" + a)
                      and jcs(r["lastOrder"]) in ct.t["order"], label + ": lastOrder names the NPC's own mind order")
            it_ = r["intent"]
            if it_ is not None and a not in changed_minds:     # a changed row is checked below
                eq(sorted(it_), ["from", "resource", "to", "untilTick"], label + ": intent fields")
                check((a, it_["resource"], it_["from"], it_["to"], it_["untilTick"]) in trade_choices,
                      "%s: %s's intent comes from a trade choice (M3 S7.5)" % (label, a))
        for it in rec["control"]:
            if it["table"] == "mind" and rec["kind"] != "tick":
                eq((it["after"]["intent"], it["after"]["lastOrder"]), (it["before"]["intent"], it["before"]["lastOrder"]),
                   label + ": only a think changes an intent or lastOrder (M3 S11.1: a switch keeps the intent)")
        if rec["kind"] == "rules":
            # M2 S11: the switch cancels every mind order that was live before it, its pending
            # stage jobs, and sets that NPC's thinkAt to tick + 1; P2 S12: every live routine order
            # too (its routine stays; the order items are checked by p2_checks); nothing else
            t = int(rec["tickAfter"])
            was_live = sorted(it["key"] for it in rec["control"] if it["table"] == "order")
            for it in rec["control"]:
                if it["table"] == "order":
                    b, a_ = it["before"], it["after"]
                    eq((b["issuer"][0] in ("sys/mind", "sys/routine"), b["status"] in LIVE_STATES, a_["status"],
                        a_["reason"], a_["resultTick"],
                        {k: v for k, v in a_.items() if k not in ("status", "reason", "resultTick")}),
                       (True, True, "cancelled", "RULES_SWITCHED", str(t),
                        {k: v for k, v in b.items() if k not in ("status", "reason", "resultTick")}),
                       label + ": a live mind or routine order is cancelled by the switch (M2 S11, P2 S12)")
                elif it["table"] == "job":
                    eq((it["before"]["status"], it["after"]["status"], it["after"]["outcome"],
                        it["before"]["orderId"] in was_live), ("pending", "cancelled", None, True),
                       label + ": its pending stage job is cancelled")
                elif it["table"] == "mind":
                    eq(it["after"]["thinkAt"], str(t + 1), label + ": the NPC thinks again at tick + 1")
                    check(any(ct.t["order"][jcs(o)][1]["actorId"] == it["key"] for o in was_live),
                          label + ": only NPCs whose order was cancelled")
                elif it["table"] == "muse":
                    eq({k: v for k, v in it["after"].items() if k != "expSeq"},
                       {k: v for k, v in it["before"].items() if k != "expSeq"},
                       label + ": a switch keeps the routine (P2 S12); only expSeq moves")
                else:
                    check(it["table"] in ("rules", "exp"), label + ": a switch changes nothing else")
            check(not any(o["status"] in LIVE_STATES for o in mind_orders), label + ": no live mind order")
            return
        if rec["kind"] != "tick":
            check(not any(it["table"] in ("mind", "belief", "board") for it in rec["control"]),
                  label + ": only ticks think, update beliefs and write boards")
            return
        # who thought: mind rows changed by this commit
        items = {(it["table"], jcs(it["key"])): it for it in rec["control"]}
        thinkers = sorted((it["key"] for it in rec["control"] if it["table"] == "mind"),
                          key=lambda a: a.encode())
        actors = {r["actorId"]: r for _, (k, r) in st.t["actor"].items()}
        expected = []
        for a in sorted(minds, key=lambda a: a.encode()):
            it = items.get(("mind", jcs(a)))
            before = it["before"] if it else minds[a]
            own_live = [o for o in mind_orders if o["actorId"] == a and o["status"] in LIVE_STATES
                        and o["orderId"] != "m/%d/%s" % (T, a)]
            if (actors[a]["status"] == "active" and int(before["thinkAt"]) <= T and not own_live):
                expected.append(a)
        eq(thinkers, expected, label + ": exactly the NPCs of M2 S6.1 think")
        check(all(it["key"][0] in thinkers for it in belief_items),
              label + ": beliefs change only for the NPCs that think (M3 S7.2)")
        centres = {r["settlementId"]: (int(r["x"]), int(r["y"])) for _, (k, r) in st.t["settlement"].items()}
        prices_rows = {r["settlementId"]: r["prices"] for _, (k, r) in st.t["market"].items()}
        for a in thinkers:
            order = ct.t["order"].get(jcs("m/%d/%s" % (T, a)))
            new_order = items.get(("order", jcs("m/%d/%s" % (T, a))))
            recorded = {"plan": order[1]["plan"] if order else None,
                        "expiresTick": int(order[1]["expiresTick"]) if order else None,
                        "thinkAt": int(minds[a]["thinkAt"])}
            if order:
                eq(new_order["before"], None, label + ": the mind order is new")
                o = order[1]
                job = ct.t["job"].get(jcs(o["orderId"] + "/0"))
                check(job is not None, label + ": the first job of a mind order exists")
                if job is not None:
                    j = job[1]
                    rb = [r for _, (k, r) in st.t["body"].items() if r["actorId"] == a]
                    due_ = max(T + 1, int(rb[0]["readyTick"])) if rb else T + 1
                    eq((j["kind"], j["stage"], j["issuer"], j["dueTick"], j["orderId"]),
                       ("stage", "0", ["sys/mind", a], str(due_), o["orderId"]),
                       label + ": first job of the mind order, due max(T + 1, readyTick) (M2 S6.7, P3 S3.3)")
                    if due_ > T + 1:
                        MIND_SHIFTED.append((label, a, T, due_))
                check(structure_ok_indep(o["plan"], int(p["laws"]["ticksPerStep"])),
                      label + ": a mind plan satisfies P3 S3.4 (P3 S9)")
                eq((o["actorId"], o["stageCount"], o["budgetUsed"], o["resultTick"], o["deltaSeqs"]),
                   (a, str(len(o["plan"])), "0", None, []) if o["status"] == "pending"
                   else (a, str(len(o["plan"])), o["budgetUsed"], o["resultTick"], o["deltaSeqs"]),
                   label + ": mind order row (M2 S6.7)")
            own_after = {s: r for (aa, s), r in beliefs.items() if aa == a}
            own_before = dict(own_after)
            for it in belief_items:
                if it["key"][0] == a:
                    if it["before"] is None:
                        own_before.pop(it["key"][1], None)
                    else:
                        own_before[it["key"][1]] = it["before"]
            body = [r for _, (k, r) in st.t["body"].items() if r["actorId"] == a][0]
            bx, by = int(body["x"]), int(body["y"])
            in_window = sorted(s for s, (x, y) in centres.items() if max(abs(x - bx), abs(y - by)) <= R)
            written = sorted(it["key"][1] for it in belief_items if it["key"][0] == a)
            mind_item = items[("mind", jcs(a))]
            int_before, int_after = mind_item["before"]["intent"], mind_item["after"]["intent"]
            last_id = mind_item["before"]["lastOrder"]
            last_row = ct.t["order"][jcs(last_id)][1] if last_id is not None else None
            check(last_row is None or last_row["status"] not in LIVE_STATES,
                  label + ": the last mind order has ended when its NPC thinks")
            eq(mind_item["after"]["lastOrder"], "m/%d/%s" % (T, a) if order else None,
               label + ": lastOrder is the order just made, or null (M3 S7.2)")
            ind = indep_think(p, scn["seed"], rules_box[0], st, own_before, a, T, int_before, "m3", last_row,
                              boards)
            # M3 S7.2: a MARKET_EMPTY last order zeroes the depth at its market; M4 S8.2: boards of
            # markets in the window teach newer rows; the window is rewritten last; nothing else
            # of the beliefs changes
            learned_out = sorted(s_ for s_ in ind["learned"] if s_ not in in_window
                                 and own_before.get(s_) != own_after.get(s_))
            board_out = sorted({u for h, u in ind["board_learned"] if u not in in_window
                                and own_before.get(u) != own_after.get(u)})
            eq(written, sorted(set(in_window) | set(learned_out) | set(board_out)),
               label + ": " + a + " rewrites exactly the beliefs of its window, of a failure and of boards")
            for h, u in ind["board_learned"]:
                check(max(abs(centres[h][0] - bx), abs(centres[h][1] - by)) <= R,
                      label + ": a board is read only at a settlement whose centre is in the window (M4 S8.1)")
            for u in board_out:
                b_ = own_after[u]
                srcs = [br for (h, uu), br in boards.items() if uu == u
                        and max(abs(centres[h][0] - bx), abs(centres[h][1] - by)) <= R
                        and br["seenAt"] == b_["seenAt"]]
                check(srcs and (own_before.get(u) is None or int(b_["seenAt"]) > int(own_before[u]["seenAt"]))
                      and {k: v for k, v in srcs[0].items() if k not in ("host", "about")}
                      == {k: v for k, v in b_.items() if k not in ("actorId", "settlementId")},
                      label + ": a belief learned from a board in the window, and only when newer (M4 S8.2)")
            if last_row is not None and last_row["reason"] == MEMPTY:
                lops = [op for st_ in last_row["plan"] for op in st_["ops"]]
                side = {"SELL": "bidDepth", "BUY": "askDepth"}[lops[-1]["kind"]]
                for s_ in learned_out:
                    eq(own_after[s_], dict(own_before[s_], seenAt=str(T),
                                           **{side: dict(own_before[s_][side], **{lops[-1]["resource"]: "0"})}),
                       label + ": the failed market's believed depth becomes 0, seenAt T (M3 S7.2, M4 S8c)")
            else:
                eq(ind["learned"], [], label + ": nothing is learned without a MARKET_EMPTY order")
            org_rows = {}
            for _, (k, r) in st.t["balance"].items():
                org_rows.setdefault(r["actorId"], {})[r["resource"]] = int(r["qty"])
            for s in in_window:
                bd, ad = depth_indep(p, org_rows.get(s, {}), prices_rows[s])
                eq(own_after[s], {"actorId": a, "settlementId": s, "x": str(centres[s][0]), "y": str(centres[s][1]),
                                  "prices": prices_rows[s], "seenAt": str(T),
                                  "bidDepth": {r: str(v) for r, v in bd.items()},
                                  "askDepth": {r: str(v) for r, v in ad.items()}},
                   label + ": the belief is the centre, the current prices and depth, and T (M3 S7.2)")
            keep_out = set(in_window) | set(learned_out) | set(board_out)
            eq({s: r for s, r in own_after.items() if s not in keep_out},
               {s: r for s, r in own_before.items() if s not in keep_out},
               label + ": other beliefs are untouched (M3 S10)")
            log.belief_writes.append((T, a, written))
            log.learned.append((T, a, learned_out))
            log.boards.append((T, a, board_out))
            recorded["intent"] = int_after
            log.thinks.append((T, a, ind))
            # P4 S7: an NPC that chooses craftsell satisfies K (and M >= 1) when it chooses
            if ind["key"].startswith("craftsell:"):
                check(ind["terms"]["K"] and ind["terms"]["M"] >= 1, label + ": craftsell is chosen only under K (P4 S7)")
                CRAFTSELL_CHOSEN.append((label, a, T))
            if ind["key"].startswith("buymat:"):
                buymat_orders["m/%d/%s" % (T, a)] = None
            # the counterfactual Controllers, computed for the scenarios whose checks read them
            if name in COUNTERFACTUALS["pre"]:
                log.pre[T, a] = indep_think(p, scn["seed"], rules_box[0], st, own_before, a, T, None, "pre",
                                            None, boards)
            if name in COUNTERFACTUALS["nolearn"]:
                log.nolearn[T, a] = indep_think(p, scn["seed"], rules_box[0], st, own_before, a, T, int_before,
                                                "nolearn", None, boards)
            if name in COUNTERFACTUALS["noboard"]:
                log.noboard[T, a] = indep_think(p, scn["seed"], rules_box[0], st, own_before, a, T, int_before,
                                                "m3", last_row, {})
            if name in COUNTERFACTUALS["nocommit"]:
                log.nocommit[T, a] = indep_think(p, scn["seed"], rules_box[0], st, own_before, a, T, int_before,
                                                 "nocommit", last_row, boards)
            eq({"plan": ind["plan"], "expiresTick": ind["expiresTick"], "thinkAt": ind["thinkAt"],
                "beliefs": ind["beliefs"], "intent": ind["intent"]}, dict(recorded, beliefs=own_after),
               "%s: %s's think equals the independent Controller" % (label, a))
            # M3 S7.5 typed out: a trade choice sets the intent, a spent or late one ends
            own_now = {r["resource"]: int(r["qty"]) for _, (k, r) in st.t["balance"].items() if r["actorId"] == a}
            if ind["key"].startswith("trade:") and order:
                _, r_, s_, u_ = ind["key"].split(":")
                wmap = {(int(r["x"]), int(r["y"])): r["passable"] is True for _, (kk, r) in st.t["cell"].items()}
                cs = tuple(int(own_after[s_][k]) for k in ("x", "y"))
                cu = tuple(int(own_after[u_][k]) for k in ("x", "y"))
                trip = ind["mdist"][cs] + bfs4(cs, lambda n: wmap.get(n, False))[0][cu]
                until = str(T + tpd + (lw["ticksPerStep"] + 1) * trip)          # M4 S8b
                want_int = {"resource": r_, "from": s_, "to": u_, "untilTick": until}
                trade_choices.add((a, r_, s_, u_, until))
            elif ind["key"].startswith("trade:"):
                want_int = None                 # truncated to a rest: no order, no intent (M3 S11.1)
            elif int_before is None or own_now[int_before["resource"]] == 0 or T > int(int_before["untilTick"]):
                want_int = None
            else:
                # M4 S8b: a live intent holds unless sell:r:to cannot be formed (no belief of
                # to, unreachable, q = 0), typed out here from the updated beliefs
                r_, to_ = int_before["resource"], int_before["to"]
                b_to = own_after.get(to_)
                cxy = (int(b_to["x"]), int(b_to["y"])) if b_to else None
                formable = (b_to is not None and cxy in ind["mdist"]
                            and min(own_now[r_], int(p["market"]["maxTradeQty"]), int(b_to["bidDepth"][r_])) >= 1)
                want_int = int_before if formable else None
                eq((ind["committed"], ind["dropped"]), (formable, not formable),
                   "%s: %s is committed to sell:%s:%s exactly when that sale can be formed (M4 S8b)"
                   % (label, a, r_, to_))
                if formable:
                    eq([k for k, u in ind["cands"]], ["sell:%s:%s" % (r_, to_)],
                       "%s: %s's only candidate is the committed sale, no rest (M4 S8b)" % (label, a))
            eq(int_after, want_int, "%s: %s's intent after the think (M3 S7.5, M4 S8b)" % (label, a))
            in_force = ind["in_force"]
            if in_force is not None:
                r_ = in_force["resource"]
                eq([k for k, u in ind["cands"] if k.startswith("sell:%s:" % r_) and k != "sell:%s:%s" % (r_, in_force["to"])]
                   + [k for k, u in ind["cands"] if k.startswith("trade:")], [],
                   "%s: %s sells its intent resource only at %s and trades nothing while the intent holds"
                   % (label, a, in_force["to"]))
                if order:
                    sells = [op for st_ in order[1]["plan"] for op in st_["ops"]
                             if op["kind"] == "SELL" and op["resource"] == r_]
                    if sells:
                        moves = [op for st_ in order[1]["plan"] for op in st_["ops"] if op["kind"] == "MOVE"]
                        end = (moves[-1]["toX"], moves[-1]["toY"]) if moves else (str(bx), str(by))
                        eq(end, tuple(own_after[in_force["to"]][k] for k in ("x", "y")),
                           "%s: %s's SELL of %s is at the intent's destination" % (label, a, r_))
            if QUICK:
                continue                  # --quick: no perception-boundary re-think (M2 S9, M3 S10, M4 S11)
            pct = perturbed_control(control_names, ct, a, own_before, st, R)
            pmind = pct.get("mind", a)
            pct.put("mind", a, dict(pmind, intent=int_before))
            got = world.think(perturbed_state(state_names, st, a, R), a, T, rules_box[0], world.own_beliefs(pct, a),
                              pct.get("mind", a)["intent"], last_row, world.boards(pct))
            eq({"plan": got["plan"], "expiresTick": got["expiresTick"], "thinkAt": got["thinkAt"],
                "beliefs": got["beliefs"], "intent": got["intent"]}, dict(recorded, beliefs=own_after),
               "%s: %s's order, belief update and intent are unchanged when everything outside its "
               "view differs: other NPCs' beliefs and intents, boards and populations outside the "
               "window (M2 S9, M3 S10, M4 S11)" % (label, a))
    return hook


def orgs_of(scn):
    return ["s/%d" % k for k in range(int(scn["params"]["settlements"]["count"]))]


def g2_record_checks(name, scn, world):
    """M1 S7 and S9 on the records: the daily system job runs first on exactly the
    day-start ticks, with one delta (cause orderId/stage null, ops [], execIndex 0); it
    changes balances and the ledger of grain only, vitals, and market rows (M3 S6); other
    deltas name their order and stage; site rows change only under a WORK; a delta of
    MOVE, TRANSFER, SELL and BUY changes balances and bodies only (M3 S5: trades are
    transfers, no ledger, no fatigue); market rows change only at a day start; the think
    phase leaves no trace in deltas or executed (M2 S6.1)."""
    tpd = int(scn["params"]["calendar"]["ticksPerDay"])
    by_seq = {d["deltaSeq"]: d for d in world.deltas}
    for no, rec in enumerate(world.commits):
        if rec["kind"] != "tick":
            continue
        T = int(rec["tickAfter"])
        label = "%s tick %d" % (name, T)
        sys_jobs = [e for e in rec["executed"] if e["jobId"].startswith("sys/")]
        if T % tpd == 0:
            job = "sys/day/%d" % (T // tpd)
            eq(sys_jobs, rec["executed"][:1], label + ": the system job comes first")
            eq([(e["jobId"], e["outcome"], e["reason"]) for e in sys_jobs], [(job, "ok", None)],
               label + ": exactly one daily system job (M1 S7)")
            if sys_jobs:
                d = by_seq[sys_jobs[0]["deltaSeq"]]
                eq((d["tick"], d["execIndex"], d["cause"], d["ops"]),
                   (str(T), "0", {"jobId": job, "orderId": None, "stage": None}, []),
                   label + ": the daily delta (M1 S7)")
                eq(rec["deltas"][0], sha(b'["delta-v2",' + jcs(d) + b']'), label + ": daily delta is first")
                eq(sorted({c["table"] for c in d["changes"]} - {"balance", "ledger", "market", "population",
                                                                 "site", "vital"}), [],
                   label + ": the daily delta changes balances, the ledger, vitals, prices, population and "
                   "fields only")
                eq(sorted({c["after"]["kind"] for c in d["changes"] if c["table"] == "site"} - {"field"}), [],
                   label + ": the population works fields only (M5 S4a)")
                eq(sorted({c["key"][1] for c in d["changes"] if c["table"] == "balance"}
                          - {"coin", "grain", "tools", "wood"}), [],
                   label + ": the daily delta moves grain, coin (tax), tools (wear) and wood (births) only")
                eq(sorted({c["key"][0] for c in d["changes"] if c["table"] == "balance"
                           and c["key"][1] in ("tools", "wood")} - set(orgs_of(scn))), [],
                   label + ": tools and wood move in the daily job only at the settlements (M5 S4b)")
                eq(sorted({c["key"] for c in d["changes"] if c["table"] == "ledger"} - {"grain", "tools", "wood"}), [],
                   label + ": the daily delta's ledger items are grain's, tools' (wear) and wood's (build)")
                for c in d["changes"]:
                    if c["table"] == "market":
                        eq((sorted(c["before"]), c["before"]["settlementId"], c["after"]["settlementId"]),
                           (["prices", "settlementId"], c["key"], c["key"]), label + ": a market item")
        else:
            eq(sys_jobs, [], label + ": no system job outside a day start")
        for idx, e in enumerate(rec["executed"]):
            check(not e["jobId"].startswith("sys/mind"), label + ": the think phase is not executed")
            if e["deltaSeq"] is None:
                continue
            d = by_seq[e["deltaSeq"]]
            eq((d["execIndex"], d["tick"], d["cause"]["jobId"]), (str(idx), str(T), e["jobId"]),
               label + ": delta execIndex is its executed position")
            tables = {c["table"] for c in d["changes"]}
            if not e["jobId"].startswith("sys/"):
                check(m.is_id(d["cause"]["orderId"]) and m.is_int_string(d["cause"]["stage"]),
                      label + ": an order delta names its order and stage")
                if d["cause"]["orderId"].startswith(("m/", "r/")):
                    eq(d["cause"]["jobId"], d["cause"]["orderId"] + "/" + d["cause"]["stage"],
                       label + ": a mind or routine job is orderId/stage (M2 S5, P2 S8)")
                check("market" not in tables and "population" not in tables,
                      label + ": market and population rows change only at a day start")
                if {op["kind"] for op in d["ops"]} <= {"MOVE", "TRANSFER", "SELL", "BUY"}:
                    check(tables <= {"balance", "body"},
                          label + ": MOVE / TRANSFER / SELL / BUY change balances and bodies only (M3 S5)")
            if any(op["kind"] == "SELL" for op in d["ops"]):
                tgt = {r: int(v) for r, v in scn["params"]["market"]["target"].items()}
                for c in d["changes"]:
                    if (c["table"] == "balance" and c["key"][0].startswith("s/") and c["key"][1] in tgt
                            and c["before"] is not None and int(c["after"]["qty"]) > int(c["before"]["qty"])):
                        check(int(c["after"]["qty"]) <= 2 * tgt[c["key"][1]],
                              label + ": a sale never lifts a market's stock above twice its target (M5 S6)")
            work_sites = {op["site"] for op in d["ops"] if op["kind"] == "WORK"}
            changed = {c["key"] for c in d["changes"] if c["table"] == "site"}
            check(changed <= work_sites or e["jobId"].startswith("sys/day/"),
                  label + ": site rows change only under WORK or by the population's work (M5 S4a)")
            eq(sorted(tables & {"cell", "actor", "npc", "settlement", "law"}), [],
               label + ": cells, actors, npc, settlement and law rows never change (C3 S15)")
            if any(op["kind"] in ("ASSAY", "EXPERIMENT", "APPLY") for op in d["ops"]):
                check(tables <= {"balance", "body", "ledger", "vital"},
                      label + ": ASSAY / EXPERIMENT / APPLY change balances, the ledger, the body and vitals only")


def run_g2(name):
    """Run a g2 scenario with a per-step trace of codes, heads, executed lists and state."""
    scn = load_scenario(scenario_path(name))
    trace = []

    def observe(index, kind, result, world):
        s = world.state
        bal = {}
        for (aid, res), row in s.rows("balance"):
            bal.setdefault(aid, {})[res] = int(row["qty"])
        led = {}
        for res, row in s.rows("ledger"):
            led[res] = (int(row["genesis"]), int(row["sources"]["craft"]), int(row["sources"]["harvest"]),
                        int(row["sinks"]["craft"]), int(row["sinks"]["eat"]), int(row["sinks"]["wear"]),
                        int(row["sinks"]["build"]))
        entry = {"kind": kind, "code": result["code"], "head": world.head(), "result": result,
                 "bal": bal, "led": led,
                 "pos": {k: (int(r["x"]), int(r["y"])) for k, r in s.rows("body")},
                 # (hunger, toolWear, fatigue)
                 "vital": {k: (int(r["hunger"]), int(r["toolWear"]), int(r["fatigue"]))
                           for k, r in s.rows("vital")},
                 "sites": {k: (int(r["stock"]), int(r["asOfDay"])) for k, r in s.rows("site")},
                 "prices": {k: {res: int(v) for res, v in r["prices"].items()} for k, r in s.rows("market")},
                 "beliefs": {(a, sid): ({res: int(v) for res, v in r["prices"].items()}, int(r["seenAt"]))
                             for (a, sid), r in world.control.rows("belief")},
                 "depth": {(a, sid): ({res: int(v) for res, v in r["bidDepth"].items()},
                                      {res: int(v) for res, v in r["askDepth"].items()})
                           for (a, sid), r in world.control.rows("belief")},
                 "intent": {k: r["intent"] for k, r in world.control.rows("mind")},
                 "population": {k: {f: int(v) for f, v in r.items() if f != "settlementId"}
                                for k, r in s.rows("population")},
                 "boards": {(h, u): ({res: int(v) for res, v in r["prices"].items()}, int(r["seenAt"]))
                            for (h, u), r in world.control.rows("board")},
                 "mind": {k: int(r["thinkAt"]) for k, r in world.control.rows("mind")},
                 "orders": {k: (r["status"], r["pc"], r["reason"]) for k, r in world.control.rows("order")},
                 "ready": {k: int(r["readyTick"]) for k, r in s.rows("body")} if world.gen_id == "g2" else {},
                 "routines": {k: r["routine"] for k, r in world.control.rows("muse")} if world.gen_id == "g2" else {},
                 "contracts": {k: r for k, r in world.control.rows("contract")} if world.gen_id == "g2" else {},
                 "orgs": {k: r for k, r in world.control.rows("org")} if world.gen_id == "g2" else {},
                 "props": {k: r for k, r in world.control.rows("proposal")} if world.gen_id == "g2" else {},
                 "auth": {tuple(k): r for k, r in world.control.rows("authority")},
                 "deltas": len(world.deltas)}
        if kind == "tick":
            entry["executed"] = [(e["jobId"], e["outcome"], e["reason"], e["deltaSeq"])
                                 for e in result["executed"]]
        trace.append(entry)

    golden, world = run_scenario(scn, observe)
    return scn, golden, world, trace


def incarnate_checks(name, scn, world):
    """P2 S5 on the records: every incarnate commit, typed out from the text (commit and delta
    shape, the new rows, the population, authority, principal and muse rows, the born item)."""
    p = scn["params"]
    life = int(p["muse"]["lifespanTicks"])
    by_seq = {d["deltaSeq"]: d for d in world.deltas}
    n = 0
    for no, rec in enumerate(world.commits):
        if rec["kind"] != "incarnate":
            continue
        n += 1
        a, label = "m/%d" % n, "%s commit %d (incarnate)" % (name, no)
        t = int(rec["tickBefore"])
        pid, sid = rec["input"]["principalId"], rec["input"]["settlementId"]
        eq((sorted(rec["input"]), rec["tickAfter"]), (["principalId", "settlementId"], str(t)),
           label + ": input {principalId, settlementId}; the tick does not advance")
        ctr = [it["after"] for it in rec["control"] if it["table"] == "counters"][0]
        eq((rec["cutoff"], ctr["incarnations"]), (ctr["acceptSeq"], str(n)), label + ": cutoff, ++incarnations")
        ds = ctr["deltaSeq"]
        eq(rec["executed"], [{"jobId": "sys/incarnate/%d" % n, "outcome": "ok", "reason": None, "deltaSeq": ds}],
           label + ": executed")
        d = by_seq[ds]
        eq((len(rec["deltas"]), d["tick"], d["execIndex"], d["class"], d["cause"], d["ops"], d["rng"]),
           (1, str(t), "0", "S", {"jobId": "sys/incarnate/%d" % n, "orderId": None, "stage": None}, [], []),
           label + ": one delta of class S")
        srow = world.state.get("settlement", sid)
        ch = {(c["table"], jcs(c["key"])): c for c in d["changes"]}
        pop = ch[("population", jcs(sid))]
        b, af = pop["before"], pop["after"]
        eq(af, dict(b, count=str(int(b["count"]) - 1), incarnated=str(int(b["incarnated"]) + 1)),
           label + ": population count - 1, incarnated + 1")
        want = {("actor", jcs(a)): {"actorId": a, "kind": "person", "status": "active",
                                    "capabilities": ["craft", "move", "trade", "transfer", "work"]},
                ("body", jcs(a)): {"actorId": a, "x": srow["x"], "y": srow["y"], "born": str(t),
                                   "end": str(min(t + life, m.INT64_MAX)),           # P2 S12
                                   "readyTick": "0"},                                # P3 S3.1
                ("npc", jcs(a)): {"actorId": a, "home": sid, "controller": "external",
                                  "traits": {k: str(trait_of(scn["seed"], a, k)) for k in ("caution", "diligence", "thrift")}},
                ("vital", jcs(a)): {"actorId": a, "fatigue": "0", "hunger": "0", "toolWear": "0"},
                ("population", jcs(sid)): af}
        for r in RES5:
            want[("balance", jcs([a, r]))] = {"actorId": a, "resource": r, "qty": "0"}
        eq({k: c["after"] for k, c in ch.items()}, want, label + ": the new body's rows (P2 S5)")
        check(all(c["before"] is None for k, c in ch.items() if k[0] != "population"), label + ": new rows")
        ctl = {(c["table"], jcs(c["key"])): c for c in rec["control"]}
        eq(ctl[("authority", jcs([pid, a]))]["after"],
           {"principalId": pid, "actorId": a, "ops": ["cancel", "command"], "fromTick": str(t + 1),
            "untilTick": None, "revision": "0", "grant": None}, label + ": authority from t + 1 (C1 S3.2: grant null)")
        pr = ctl.get(("principal", jcs(pid)))
        check(pr is None or (pr["before"] is None and pr["after"] == {"principalId": pid, "seq": "0"}),
              label + ": a missing principal row is made with seq 0")
        eq(ctl[("muse", jcs(a))]["after"], {"actorId": a, "owner": pid, "expSeq": "1", "routine": None,
                                             "attention": dict(ATT_DEFAULT)}, label + ": the muse row")
        eq(sorted(k[0] for k in ctl), sorted(["authority", "counters", "exp", "muse"] + (["principal"] if pr else [])),
           label + ": control items")
    eq(world.control.get("counters", "counters")["incarnations"], str(n), name + ": counters.incarnations")


def g2_generic_checks(name, scn, golden, world, trace, im):
    """Invariants for every g2 scenario that generates a world.  Returns (genesis totals
    per resource, ThinkLog)."""
    totals = g2_genesis_rows(name, scn, m.World(scn["seed"], scn["params"]), im)
    g = golden["genesis"]
    pdig = sha(b'["params-v1",' + jcs(scn["params"]) + b']')
    eq((g["genDigest"], g["rulesDigest"], g["paramsDigest"]), (GEN2, RULES14, pdig),
       name + ": genesis digests from hand-typed bytes")
    eq(set(g), {"genDigest", "rulesDigest", "paramsDigest", "stateRoot", "controlRoot", "logHead",
                "cells", "settlements", "laws", "grades"}, name + ": golden genesis fields (C3 S14: laws, grades)")
    rs = scn["params"]["research"]
    eq(g["laws"], laws_of(scn["seed"], int(rs["lawPerMille"]), int(rs["lawLossPerMille"]), int(rs["maxLawQty"])),
       name + ": golden laws: m,k -> the law row, pairs without a reaction left out (C3 S14)")
    eq(g["grades"], {k: r["grade"] for k, r in im.sites.items()}, name + ": golden grades: every site's (C3 S14)")
    eq(g["cells"], im.rows(), name + ": golden cells == independent terrain")
    eq(g["settlements"], [[str(x), str(y)] for x, y in im.centres], name + ": golden settlements")
    eq(len(golden["steps"]), len(trace), name + ": one output element per expanded step")
    prev = {"commitNo": "0", "tick": "0", "stateRoot": g["stateRoot"],
            "controlRoot": g["controlRoot"], "logHead": g["logHead"]}
    for i, out in enumerate(golden["steps"]):
        eq(set(out), {"code", "commitNo", "tick", "stateRoot", "controlRoot", "logHead"},
           "%s[%d] golden step fields" % (name, i))
        cur = {k: out[k] for k in prev}
        if out["code"] in (ACC, TICKED, "RULES_SWITCHED", "ADOPTED", INCARNATED):
            eq(int(cur["commitNo"]), int(prev["commitNo"]) + 1, "%s[%d] commitNo +1" % (name, i))
            check(cur["logHead"] != prev["logHead"], "%s[%d] logHead advances" % (name, i))
        else:
            eq(cur, prev, "%s[%d] a refused input leaves the head untouched" % (name, i))
        eq(int(cur["tick"]), int(prev["tick"]) + (out["code"] == TICKED), "%s[%d] tick" % (name, i))
        if out["code"] not in (TICKED, INCARNATED):
            eq(cur["stateRoot"], prev["stateRoot"], "%s[%d] only ticks and incarnations touch state" % (name, i))
        prev = cur
    head = ZERO
    rules_now = RULES14
    delta_rules = []
    for no, rec in enumerate(world.commits):
        if rec["kind"] == "rules":
            rules_now = rec["input"]["rules"]
        eq(rec["rules"], rules_now, "%s commit %d carries the rules digest in effect" % (name, no))
        delta_rules += [rules_now] * len(rec["deltas"])
        eq(m.c1(rec), jcs(rec), "%s commit %d: c1 == independent serialiser" % (name, no))
        head = sha(b'["commit-v2","' + head.encode() + b'",' + jcs(rec) + b']')
        eq(world.commit_hashes[no], head, "%s commit %d hash chain (commit-v2)" % (name, no))
    eq(world.log_head, head, name + " logHead is the last commitHash")
    for n, d in enumerate(world.deltas):
        eq(d["deltaSeq"], str(n + 1), name + " deltaSeq is gapless")
        inc_ = d["cause"]["jobId"].startswith("sys/incarnate/")
        eq((d["class"], d["rng"], d["rules"]), ("S" if inc_ else "V", [], delta_rules[n]),
           name + " delta constants (class S for an incarnation, P2 S5)")
    incarnate_checks(name, scn, world)
    eq(world.state_root(), naive_root("state", world.state, 7), name + " stateRoot vs naive tree")
    eq(world.control_root(), naive_root("control", world.control, 11), name + " controlRoot vs naive tree")
    eq(m.domain_root("state", shuffled_copy(world.state, 3)), world.state_root(),
       name + " stateRoot insensitive to row insertion order")
    log = ThinkLog()
    replay_checks(name, scn, world, g2_commit_hook(name, scn, world, log))
    g2_record_checks(name, scn, world)
    # M3 S11: no NPC builds the same failing market order in two consecutive thinks with an
    # unchanged view (view = everything the think reads, seenAt aside)
    orders = {k: r for k, r in world.control.rows("order")}
    by_actor = {}
    for T, a, d in log.thinks:
        by_actor.setdefault(a, []).append((T, d))
    repeats = []
    for a, seq in by_actor.items():
        for (T1, d1), (T2, d2) in zip(seq, seq[1:]):
            o = orders.get("m/%d/%s" % (T1, a))
            market = d1["plan"] is not None and any(op["kind"] in ("SELL", "BUY")
                                                    for st_ in d1["plan"] for op in st_["ops"])
            if market and o is not None and o["status"] == "failed" and d2["view"] == d1["view"]                     and d2["plan"] == d1["plan"]:
                repeats.append((a, T1, T2))
    eq(repeats, [], name + ": no NPC repeats a failing market order on an unchanged view (M3 S11)")
    response_checks(name, scn, [dict(tr, step=st) for tr, st in zip(trace, expand(scn["steps"]))])
    fin = golden["final"]
    eq(list(fin), ["balances", "bodies", "orders", "receipts", "ledger", "sites", "vital", "npc", "mind",
                   "settlements", "markets", "beliefs", "population", "boards", "muses", "exp", "contracts",
                   "orgs", "proposals", "findings", "inventions", "defs", "knows"],
       name + ": final fields (M1 S8, M2 S7, M3 S8, M4 S9, P2 S10, C1 S12, C2, C3 S14)")
    want_f, want_k = {}, {}
    for (a, f_), r in world.control.rows("finding"):
        want_f.setdefault(a, {})[f_] = r
    for (a, d_), r in world.control.rows("know"):
        want_k.setdefault(a, {})[d_] = r
    eq((fin["findings"], fin["inventions"], fin["defs"], fin["knows"]),
       (want_f, {k: r for k, r in world.control.rows("invention")}, {k: r for k, r in world.control.rows("def")},
        want_k), name + ": final findings, inventions, defs and knows are the rows (C3 S14)")
    eq((fin["orgs"], fin["proposals"]), ({k: r for k, r in world.control.rows("org")},
                                          {k: r for k, r in world.control.rows("proposal")}),
       name + ": final.orgs and final.proposals are the org and proposal rows")
    eq(fin["contracts"], {k: r for k, r in world.control.rows("contract")},
       name + ": final.contracts is contractId -> contract row (C1 S12)")
    check(all(k == r["contractId"] for k, r in fin["contracts"].items()), name + ": keyed by contractId")
    eq(fin["muses"], {k: r for k, r in world.control.rows("muse")}, name + ": final.muses is actorId -> muse row")
    want_exp = {}
    for (a, sq), r in world.control.rows("exp"):
        want_exp.setdefault(a, {})[int(sq)] = r
    eq(fin["exp"], {a: [d[k] for k in sorted(d)] for a, d in want_exp.items()},
       name + ": final.exp is actorId -> its items in seq order (P2 S10)")
    eq(fin["population"], {k: r for k, r in world.state.rows("population")},
       name + ": final.population is settlementId -> the whole population row (M4 S9)")
    want_bd = {}
    for (h, u), r in world.control.rows("board"):
        want_bd.setdefault(h, {})[u] = {"prices": r["prices"], "seenAt": r["seenAt"]}
    eq(fin["boards"], want_bd, name + ": final.boards is host -> about -> {prices, seenAt} (M4 S9)")
    want = {}
    for (a, r), row in world.state.rows("balance"):
        want.setdefault(a, {})[r] = row["qty"]
    eq(fin["balances"], want, name + ": final.balances is actor -> resource -> qty, every row")
    eq(fin["ledger"], {res: row for res, row in world.state.rows("ledger")}, name + ": final.ledger rows")
    eq(fin["vital"], {a: {"fatigue": r["fatigue"], "hunger": r["hunger"], "toolWear": r["toolWear"]}
                      for a, r in world.state.rows("vital")}, name + ": final.vital with fatigue")
    eq(fin["npc"], {a: {"home": r["home"], "controller": r["controller"], "traits": r["traits"]}
                    for a, r in world.state.rows("npc")}, name + ": final.npc")
    eq(fin["mind"], {a: {"thinkAt": r["thinkAt"]} for a, r in world.control.rows("mind")}, name + ": final.mind")
    eq(fin["settlements"], {k: r for k, r in world.state.rows("settlement")}, name + ": final.settlements")
    eq(fin["markets"], {k: {"prices": r["prices"]} for k, r in world.state.rows("market")},
       name + ": final.markets is settlementId -> {prices} (M3 S8)")
    want_b = {}
    for (a, s), r in world.control.rows("belief"):
        want_b.setdefault(a, {})[s] = {"prices": r["prices"], "seenAt": r["seenAt"], "x": r["x"], "y": r["y"]}
    eq(fin["beliefs"], want_b, name + ": final.beliefs is actorId -> settlementId -> {prices, seenAt, x, y}")
    eq(sorted(fin["orders"]), sorted(k for k, _ in world.control.rows("order")),
       name + ": final.orders lists every order, mind orders included")
    acted = {k: {"stock": r["stock"], "asOfDay": r["asOfDay"]} for k, r in world.state.rows("site")
             if r != im.sites[k]}
    eq(fin["sites"], acted, name + ": final.sites lists exactly the sites that differ from genesis")
    for k, r in world.state.rows("site"):
        if k not in fin["sites"]:
            eq(r, im.sites[k], name + ": an unacted site keeps its genesis row " + k)
    for p_, ks in fin["receipts"].items():
        for k, r in ks.items():
            receipt_checks("%s final %s/%s" % (name, p_, k), r, p_)
    if not QUICK:                          # --quick: no second run
        golden2, _ = run_scenario(load_scenario(scenario_path(name)))
        eq(dump_golden(golden2), dump_golden(golden), name + " is deterministic")
    gpath = os.path.join(ROOT, "fixtures", "golden", name + ".json")
    if os.path.exists(gpath):
        with open(gpath, "rb") as f:
            eq(f.read(), dump_golden(golden).encode("utf-8"), name + " golden file is current")
    else:
        print("note: %s has no golden file yet" % name)
    return totals, log


def expect_g2(name, trace, expected):
    """expected: list of (code, tick, executed-or-None), one per expanded step."""
    eq(len(trace), len(expected), name + ": number of steps")
    for i, (tr, ex) in enumerate(zip(trace, expected)):
        code, tick, executed = ex
        eq(tr["code"], code, "%s[%d] code" % (name, i))
        eq(tr["head"]["tick"], str(tick), "%s[%d] tick" % (name, i))
        if executed is not None:
            eq(tr["executed"], executed, "%s[%d] executed" % (name, i))


def BAL(coin, grain, ore, tools, wood):
    return {"coin": coin, "grain": grain, "ore": ore, "tools": tools, "wood": wood}


def PR(grain, ore, tools, wood):
    return {"grain": grain, "ore": ore, "tools": tools, "wood": wood}


def LED(genesis, src_craft=0, harvest=0, sink_craft=0, eat=0, wear=0, build=0):
    return (genesis, src_craft, harvest, sink_craft, eat, wear, build)


def led_rows(led, research=None):
    """The ledger rows of LED tuples; research {res: (sources.transform, sinks.experiment, sinks.transform)} (C3 S4.4),
    0 when not given."""
    return {res: {"resource": res, "genesis": str(v[0]),
                  "sources": {"craft": str(v[1]), "harvest": str(v[2]),
                              "transform": str((research or {}).get(res, (0, 0, 0))[0])},
                  "sinks": {"build": str(v[6]), "craft": str(v[3]), "eat": str(v[4]),
                            "experiment": str((research or {}).get(res, (0, 0, 0))[1]),
                            "transform": str((research or {}).get(res, (0, 0, 0))[2]), "wear": str(v[5])}}
            for res, v in led.items()}


def expect_final_g2(name, golden, balances, ledger, vital, bodies, sites, orders, mind=None,
                    markets=None, beliefs=None, population=None, boards=None):
    """Full final view: balances {actor: BAL}, ledger {res: LED}, vital {person: (hunger,
    toolWear, fatigue)}, bodies {person: (x, y)}, sites {"x,y": (stock, asOfDay)}, orders
    {id: (status, pc, reason)}, mind {actor: thinkAt}, markets {settlement: PR} (every
    market; None: all at the Parameters' prices), beliefs {actor: {settlement: (PR,
    seenAt, x, y)}}."""
    fin = golden["final"]
    eq(fin["balances"], {a: {r: str(q) for r, q in b.items()} for a, b in balances.items()},
       name + ": final balances")
    eq(fin["ledger"], led_rows(ledger), name + ": final ledger")
    eq(fin["vital"], {a: {"fatigue": str(f), "hunger": str(h), "toolWear": str(t)}
                      for a, (h, t, f) in vital.items()}, name + ": final vital")
    eq(fin["bodies"], {a: [str(x), str(y)] for a, (x, y) in bodies.items()}, name + ": final bodies")
    eq(fin["sites"], {k: {"stock": str(s), "asOfDay": str(d)} for k, (s, d) in sites.items()},
       name + ": final sites")
    expect_orders(name, golden, orders)
    eq(fin["mind"], {a: {"thinkAt": str(t)} for a, t in (mind or {}).items()}, name + ": final mind")
    if markets is not None:
        eq(fin["markets"], {s: {"prices": {r: str(v) for r, v in pr.items()}} for s, pr in markets.items()},
           name + ": final markets")
    eq(fin["beliefs"], {a: {s: {"prices": {r: str(v) for r, v in pr.items()}, "seenAt": str(t),
                                "x": str(x), "y": str(y)} for s, (pr, t, x, y) in bs.items()}
                        for a, bs in (beliefs or {}).items()}, name + ": final beliefs")
    if population is not None:
        eq({s: {k: v for k, v in r.items() if k != "settlementId"} for s, r in fin["population"].items()},
           {s: {k: str(v) for k, v in r.items()} for s, r in population.items()}, name + ": final population")
    eq(fin["boards"], {h: {u: {"prices": {r: str(v) for r, v in pr.items()}, "seenAt": str(t)}
                           for u, (pr, t) in us.items()} for h, us in (boards or {}).items()},
       name + ": final boards")


ZB = BAL(0, 0, 0, 0, 0)
DROP = object()


def ok2(job, seq):
    return (job, "ok", None, str(seq))


def seed_tail(tail):
    return "0" * (64 - len(tail)) + tail


def thinks_of(log, actor=None):
    """[(T, actor, key, U)] of the logged thinks (in commit order)."""
    return [(T, a, d["key"], d["U"]) for T, a, d in log.thinks if actor is None or a == actor]


def cands_at(log, T, actor="n/0/1"):
    return [d for T_, a, d in log.thinks if T_ == T and a == actor][0]["cands"]


def unit_checks_g2():
    # digests (P2 S1) and the registry per generator
    eq((m.GEN2_DIGEST, m.RULES14_DIGEST, m.RULES14_ALIAS_DIGEST), (GEN2, RULES14, ALIAS14),
       "g2 v10 / r14 / r14-alias digests from hand-typed bytes (C3 S1)")
    eq(len({GEN, RULES, ALIAS, GEN2, RULES14, ALIAS14, GEN2_V9, RULES13, ALIAS13, RULES12, ALIAS12, RULES11, ALIAS11,
            GEN2_V8, RULES10, ALIAS10, GEN2_V7, RULES9, ALIAS9, GEN2_V6, RULES8, ALIAS8, GEN2_V5, RULES7, ALIAS7,
            GEN2_V4, RULES6, ALIAS6, GEN2_V3, RULES5, ALIAS5, GEN2_V2, RULES4, ALIAS4, RULES3}), 35,
       "thirty-five distinct digests")
    eq(m.G2_REGISTRY, (RULES14, ALIAS14), "the g2 registry is the r14 family (test alias included)")
    with open(os.path.join(HERE, "mwref.py"), "r", encoding="ascii") as f:
        source = f.read()
    for old in ('"r3"', "RULES3", '"r4"', "RULES4", '"r5"', "RULES5", '"r6"', "RULES6", '"r7"', "RULES7",
                '"r8"', "RULES8", '"r9"', "RULES9", '"r10"', "RULES10", '"r11"', "RULES11", '"r12"', "RULES12",
                '"r13"', "RULES13", '"g2-params-v2"',
                '"g2-params-v3"',
                '"g2-params-v4"', '"g2-params-v5"', '"g2-params-v6"', '"g2-params-v7"', '"g2-params-v8"',
                '"g2-params-v9"',
                '"g2", "version": "2"', '"g2", "version": "3"', '"g2", "version": "4"', '"g2", "version": "5"',
                '"g2", "version": "6"', '"g2", "version": "7"', '"g2", "version": "8"', '"g2", "version": "9"'):
        check(old not in source, "mwref.py keeps no g2 v9 / r13 code path (C3 preamble): " + old)
    # the G2 fixture (read-only) equals P2 S2 G2, typed by hand
    with open(os.path.join(ROOT, "fixtures", "g2", "params.json"), "rb") as f:
        fixture = m.strict_parse(f.read())
    eq(m.c1(fixture), G2_PARAMS_CANON, "fixtures/g2/params.json equals P2 S2 G2 (canonical bytes)")
    with open(os.path.join(ROOT, "fixtures", "g2", "seed.txt"), "r", encoding="ascii") as f:
        eq(f.read().strip(), G2_SEED, "fixtures/g2/seed.txt is 0x63 + 1")
    # site strings (M1 S6 / S10)
    for s, ok_ in (("8,2", True), ("0,0", True), ("10,11", True), ("08,2", False), ("8,02", False),
                   ("-1,2", False), ("8,2,0", False), ("8", False), ("8,", False), (",2", False),
                   ("8, 2", False), ("8,2\n", False), ("a,b", False), ("8;2", False),
                   ("9223372036854775807,0", True), ("9223372036854775808,0", False)):
        eq(m.is_site_key(s), ok_, "site string %r" % s)
    lim = m.strict_parse(G2_PARAMS_CANON)["limits"]

    def struct(ops, family, max_trade=10, max_speech=280):
        try:
            if family == "r14":
                m.check_structure({"schema": "command-v1", "key": "k", "actor": "n/0/0", "expiresTick": "9",
                                   "plan": [{"after": "0", "ops": ops}]}, lim, family, max_trade, max_speech, 1000, 1)
            else:
                m.check_structure({"schema": "command-v1", "key": "k", "actor": "n/0/0", "expiresTick": "9",
                                   "plan": [{"after": "0", "ops": ops}]}, lim, family)
            return True
        except m.DeclError:
            return False

    W82 = {"kind": "WORK", "site": "8,2"}
    CR = {"kind": "CRAFT", "recipe": "tools"}
    S1 = {"kind": "SELL", "resource": "grain", "qty": "1"}
    B10 = {"kind": "BUY", "resource": "tools", "qty": "10"}
    SY = {"kind": "SAY", "textB64": "aGk="}
    eq([struct([op], fam) for fam in ("r14", "r2") for op in (W82, CR, S1, B10, SY)],
       [True] * 5 + [False] * 5, "WORK, CRAFT, SELL, BUY and SAY are known to r11 only")
    eq([struct([dict(S1, qty="3")], "r14", 3), struct([dict(S1, qty="4")], "r14", 3)], [True, False],
       "SELL qty is bounded by the world's maxTradeQty")
    for bad, label in (({"kind": "WORK"}, "WORK without site"),
                       ({"kind": "WORK", "site": "8,2", "x": "y"}, "WORK with an extra field"),
                       ({"kind": "WORK", "site": ["8", "2"]}, "site is not a string"),
                       ({"kind": "CRAFT", "recipe": "axe"}, "unknown recipe"),
                       ({"kind": "CRAFT"}, "CRAFT without recipe"),
                       ({"kind": "CRAFT", "recipe": "tools", "n": "2"}, "CRAFT with an extra field"),
                       ({"kind": "work", "site": "8,2"}, "kind is case-sensitive"),
                       (dict(S1, resource="coin"), "SELL coin (M3 S5)"),
                       (dict(B10, resource="coin"), "BUY coin"),
                       (dict(S1, resource="gold"), "SELL of a resource outside the four"),
                       (dict(S1, resource="Grain"), "resource is case-sensitive"),
                       (dict(S1, qty="0"), "qty 0"), (dict(B10, qty="11"), "qty > maxTradeQty 10"),
                       (dict(S1, qty="01"), "qty with a leading zero"), (dict(S1, qty="-1"), "qty -1"),
                       (dict(S1, qty=["1"]), "qty is not a string"),
                       ({"kind": "SELL", "resource": "grain"}, "SELL without qty"),
                       ({"kind": "BUY", "qty": "1"}, "BUY without resource"),
                       (dict(S1, to="s/0"), "SELL with an extra field"),
                       (dict(B10, kind="buy"), "kind buy is case-sensitive")):
        eq(struct([bad], "r14"), False, "r11 structure rejects: " + label)
    unit_say_config(lim, struct)
    # the calendar (M1 S4): G(a, b) by the year cycle equals enumeration
    base = m.strict_parse(G2_PARAMS_CANON)

    def cal(tpd, dpy, dps, gs):
        p = json.loads(json.dumps(base))
        p["calendar"] = {"ticksPerDay": tpd, "daysPerYear": dpy, "daysPerSeason": dps}
        p["laws"]["growingSeasons"] = gs
        return p

    for p in (cal("2", "6", "2", ["0", "2"]), cal("4", "4", "2", ["1"]), cal("3", "1", "1", []),
              cal("1", "3", "1", ["0", "1", "2"]), cal("144", "360", "90", ["0", "1", "2"]),
              cal("5", "4", "1", ["0", "2"]), cal("4", "24", "6", ["0", "1", "2"])):
        c = m.Calendar(p)
        pairs = [(a, b) for a in range(0, 26) for b in range(a, 26)]
        pairs += [(0, 359), (0, 360), (0, 361), (89, 271), (100, 1000), (359, 1081), (5, 5)]
        bad = [(a, b) for a, b in pairs if c.growing_days(a, b) != growing_enum(p, a, b)]
        eq(bad, [], "G(a, b) == enumeration for %s / %s" % (p["calendar"], p["laws"]["growingSeasons"]))
    g = cal("2", "6", "2", ["0", "2"])
    eq([growing_enum(g, 0, 2), growing_enum(g, 2, 3), growing_enum(g, 2, 7), growing_enum(g, 0, 7)],
       [1, 0, 4, 5], "g2-growth calendar: G(0,2)=1, G(2,3)=0, G(2,7)=4, G(0,7)=5 (by hand)")
    # Parameters (M5 S2 = M4 S2 with tax {head, wealthPerMille}): every violation is stage "params"
    def mod(**path_values):
        p = json.loads(json.dumps(base))
        for path, v in path_values.items():
            parts = path.split("__")
            node = p
            for part in parts[:-1]:
                node = node[part]
            if v is DROP:
                del node[parts[-1]]
            else:
                node[parts[-1]] = v
        return p

    def stage(p, seed=G2_SEED):
        try:
            m.validate_params_g2(p)
            if not m.is_hex64(seed):
                return "seed"
            return None
        except m.GenesisError as e:
            return e.stage

    BIG = str(m.INT64_MAX)
    four = lambda v: {"grain": v, "ore": v, "tools": v, "wood": v}      # noqa: E731
    eq(stage(base), None, "G2 params are valid")
    for label, p in (
            ("width 8 height 8", mod(map__width="8", map__height="8")),
            ("lattice 64", mod(map__lattice="64")),
            ("daysPerYear == daysPerSeason", mod(calendar__daysPerYear="90", laws__growingSeasons=["0"])),
            ("empty growingSeasons", mod(laws__growingSeasons=[])),
            ("minSpacing == 2 radius + 1", mod(settlements__minSpacing="11")),
            ("count x npcs == 1000", mod(settlements__count="125")),
            ("fatigueRecovery 0", mod(laws__fatigueRecovery="0")),
            ("sightRadius, ticksPerStep, restTicks 1", mod(laws__sightRadius="1", laws__ticksPerStep="1",
                                                            laws__restTicks="1")),
            ("empty principals", mod(principals={})),
            ("principal with two persons", mod(principals={"p/x": ["n/2/7", "n/0/0"]})),
            ("principal named sys (no slash)", mod(principals={"sys": ["n/0/0"]})),
            ("principal named system/x", mod(principals={"system/x": ["n/0/0"]})),
            ("stepCost 0", mod(laws__stepCost="0")),
            ("priceMin == every price == priceMax", mod(market__price=four("6"), market__priceMin="6",
                                                        market__priceMax="6")),
            ("bidPerMille 1", mod(market__bidPerMille="1")), ("bidPerMille 1000", mod(market__bidPerMille="1000")),
            ("maxTradeQty 1", mod(market__maxTradeQty="1")), ("every target 1", mod(market__target=four("1"))),
            ("no market coin, no stock", mod(market__coin="0", market__stock=four("0"))),
            ("keep 0", mod(keep=dict(four("0"), coin="0"))),
            ("keep.coin 0 (P4 S2)", mod(keep__coin="0")),
            ("keep.coin 2^63-1", mod(keep__coin=BIG)),
            ("market coin total 2^63-1", mod(market__coin=str((m.INT64_MAX - 2400) // 3))),
            ("largest priceMax", mod(market__priceMax=BIG)),
            ("population start 0, no tax", mod(population__start="0", tax__head="0", tax__wealthPerMille="0")),
            ("every interval 1", mod(population__birthEveryDays="1", population__starveDays="1",
                                     population__migrateDays="1", rumour__cellsPerDay="1")),
            ("every per-mille 0", mod(population__grainPerMille="0", population__birthPerMille="0",
                                      population__deathPerMille="0", population__migratePerMille="0")),
            ("death and migration per mille 1000 (the bound)", mod(population__deathPerMille="1000",
                                                                    population__migratePerMille="1000")),
            ("birth and grain per mille above 1000 (no bound)", mod(population__birthPerMille="2000",
                                                                    population__grainPerMille="3000")),
            ("start == max", mod(population__start="100000")), ("max 0, start 0", mod(population__start="0",
                                                                                    population__max="0")),
            ("cellsPerDay 0 (rumours off, M4 S2)", mod(rumour__cellsPerDay="0")),
            ("tax head larger than any coin", mod(tax__head=BIG)),
            ("workPerMille 0", mod(population__workPerMille="0")),
            ("toolWearPerMille 0, woodPerBirth 0", mod(population__toolWearPerMille="0", population__woodPerBirth="0")),
            ("toolWearPerMille 5000 (no bound)", mod(population__toolWearPerMille="5000")),
            ("count x max x workPerMille <= 2^63-1", mod(population__max=str(m.INT64_MAX // 6000),
                                                         population__workPerMille="2000")),
            ("wealthPerMille 1000 (the bound)", mod(tax__wealthPerMille="1000")),
            ("tax {0, 0}", mod(tax__head="0", tax__wealthPerMille="0")),
            ("count x max x 1000 <= 2^63-1", mod(population__max=str(m.INT64_MAX // 3000))),
            ("count x max x grainPerMille <= 2^63-1", mod(population__max=str(m.INT64_MAX // 6000),
                                                          population__grainPerMille="2000")),
            ("mindBudget 1 (P2 S2)", mod(limits__mindBudget="1")),
            ("hearRadius 0", mod(muse__hearRadius="0")),
            ("maxSpeechBytes 1 and 4096 (the bounds)", mod(muse__maxSpeechBytes="4096")),
            ("maxSpeechBytes 1", mod(muse__maxSpeechBytes="1")),
            ("lifespanTicks 1, maxRoutineRuns 1", mod(muse__lifespanTicks="1", muse__maxRoutineRuns="1")),
            ("largest lifespanTicks", mod(muse__lifespanTicks=BIG))):
        eq(stage(p), None, "g2 params accepted: " + label)
    for label, p in (
            ("width 7", mod(map__width="7")), ("lattice 0", mod(map__lattice="0")),
            ("daysPerYear 0", mod(calendar__daysPerYear="0")),
            ("minSpacing == 2 radius", mod(settlements__minSpacing="10")),
            ("oreSpan 0", mod(laws__oreSpan="0")),
            ("sightRadius 0", mod(laws__sightRadius="0")),
            ("ticksPerStep 0", mod(laws__ticksPerStep="0")),
            ("restTicks 0", mod(laws__restTicks="0")),
            ("fatigueRecovery not an IntString", mod(laws__fatigueRecovery="-1")),
            ("missing sightRadius", mod(laws__sightRadius=DROP)),
            ("missing stepCost (the M2 law set)", mod(laws__stepCost=DROP)),
            ("stepCost -1", mod(laws__stepCost="-1")),
            ("M5 content under the v4 schema", mod(schema="g2-params-v4")),
            ("M4 content under the v4 schema", mod(schema="g2-params-v4", tax="1")),
            ("M4 content under the v5 schema", mod(tax="1")),
            ("M3 content under the v3 schema", mod(schema="g2-params-v3", population=DROP, tax=DROP,
                                                   rumour=DROP)),
            ("M3 content under the v4 schema", mod(population=DROP, tax=DROP, rumour=DROP)),
            ("M2 content under the v4 schema", mod(market=DROP, keep=DROP, laws__stepCost=DROP)),
            ("no population", mod(population=DROP)), ("no tax", mod(tax=DROP)), ("no rumour", mod(rumour=DROP)),
            ("population with an extra field", mod(population__adultPerMille="1")),
            ("population without migratePerMille", mod(population__migratePerMille=DROP)),
            ("rumour with an extra field", mod(rumour__speed="1")), ("rumour empty", mod(rumour={})),
            ("birthEveryDays 0", mod(population__birthEveryDays="0")),
            ("starveDays 0", mod(population__starveDays="0")),
            ("migrateDays 0", mod(population__migrateDays="0")),
            ("deathPerMille 1001", mod(population__deathPerMille="1001")),
            ("no workPerMille", mod(population__workPerMille=DROP)), ("workPerMille -1", mod(population__workPerMille="-1")),
            ("no toolWearPerMille", mod(population__toolWearPerMille=DROP)), ("no woodPerBirth", mod(population__woodPerBirth=DROP)),
            ("woodPerBirth -1", mod(population__woodPerBirth="-1")),
            ("count x max x workPerMille exceeds 2^63-1", mod(population__max=str(m.INT64_MAX // 6000 + 1),
                                                              population__workPerMille="2000")),
            ("migratePerMille 1001", mod(population__migratePerMille="1001")),
            ("start > max", mod(population__start="100001")), ("no max", mod(population__max=DROP)),
            ("max not an IntString", mod(population__max="1e5")), ("cellsPerDay -1", mod(rumour__cellsPerDay="-1")),
            ("tax as a string (M4)", mod(tax="1")), ("tax head -1", mod(tax__head="-1")),
            ("tax head 01", mod(tax__head="01")), ("tax without wealthPerMille", mod(tax__wealthPerMille=DROP)),
            ("tax with an extra field", mod(tax__rate="1")), ("wealthPerMille 1001", mod(tax__wealthPerMille="1001")),
            ("wealthPerMille not a string", mod(tax__wealthPerMille=20)),
            ("start not an IntString", mod(population__start="1e2")),
            ("grainPerMille -1", mod(population__grainPerMille="-1")),
            ("count x max x 1000 exceeds 2^63-1", mod(population__max=str(m.INT64_MAX // 3000 + 1))),
            ("count x max x birthPerMille exceeds 2^63-1", mod(population__max=str(m.INT64_MAX // 6000 + 1),
                                                               population__birthPerMille="2000")),
            ("no market", mod(market=DROP)), ("no keep", mod(keep=DROP)),
            ("market with an extra field", mod(market__fee="1")),
            ("market without bidPerMille", mod(market__bidPerMille=DROP)),
            ("keep without wood", mod(keep__wood=DROP)), ("keep without coin (P4 S2)", mod(keep__coin=DROP)),
            ("keep.coin -1", mod(keep__coin="-1")), ("keep.coin 01", mod(keep__coin="01")),
            ("keep with gold", mod(keep__gold="0")),
            ("stock with coin", mod(market__stock__coin="1")), ("price without ore", mod(market__price__ore=DROP)),
            ("target 0", mod(market__target__ore="0")),
            ("price below priceMin", mod(market__priceMin="3")),
            ("price above priceMax", mod(market__priceMax="29")),
            ("priceMin 0", mod(market__priceMin="0")),
            ("priceMin > priceMax", mod(market__price=four("6"), market__priceMin="7", market__priceMax="6")),
            ("bidPerMille 0", mod(market__bidPerMille="0")), ("bidPerMille 1001", mod(market__bidPerMille="1001")),
            ("maxTradeQty 0", mod(market__maxTradeQty="0")),
            ("market coin -1", mod(market__coin="-1")), ("stock not a string", mod(market__stock__grain=["1"])),
            ("keep not an IntString", mod(keep__grain="01")),
            ("market coin total exceeds 2^63-1", mod(market__coin=str((m.INT64_MAX - 2400) // 3 + 1))),
            ("grain total exceeds 2^63-1", mod(market__stock__grain=BIG)),
            ("growingSeasons unordered", mod(laws__growingSeasons=["2", "1"])),
            ("principal names an org", mod(principals={"pA": ["s/0"]})),
            ("principal names npc 8", mod(principals={"pA": ["n/0/8"]})),
            ("reserved principal sys/mind", mod(principals={"sys/mind": ["n/0/0"]})),
            ("reserved principal sys/x", mod(principals={"sys/x": ["n/0/0"]})),
            ("unknown laws field", mod(laws__vision="3")),
            ("limit 0", mod(limits__tickBudget="0")),
            ("v6 content under the v5 schema", mod(schema="g2-params-v5")),
            ("v5 content under the v6 schema", mod(muse=DROP, limits__mindBudget=DROP)),
            ("no muse (P2 S2)", mod(muse=DROP)), ("no mindBudget", mod(limits__mindBudget=DROP)),
            ("mindBudget 0", mod(limits__mindBudget="0")),
            ("mindBudget outside limits", mod(limits__mindBudget=DROP, mindBudget="128")),
            ("muse with an extra field", mod(muse__voice="1")),
            ("muse without hearRadius", mod(muse__hearRadius=DROP)),
            ("lifespanTicks 0", mod(muse__lifespanTicks="0")),
            ("hearRadius -1", mod(muse__hearRadius="-1")),
            ("maxSpeechBytes 0", mod(muse__maxSpeechBytes="0")),
            ("maxSpeechBytes 4097", mod(muse__maxSpeechBytes="4097")),
            ("maxRoutineRuns 0", mod(muse__maxRoutineRuns="0")),
            ("maxRoutineRuns not an IntString", mod(muse__maxRoutineRuns="1e3"))):
        eq(stage(p), "params", "g2 params rejected at stage params: " + label)
    for schema in ("g2-params-v1", "g2-params-v2", "g2-params-v3", "g2-params-v4", "g2-params-v5"):
        try:
            m.World(G2_SEED, mod(schema=schema, muse=DROP, limits__mindBudget=DROP))
            check(False, "no g2 version 1 to 5 world")
        except m.GenesisError as e:
            eq(e.stage, "params", schema + " is rejected at stage params (no v5 code path)")
    # hand-computed G2 v10 cells (M1 S3.1): lattice values from the draws, the formula by hand
    E = lambda i, j: d64g2(G2_SEED, "elev", "%d,%d" % (i, j)) % 1000          # noqa: E731
    Mo = lambda i, j: d64g2(G2_SEED, "moist", "%d,%d" % (i, j)) % 1000        # noqa: E731
    # (30,10), the first settlement centre: i=3 j=1 fx=6 fy=2, L=8: weights 2*6, 6*6, 2*2, 6*2
    eq([E(3, 1), E(4, 1), E(3, 2), E(4, 2)], [616, 96, 801, 376], "G2 elevation lattice around (30,10)")
    eq([Mo(3, 1), Mo(4, 1), Mo(3, 2), Mo(4, 2)], [320, 405, 172, 416], "G2 moisture lattice around (30,10)")
    eq((12 * 616 + 36 * 96 + 4 * 801 + 12 * 376, 18564 // 64, (12 * 320 + 36 * 405 + 4 * 172 + 12 * 416) // 64),
       (18564, 290, 376), "e(30,10) = 290, m 376: plains")
    # (34,23), the second centre: i=4 j=2 fx=2 fy=7: weights 6*1, 2*1, 6*7, 2*7
    eq([E(4, 2), E(5, 2), E(4, 3), E(5, 3)], [376, 534, 424, 11], "G2 elevation lattice around (34,23)")
    eq([Mo(4, 2), Mo(5, 2), Mo(4, 3), Mo(5, 3)], [416, 580, 44, 242], "G2 moisture lattice around (34,23)")
    eq(((6 * 376 + 2 * 534 + 42 * 424 + 14 * 11) // 64, (6 * 416 + 2 * 580 + 42 * 44 + 14 * 242) // 64), (332, 138),
       "e, m (34,23): 21286 div 64, 8892 div 64: plains")
    # (6,19), the third centre: i=0 j=2 fx=6 fy=3: weights 2*5, 6*5, 2*3, 6*3: e exactly 250, the lowest plains
    eq([E(0, 2), E(1, 2), E(0, 3), E(1, 3)], [127, 458, 91, 28], "G2 elevation lattice around (6,19)")
    eq(((10 * 127 + 30 * 458 + 6 * 91 + 18 * 28) // 64, (10 * Mo(0, 2) + 30 * Mo(1, 2) + 6 * Mo(0, 3) + 18 * Mo(1, 3)) // 64),
       (250, 343), "e(6,19) = 16060 div 64 = 250: not water (e < 250 is), plains")
    # (47,31): i=5 j=3 fx=fy=7 (the last lattice column and row, nx=7, ny=5)
    eq([E(5, 3), E(6, 3), E(5, 4), E(6, 4)], [11, 868, 104, 177], "G2 elevation lattice around (47,31)")
    eq([Mo(5, 3), Mo(6, 3), Mo(5, 4), Mo(6, 4)], [242, 621, 277, 612], "G2 moisture lattice around (47,31)")
    eq((11 + 7 * 868 + 7 * 104 + 49 * 177) // 64, 242, "e(47,31) = 15488 div 64 = 242: water")
    eq((E(0, 0), Mo(0, 0), E(1, 1), Mo(1, 1)), (770, 369, 919, 586),
       "lattice points (0,0): e 770: hills; (8,8): e 919: mountain")
    eq([m.terrain_of(e, mo) for e, mo in ((249, 0), (250, 549), (250, 550), (649, 999), (650, 0),
                                          (799, 999), (800, 0))],
       ["water", "plains", "forest", "forest", "hills", "hills", "mountain"], "terrain thresholds")
    # M2 S3.2 / S6.6 draws, typed out
    eq([trait_of(G2_SEED, "n/0/1", n) for n in ("caution", "diligence", "thrift")], [3, 5, 3],
       "traits of n/0/1 in G2")
    eq([trait_of(G2_SEED, "n/2/7", n) for n in ("caution", "diligence", "thrift")], [5, 5, 4],
       "traits of n/2/7 in G2")
    w = m.World(G2_SEED, base)
    eq(w.mind_draw("n/0/1", 1, "harvest:3,2", RULES14),
       mind_draw_indep(G2_SEED, RULES14, "n/0/1", 1, "harvest:3,2"), "mind draw (r8)")
    entity = '["n/0/1","12","trade:wood:s/0:s/1"]'
    eq(w.mind_draw("n/0/1", 12, "trade:wood:s/0:s/1", ALIAS14),
       int(sha(('["draw-v1","' + G2_SEED + '","' + ALIAS14 + '","mind","'
                + entity.replace('"', '\\"') + '","12","0"]').encode())[:16], 16),
       "mind draw under the alias, entity C1([actorId, T, key]) as text")
    # M3 S4: bid = max(1, ask x 900 div 1000), by hand
    eq([w.bid_of(a) for a in (1, 2, 6, 7, 30, 40, 63, 75, 1000)], [1, 1, 5, 6, 27, 36, 56, 67, 900],
       "bids: 1->max(1,0)=1, 2->1, 6->5, 7->6, 30->27, 40->36, 63->56 (56.7), 75->67 (67.5), 1000->900")
    eq([bid_indep(base, a) for a in (1, 2, 6, 7, 30, 40, 63, 75, 1000)], [1, 1, 5, 6, 27, 36, 56, 67, 900],
       "the independent bid agrees")
    # M3 S6 by hand: G = 40; I < G: p + max(1, p (G-I) div 10G); I > G: p - max(1, ...)
    eq([adjust_indep(base, 2, 20, 40), adjust_indep(base, 30, 4, 40), adjust_indep(base, 3, 30, 10),
        adjust_indep(base, 1, 30, 10), adjust_indep(base, 999, 0, 4), adjust_indep(base, 7, 10, 10),
        adjust_indep(base, 500, 400, 40)],
       [3, 32, 2, 1, 1000, 7, 500 - 450], "price steps: +1 minimum, +2, -1 minimum, priceMin, priceMax, "
       "equal, -(500 x 360 div 400 = 450)")
    # M3 S4 / M5 S4 depth by hand: bidDepth = min(coin div bid, max(0, 2 target - stock)),
    # askDepth = stock; a missing row counts 0
    eq(depth_indep(base, {"coin": 200, "grain": 40, "ore": 10, "tools": 4, "wood": 20},
                   {"grain": "2", "ore": "6", "tools": "30", "wood": "4"}),
       ({"grain": 40, "ore": 10, "tools": 4, "wood": 20}, {"grain": 40, "ore": 10, "tools": 4, "wood": 20}),
       "G2 depth: min(200 div 1, 80 - 40), min(200 div 5, 20 - 10), min(200 div 27 = 7, 8 - 4), "
       "min(200 div 3 = 66, 40 - 20); stock")
    eq(depth_indep(base, {"coin": 200, "grain": 79, "ore": 25, "tools": 2, "wood": 40},
                   {"grain": "2", "ore": "6", "tools": "30", "wood": "4"}),
       ({"grain": 1, "ore": 0, "tools": 6, "wood": 0}, {"grain": 79, "ore": 25, "tools": 2, "wood": 40}),
       "the buy ceiling: room 1; none above twice the target (25 > 20); min(7, room 6); room 0 at exactly 40")
    eq(depth_indep(base, {"coin": 56}, {"grain": "10", "ore": "14", "tools": "38", "wood": "12"}),
       ({"grain": 6, "ore": 4, "tools": 1, "wood": 5}, {"grain": 0, "ore": 0, "tools": 0, "wood": 0}),
       "depth: 56 div 9, 56 div 12, 56 div 34, 56 div 10; no stock rows: 0")
    tb = m.Tables(m.STATE_TABLES_G2)
    tb.put("balance", ["s/0", "coin"], {"actorId": "s/0", "resource": "coin", "qty": "56"})
    tb.put("balance", ["s/0", "ore"], {"actorId": "s/0", "resource": "ore", "qty": "5"})
    eq(w.depth_of(tb, "s/0", {"grain": "10", "ore": "14", "tools": "38", "wood": "12"}),
       ({"grain": 6, "ore": 4, "tools": 1, "wood": 5}, {"grain": 0, "ore": 5, "tools": 0, "wood": 0}),
       "the engine's depth agrees (rows missing for grain, tools, wood)")
    tb.put("balance", ["s/0", "ore"], {"actorId": "s/0", "resource": "ore", "qty": "18"})
    eq(w.depth_of(tb, "s/0", {"grain": "10", "ore": "14", "tools": "38", "wood": "12"})[0]["ore"], 2,
       "the engine's depth with the ceiling: min(56 div 12 = 4, 20 - 18 = 2)")
    unit_daily_g2(base, mod)


B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"


def b64_indep(data):
    """RFC 4648 S4 encoding, typed out (no base64 module)."""
    out = []
    for i in range(0, len(data), 3):
        chunk = data[i:i + 3]
        n = int.from_bytes(chunk + b"\0" * (3 - len(chunk)), "big")
        quads = [B64_CHARS[(n >> s) & 63] for s in (18, 12, 6, 0)]
        keep = len(chunk) + 1
        out.append("".join(quads[:keep]) + "=" * (4 - keep))
    return "".join(out)


def unb64_indep(text):
    """The canonical decoding of P2 S6, typed out: groups of four alphabet characters, "=" only as
    the last one or two characters of the last group, zero padding bits.  None if refused."""
    if len(text) % 4 != 0:
        return None
    out = bytearray()
    for g in range(0, len(text), 4):
        quad = text[g:g + 4]
        last = g + 4 == len(text)
        pad = len(quad) - len(quad.rstrip("="))
        if pad > 2 or (pad and not last) or any(c not in B64_CHARS for c in quad[:4 - pad]):
            return None
        vals = [B64_CHARS.index(c) for c in quad[:4 - pad]] + [0] * pad
        n = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3]
        if pad == 2 and n & 0xFFFF or pad == 1 and n & 0xFF:
            return None                                  # a padding bit is set: not canonical
        out += n.to_bytes(3, "big")[:3 - pad]
    return bytes(out)


def utf8_ok_indep(data):
    """Well-formed UTF-8 by decoding the code points and re-encoding them (shortest form), with no
    surrogate and nothing above U+10FFFF."""
    i, cps = 0, []
    while i < len(data):
        b = data[i]
        n = 0 if b < 0x80 else 1 if b >> 5 == 6 else 2 if b >> 4 == 14 else 3 if b >> 3 == 30 else -1
        if n < 0 or (n and i + n >= len(data)):
            return False                       # not a lead byte, or truncated
        cp = b if n == 0 else b & (0x3F >> n)
        for k in range(1, n + 1):
            if data[i + k] >> 6 != 2:
                return False
            cp = (cp << 6) | (data[i + k] & 0x3F)
        shortest = 0 if cp < 0x80 else 1 if cp < 0x800 else 2 if cp < 0x10000 else 3
        if shortest != n or 0xD800 <= cp <= 0xDFFF or cp > 0x10FFFF:
            return False
        cps.append(cp)
        i += n + 1
    return True


def unit_say_config(lim, struct):
    """P2 S6 SAY texts and P2 S7 config-v1 structure, by hand."""
    say = lambda t: struct([{"kind": "SAY", "textB64": t}], "r14")       # noqa: E731
    # by hand: "hi" = 68 69 -> 011010 000110 1001(00) = a G k =; "AB" = 41 42 -> Q U I =
    eq((b64_indep(b"hi"), b64_indep(b"AB"), b64_indep(b"a"), b64_indep(b"abc"), b64_indep(b"")),
       ("aGk=", "QUI=", "YQ==", "YWJj", ""), "the independent Base64 encoder by hand")
    for text, ok_, label in (
            ("aGk=", True, "hi"), ("YQ==", True, "one byte"), ("YWJj", True, "three bytes, no padding"),
            ("AA==", True, "a NUL byte is well-formed UTF-8"), ("8J+YgA==", True, "U+1F600 (4 bytes)"),
            ("ZcyB", True, "e + U+0301: not NFC, allowed"), ("7Z+/", True, "U+D7FF"), ("7oCA", True, "U+E000"),
            ("9I+/vw==", True, "U+10FFFF"), ("4KCA", True, "U+0800"), ("woA=", True, "U+0080"),
            ("", False, "empty: 0 bytes"), ("YQ", False, "no padding"), ("YQ=", False, "short padding"),
            ("YQ===", False, "three = signs"), ("Y===", False, "one character and three ="),
            ("Y Q==", False, "a space"), ("YQ==\\n", False, "an escaped backslash n"), ("YQ==\n", False, "a newline"),
            ("YR==", False, "padding bits set (R = 010001)"), ("YWJ=", False, "padding bits set (J = 001001)"),
            ("QUJ=", False, "AB with a padding bit"), ("-_8=", False, "the URL-safe alphabet"),
            ("YQ==YQ==", False, "padding in the middle"), ("=YQ=", False, "padding first"),
            ("wK8=", False, "C0 AF: overlong /"), ("4ICv", False, "E0 80 AF: overlong /"),
            ("8ICArw==", False, "F0 80 80 AF: overlong /"), ("7aCA", False, "ED A0 80: surrogate U+D800"),
            ("7b+/", False, "ED BF BF: surrogate U+DFFF"), ("9JCAgA==", False, "F4 90 80 80: U+110000"),
            ("9YCAgA==", False, "F5 80 80 80"), ("/w==", False, "FF"), ("gA==", False, "a lone continuation byte"),
            ("4oI=", False, "E2 82: truncated"), ("wg==", False, "C2: truncated")):
        eq(say(text), ok_, "SAY textB64 %r (%s) by hand" % (text, label))
    eq((say(b64_indep(b"x" * 280)), say(b64_indep(b"x" * 281))), (True, False),
       "SAY: 280 bytes = maxSpeechBytes are allowed, 281 are not")
    eq(struct([{"kind": "SAY", "textB64": b64_indep(b"x" * 9)}], "r14", max_speech=8), False,
       "SAY: maxSpeechBytes is the world's")
    for bad, label in (({"kind": "SAY"}, "no textB64"), ({"kind": "SAY", "textB64": ["aGk="]}, "not a string"),
                       ({"kind": "SAY", "textB64": "aGk=", "lang": "en"}, "extra field"),
                       ({"kind": "say", "textB64": "aGk="}, "kind is case-sensitive")):
        eq(struct([bad], "r14"), False, "SAY structure rejects: " + label)
    # the engine's decoding against the independent one: every 4-character string over a small
    # alphabet (with =), and every byte string of length 0..3 over a small byte set
    small = "AQgwB/+=Y"
    diff = []
    for a in small:
        for b in small:
            for c in small:
                for d in small:
                    t = a + b + c + d
                    if m.decode_b64_canonical(t) != unb64_indep(t):
                        diff.append(t)
    eq(diff, [], "Base64: the engine's canonical decoding equals the independent one (6561 strings)")
    vals = (0, 1, 0x3F, 0x80, 0xC0, 0xFF)
    blobs = [bytes(x) for n in range(4) for x in itertools.product(vals, repeat=n)]
    eq([bb for bb in blobs if m.decode_b64_canonical(b64_indep(bb)) != bb or unb64_indep(b64_indep(bb)) != bb],
       [], "Base64: every encoding decodes back to its bytes (both decoders)")
    # UTF-8: the engine's table against the decode-and-re-encode reading and Python's codec
    seqs = [bytes([a]) for a in range(256)] + [bytes([a, b]) for a in range(256) for b in range(0x70, 0xD0)]
    seqs += [bytes([a, b, c]) for a in range(0xE0, 0xF0) for b in range(0x7E, 0xC2) for c in (0x7F, 0x80, 0xBF, 0xC0)]
    seqs += [bytes([a, b, c, d]) for a in range(0xF0, 0xF8) for b in range(0x7E, 0xC2) for c in (0x7F, 0x80, 0xBF)
             for d in (0x80, 0xBF, 0xC0)]

    def py_ok(bb):
        try:
            bb.decode("utf-8")
            return True
        except UnicodeDecodeError:
            return False
    bad = [bb.hex() for bb in seqs if not (m.is_well_formed_utf8(bb) == utf8_ok_indep(bb) == py_ok(bb))]
    eq(bad, [], "UTF-8: the engine's table, the re-encoding reading and Python's codec agree (%d sequences)"
       % len(seqs))
    # config-v1 (P2 S7)
    att = dict(m.DEFAULT_ATTENTION)
    eq(att, {"contract": "notify", "daily": "low", "heard": "notify", "hungerWake": "3", "orderDone": "notify",
             "orderFailed": "wake", "org": "notify", "research": "notify", "routineStopped": "wake"},
       "the default attention (P2 S4.1, C2 S7, C3 S9)")
    rt = {"plan": [{"after": "0", "ops": [{"kind": "SAY", "textB64": "aGk="}]}], "maxRuns": "5",
          "untilTick": "2", "stopIfHungerAtLeast": "1", "everyTicks": "1", "stopAfterFailures": "5"}

    def cfg(payload, limits=lim, step=2):
        try:
            return m.check_structure(payload, limits, "r14", 10, 280, 5, 1, step)
        except m.DeclError:
            return INV
    base_c = {"schema": "config-v1", "key": "c", "actor": "m/1"}
    for payload, want, label in (
            (dict(base_c, attention=att), "config", "attention only"),
            (dict(base_c, routine=rt), "config", "routine only"),
            (dict(base_c, routine=None), "config", "routine null"),
            (dict(base_c, attention=att, routine=rt), "config", "both"),
            (dict(base_c, attention=dict(att, daily="wake", hungerWake="1")), "config", "hungerWake 1"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "WORK", "site": "8,4"}]},
                                                 {"after": "64", "ops": [{"kind": "CRAFT", "recipe": "tools"}]}])),
             "config", "a two-stage plan spanning maxSpanTicks"),
            (base_c, INV, "neither attention nor routine"),
            (dict(base_c, attention=att, note="x"), INV, "extra field"),
            (dict(base_c, attention=None), INV, "attention null"),
            (dict(base_c, key="c c", attention=att), INV, "key is not an Id"),
            (dict(base_c, actor=["m/1"], attention=att), INV, "actor is not an Id"),
            (dict(base_c, attention={k: v for k, v in att.items() if k != "heard"}), INV, "attention without heard"),
            (dict(base_c, attention=dict(att, extra="low")), INV, "attention with an extra field"),
            (dict(base_c, attention=dict(att, daily="high")), INV, "level high"),
            (dict(base_c, attention=dict(att, daily="Low")), INV, "level is case-sensitive"),
            (dict(base_c, attention=dict(att, hungerWake="0")), INV, "hungerWake 0"),
            (dict(base_c, attention=dict(att, hungerWake="01")), INV, "hungerWake 01"),
            (dict(base_c, attention=dict(att, hungerWake="low")), INV, "hungerWake is a count"),
            (dict(base_c, routine=dict(rt, maxRuns="0")), INV, "maxRuns 0"),
            (dict(base_c, routine=dict(rt, maxRuns="6")), INV, "maxRuns 6 > maxRoutineRuns 5"),
            (dict(base_c, routine=dict(rt, untilTick="1")), INV, "untilTick = E"),
            (dict(base_c, routine=dict(rt, untilTick="0")), INV, "untilTick 0"),
            (dict(base_c, routine=dict(rt, stopIfHungerAtLeast="0")), INV, "stopIfHungerAtLeast 0"),
            (dict(base_c, routine=dict(rt, runs="0")), INV, "runs is not part of the envelope"),
            (dict(base_c, routine={k: v for k, v in rt.items() if k != "untilTick"}), INV, "routine without untilTick"),
            (dict(base_c, routine=dict(rt, plan=[])), INV, "empty plan"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "1", "ops": rt["plan"][0]["ops"]}])), INV,
             "stage 0 after 1"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "SAY", "textB64": "YQ"}]}])), INV,
             "a malformed SAY in the plan"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "WORK", "site": "8,4"}]},
                                                 {"after": "65", "ops": [{"kind": "WORK", "site": "8,4"}]}])), INV,
             "span 65 > maxSpanTicks"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "SAY", "textB64": "aGk="}] * 9}])),
             INV, "nine ops > maxOpsPerStage"),
            # P3 S5.1: everyTicks >= 1, 1 <= stopAfterFailures <= maxRuns, both IntStrings, both required
            (dict(base_c, routine=dict(rt, everyTicks="0")), INV, "everyTicks 0"),
            (dict(base_c, routine=dict(rt, everyTicks="01")), INV, "everyTicks 01"),
            (dict(base_c, routine=dict(rt, everyTicks="9223372036854775807")), "config", "everyTicks 2^63 - 1"),
            (dict(base_c, routine=dict(rt, stopAfterFailures="0")), INV, "stopAfterFailures 0"),
            (dict(base_c, routine=dict(rt, stopAfterFailures="6")), INV, "stopAfterFailures 6 > maxRuns 5"),
            (dict(base_c, routine=dict(rt, stopAfterFailures="1")), "config", "stopAfterFailures 1"),
            (dict(base_c, routine=dict(rt, maxRuns="1", stopAfterFailures="1")), "config", "stopAfterFailures = maxRuns"),
            (dict(base_c, routine={k: v for k, v in rt.items() if k != "everyTicks"}), INV, "routine without everyTicks"),
            (dict(base_c, routine={k: v for k, v in rt.items() if k != "stopAfterFailures"}), INV,
             "routine without stopAfterFailures"),
            (dict(base_c, routine=dict(rt, failures="0")), INV, "failures is not part of the envelope"),
            (dict(base_c, routine=dict(rt, lastOrder=None)), INV, "lastOrder is not part of the envelope"),
            # P3 S3.4 in a routine's plan (ticksPerStep 2 here)
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "MOVE", "toX": "1", "toY": "0"},
                                                                       {"kind": "MOVE", "toX": "2", "toY": "0"}]}])),
             INV, "two MOVEs in a stage"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "MOVE", "toX": "1", "toY": "0"}]},
                                                 {"after": "1", "ops": [{"kind": "SAY", "textB64": "aGk="}]}])),
             INV, "after 1 < ticksPerStep behind a MOVE, even before a SAY"),
            (dict(base_c, routine=dict(rt, plan=[{"after": "0", "ops": [{"kind": "MOVE", "toX": "1", "toY": "0"}]},
                                                 {"after": "2", "ops": [{"kind": "MOVE", "toX": "2", "toY": "0"}]}])),
             "config", "after 2 = ticksPerStep behind a MOVE")):
        eq(cfg(payload), want, "config-v1 structure: " + label)
    tight = dict(lim, tickBudget="9", rootBudget="12")
    one4 = {"after": "0", "ops": [{"kind": "SAY", "textB64": "aGk="}] * 4}
    two = [{"after": "0", "ops": [{"kind": "SAY", "textB64": "aGk="}]}, {"after": "1", "ops": [{"kind": "SAY", "textB64": "aGk="}] * 3}]
    # cost(0) of one stage of 4 ops: 1 + 4 + 0 + (4 + 1) = 10 > 9; two stages (1 and 3 ops): cost(0)
    # 1 + 1 + 1 + (4 + 2) = 9 <= 9, rootCost 9 + (1 + 3) = 13 > 12
    eq((m.stage_cost([one4], 0), m.stage_cost(two, 0), m.root_cost(two)), (10, 9, 13), "routine plan costs by hand")
    eq((cfg(dict(base_c, routine=dict(rt, plan=[one4])), tight), cfg(dict(base_c, routine=dict(rt, plan=two)), tight)),
       (INV, INV), "a routine plan is held to cost(0) <= tickBudget and rootCost <= rootBudget")
    try:
        m.check_structure(dict(base_c, attention=att), lim, "r2")
        check(False, "config-v1 is unknown to r2")
    except m.DeclError:
        check(True, "config-v1 is unknown to r2 (g1 worlds)")


def unit_daily_g2(base, mod):
    """M4 S4-S7 by hand on a three-settlement toy day, against the commit hook's daily_indep
    (so the second model of the daily job is itself pinned to hand numbers)."""
    p = mod(population__grainPerMille="1000", population__starveDays="2", population__deathPerMille="50",
            population__birthPerMille="200", population__birthEveryDays="2", population__migrateDays="2",
            population__migratePerMille="500", population__toolWearPerMille="0", population__woodPerBirth="0",
            tax={"head": "1", "wealthPerMille": "0"}, rumour__cellsPerDay="3")
    T = 2 * 144                                   # day 2 of G2's calendar
    bal = {}
    for a, row in (("n/0/0", (0, 1, 0, 0, 0)), ("n/1/0", (5, 0, 0, 0, 0)),
                   ("s/0", (10, 3, 10, 4, 20)), ("s/1", (9, 0, 10, 4, 20)), ("s/2", (0, 20, 10, 4, 20))):
        bal.update({(a, r): q for r, q in zip(RES5, row)})
    zero = {"birthAcc": "0", "toolAcc": "0", "births": "0", "deaths": "0", "migratedIn": "0", "migratedOut": "0"}
    pops = {"s/0": dict(zero, count="5", hungerDays="1"), "s/1": dict(zero, count="1", hungerDays="1"),
            "s/2": dict(zero, count="10", hungerDays="0")}
    prices = {s: {"grain": 2, "ore": 6, "tools": 30, "wood": 4} for s in pops}
    centres = {"s/0": (0, 0), "s/1": (3, 0), "s/2": (0, 9)}
    world_map = {(x, 0): True for x in range(4)}
    world_map.update({(0, y): True for y in range(10)})
    out_bal, eaten, pop_eat, out_pops, out_prices, boards, _, _, _, _ = daily_indep(
        p, T, bal, ["n/0/0", "n/1/0"], {"n/0/0": "s/0", "n/1/0": "s/1"}, pops, prices, {}, centres, world_map)
    # 1 meals: n/0/0 eats its 1 grain, n/1/0 has none.  3 tax: n/0/0 holds 0 coin (no debt),
    #   n/1/0 pays 1 to s/1 (9 -> 10).
    eq((eaten, out_bal["n/0/0", "grain"], out_bal["n/1/0", "coin"], out_bal["s/1", "coin"], out_bal["s/0", "coin"]),
       (1, 0, 4, 10, 10), "toy day: meals, then the head tax (only who can pay)")
    # 4.1 every meal first (need rounded up: (count x 1000 + 999) div 1000 = count): s/0 needs 5,
    #   eats 3 (hunger day 2); s/1 needs 1, eats 0 (day 2); s/2 needs 10, eats 10 (20 -> 10).
    #   13 grain to the ledger's eat with the 1 of n/0/0.
    # 4.2-4.4 s/0: death k = min(5, max(1, 5 x 50 div 1000 = 0)) = 1 -> 4; no birth (hungry);
    #   migration m = 4 x 500 div 1000 = 2 to s/2, the only settlement with more grain (10 > 0;
    #   s/1 has 0, not more), min(2, max 100000 - 10) = 2.  s/1: death k = min(1, max(1, 0)) = 1:
    #   the last person; m = 0.  s/2: not hungry, day 2 mod 2 == 0, count 12 >= 1: birthAcc 0 +
    #   12 x 200 = 2400, b = min(2, max - 12) = 2, birthAcc 400 (the 2 migrants count in s/2's own
    #   birth step, which comes after s/0's migration: M4 S12).
    eq((pop_eat, out_bal["s/0", "grain"], out_bal["s/1", "grain"], out_bal["s/2", "grain"]), (13, 0, 0, 10),
       "toy day: population meals 3 + 0 + 10")
    fields = ("count", "hungerDays", "birthAcc", "births", "deaths", "migratedIn", "migratedOut")
    eq({s: tuple(r[f] for f in fields) for s, r in out_pops.items()},
       {"s/0": ("2", "2", "0", "0", "1", "0", "2"), "s/1": ("0", "2", "0", "0", "1", "0", "0"),
        "s/2": ("14", "0", "400", "2", "0", "2", "0")},
       "toy day: deaths (minimum 1, the last one), migration, accumulated births")
    # 5 prices from the stock after 1-4: grain 0 or 10 < 40: M3 S6 gives 2 + max(1, 0) = 3, but the
    #   affordable price (M4 S8a) is c = coin div (40 - I) = 10 div 40, 10 div 40, 0 div 30 = 0 ->
    #   a = max(priceMin 1, 0) = 1 at all three; ore, tools, wood at target: unchanged.
    eq(out_prices, {s: {"grain": 1, "ore": 6, "tools": 30, "wood": 4} for s in pops}, "toy day: prices (S8a)")
    # 6 rumours: dist(s/0, s/1) = 3 -> iv = max(1, 3 div 3) = 1: written; dist(s/0, s/2) = 9 ->
    #   iv 3, 2 mod 3 != 0; dist(s/1, s/2) = 12 -> iv 4: not written.  Depth after tax and
    #   population: coin 10 div bid (1 -> 1, 6 -> 5, 30 -> 27, 4 -> 3) = 10, 2, 0, 3.
    eq({k: (b["x"], b["y"], b["prices"]["grain"], b["bidDepth"], b["askDepth"]["grain"], b["seenAt"])
        for k, b in boards.items()},
       {("s/0", "s/1"): ("3", "0", "1", {"grain": "10", "ore": "2", "tools": "0", "wood": "3"}, "0", "288"),
        ("s/1", "s/0"): ("0", "0", "1", {"grain": "10", "ore": "2", "tools": "0", "wood": "3"}, "0", "288")},
       "toy day: boards of the pairs whose interval divides the day")
    # The same day with population.max 11 and cellsPerDay 0: s/0's 2 migrants are capped at
    #   11 - 10 = 1; s/2 (11) gets birthAcc 0 + 11 x 200 = 2200, b = min(2, 11 - 11) = 0, birthAcc
    #   200 (whole births beyond max are not kept); no board at all.
    p2 = json.loads(json.dumps(p))
    p2["population"]["max"], p2["rumour"]["cellsPerDay"] = "11", "0"
    _, _, _, pops2, _, boards2, _, _, _, _ = daily_indep(
        p2, T, bal, ["n/0/0", "n/1/0"], {"n/0/0": "s/0", "n/1/0": "s/1"}, pops, prices, {}, centres, world_map)
    eq(({s: tuple(r[f] for f in fields) for s, r in pops2.items()}, boards2),
       ({"s/0": ("3", "2", "0", "0", "1", "0", "1"), "s/1": ("0", "2", "0", "0", "1", "0", "0"),
         "s/2": ("11", "0", "200", "0", "0", "1", "0")}, {}),
       "toy day at max 11: migration and births capped at max - count; cellsPerDay 0: no board")
    # M5 S4a by hand: s/0 (count 5) and s/2 (count 10) work their fields with workPerMille 300: want
    #   (1500 + 999) div 1000 = 2 and (3000 + 999) div 1000 = 3; s/1 (count 1) want 1 but owns no
    #   field.  Fields in key byte order: s/0 "10,1" (avail 0) < "2,1" (stock 1) < "3,1" (stock 5);
    #   s/2 "0,8" (stock 1, asOfDay 0; fieldGrowth 2 x G(0, 2) = 2 x 2 -> 5) < "0,9" (2).  Production
    #   happens before the meals: s/0 got 0 + 1 + 1 = 2 ("3,1" -> 4), s/2 got 3 from "0,8" alone
    #   (5 -> 2), "0,9" untouched.
    p4 = json.loads(json.dumps(p))
    p4["population"]["workPerMille"] = "300"
    field = lambda s_, x, y, st_, day: {"siteId": "%d,%d" % (x, y), "x": str(x), "y": str(y), "kind": "field",  # noqa: E731
                                        "settlement": s_, "stock": str(st_), "asOfDay": str(day)}
    sites4 = {"10,1": field("s/0", 10, 1, 0, 2), "2,1": field("s/0", 2, 1, 1, 2), "3,1": field("s/0", 3, 1, 5, 2),
              "0,8": field("s/2", 0, 8, 1, 0), "0,9": field("s/2", 0, 9, 2, 2)}
    out4 = daily_indep(p4, T, bal, ["n/0/0", "n/1/0"], {"n/0/0": "s/0", "n/1/0": "s/1"}, pops, prices, {},
                       centres, world_map, sites4)
    eq((out4[7], {k: (r["stock"], r["asOfDay"]) for k, r in out4[6].items()}),
       (5, {"10,1": ("0", "2"), "2,1": ("0", "2"), "3,1": ("4", "2"), "0,8": ("2", "2"), "0,9": ("2", "2")}),
       "toy production: 2 + 3 grain over several fields, in key byte order, the empty one untouched")
    # M5 S3 by hand: head 2, wealthPerMille 100 on coin 0, 1, 299 and 7: pay min(c, 2 + c x 100 div 1000)
    p3 = json.loads(json.dumps(p))
    p3["tax"] = {"head": "2", "wealthPerMille": "100"}
    bal3 = dict(bal)
    bal3.update({("n/0/0", "coin"): 0, ("n/1/0", "coin"): 1, ("n/0/0", "grain"): 1})
    people = {"n/0/0": "s/0", "n/1/0": "s/1", "n/0/2": "s/0", "n/1/2": "s/1"}
    bal3.update({("n/0/2", r): 0 for r in RES5})
    bal3.update({("n/1/2", r): 0 for r in RES5})
    bal3[("n/0/2", "coin")], bal3[("n/1/2", "coin")] = 299, 7
    out3 = daily_indep(p3, T, bal3, sorted(people, key=lambda a_: a_.encode()), people, pops, prices, {},
                       centres, world_map)[0]
    eq(([out3[a_, "coin"] for a_ in ("n/0/0", "n/1/0", "n/0/2", "n/1/2")], out3["s/0", "coin"], out3["s/1", "coin"]),
       ([0, 0, 299 - 31, 7 - 2], 10 + 31, 9 + 1 + 2),
       "toy tax: 0 pays 0; 1 owes 2, pays 1; 299 owes 2 + 29 = 31; 7 owes 2 + 0 = 2 (M5 S3)")
    # M4 S8a by hand: bid(a) <= c; lowered when coin is short; priceMin when c x 1000 div 900 < 1
    eq([cap_indep(p, 110, 0, 4, 80), cap_indep(p, 24, 0, 4, 80), cap_indep(p, 32, 4, 40, 2000),
        cap_indep(p, 5, 40, 40, 0), cap_indep(p, 9, 0, 40, 30)],
       [22, 22, 32, 5, 1], "affordable prices: 80 div 4 = 20 -> 22; 24 -> 22; 2000 div 36 = 55 -> 61 "
       "(no cap); at target: none; 30 div 40 = 0 -> priceMin 1")


def check_g2_genesis():
    name = "g2-genesis"
    scn, golden, world, trace = run_g2(name)
    eq((scn["seed"], m.c1(scn["params"])), (G2_SEED, G2_PARAMS_CANON), name + ": G2 seed and params")
    im = IndepMap(scn["seed"], scn["params"])
    totals, _ = g2_generic_checks(name, scn, golden, world, trace, im)
    eq(golden["steps"], [], name + ": no steps")
    rows = golden["genesis"]["cells"]
    eq((len(rows), {len(r) for r in rows}), (32, {48}), name + ": 32 rows of 48 letters")
    eq([rows[10][30], rows[23][34], rows[19][6], rows[31][47], rows[0][0], rows[8][8]], ["p", "p", "p", "w", "h", "m"],
       name + ": cells (30,10) (34,23) (6,19) (the centres), (47,31) (0,0) (8,8)")
    counts = {ch: sum(r.count(ch) for r in rows) for ch in "wpfhm"}
    eq(counts, {"w": 220, "p": 661, "f": 163, "h": 321, "m": 171}, name + ": cells per terrain (g2 v10 draws)")
    eq(golden["genesis"]["settlements"], [["30", "10"], ["34", "23"], ["6", "19"]],
       name + ": settlement centres in settlement order")
    eq((len(im.candidates), len(im.decisions), im.decisions[:3], im.decisions[-1],
        sum(1 for dd in im.decisions if not dd[1])),
       (341, 7, [((30, 10), True, None), ((31, 14), False, 4), ((34, 23), True, 13)], ((6, 19), True, 24), 4),
       name + ": 341 candidates; (6,19) is placed at the 7th decision, after 4 skips (< minSpacing 11)")
    per_kind = {}
    for k, r in world.state.rows("site"):
        per_kind[(r["settlement"], r["kind"])] = per_kind.get((r["settlement"], r["kind"]), 0) + 1
    eq(per_kind, {("s/0", "field"): 93, ("s/0", "mine"): 4, ("s/1", "field"): 97, ("s/1", "mine"): 1,
                  ("s/2", "field"): 55, ("s/2", "mine"): 1, ("s/2", "woodlot"): 5},
       name + ": sites per settlement and kind")
    eq(sorted(golden["genesis"]["laws"]), ["grind,centre", "grind,field", "grind,woodlot", "heat,field", "heat,mine",
                                          "heat,woodlot", "press,centre", "press,field", "press,mine", "soak,field"],
       name + ": ten of sixteen pairs react under lawPerMille 500 (C3 S4.2; rows: the second derivation)")
    eq(sorted(golden["genesis"]["grades"]), sorted(k for k, _ in world.state.rows("site")),
       name + ": golden grades name every site")
    # persons: 24 x coin 100, 24 x grain 6, 3 x 4 tools; markets: 3 x (coin 2000, grain 40, ore 10,
    # tools 4, wood 20) (stock = target, M3 S11)
    eq(totals, {"coin": 2400 + 6000, "grain": 144 + 120, "ore": 30, "tools": 12 + 12, "wood": 60},
       name + ": ledger genesis, the markets' holdings included (M3 S2)")
    eq({t: len(world.state.t[t]) for t in world.state.t},
       {"actor": 27, "balance": 135, "body": 24, "cell": 1536, "law": 10, "ledger": 5, "market": 3, "npc": 24,
        "population": 3, "settlement": 3, "site": 256, "vital": 24}, name + ": state row counts")
    eq((len(world.control.t["mind"]), len(world.control.t["belief"]), len(world.control.t["board"])), (22, 22, 0),
       name + ": 22 internal persons (n/0/0, n/1/0 are external), one belief row each, no board")
    eq((golden["final"]["population"], golden["final"]["boards"]),
       ({s: {"settlementId": s, "count": "100", "hungerDays": "0", "birthAcc": "0", "toolAcc": "0", "births": "0",
             "deaths": "0", "migratedIn": "0", "migratedOut": "0", "incarnated": "0"} for s in ("s/0", "s/1", "s/2")},
        {}), name + ": population 100 per settlement (M4 S3, P2 S5 incarnated 0); no board at genesis")
    eq((golden["final"]["muses"], golden["final"]["exp"]),
       ({"n/0/0": {"actorId": "n/0/0", "owner": "pA", "expSeq": "0", "routine": None, "attention": ATT_DEFAULT},
         "n/1/0": {"actorId": "n/1/0", "owner": "pB", "expSeq": "0", "routine": None, "attention": ATT_DEFAULT}}, {}),
       name + ": the two external persons have muse rows (P2 S4.1), no experience yet")
    eq((golden["final"]["npc"]["n/0/1"], golden["final"]["npc"]["n/2/7"], golden["final"]["npc"]["n/0/0"]["controller"]),
       ({"home": "s/0", "controller": "internal", "traits": {"caution": "3", "diligence": "5", "thrift": "3"}},
        {"home": "s/2", "controller": "internal", "traits": {"caution": "5", "diligence": "5", "thrift": "4"}},
        "external"), name + ": npc rows of n/0/1, n/2/7 and n/0/0")
    eq(golden["final"]["settlements"]["s/1"], {"settlementId": "s/1", "x": "34", "y": "23", "radius": "5"},
       name + ": settlement row s/1")
    p0 = {"grain": "2", "ore": "6", "tools": "30", "wood": "4"}
    eq(golden["final"]["markets"], {s: {"prices": p0} for s in ("s/0", "s/1", "s/2")},
       name + ": three markets at the Parameters' prices")
    eq((golden["final"]["beliefs"]["n/2/7"], sorted(golden["final"]["beliefs"]), golden["final"]["balances"]["s/2"]),
       ({"s/2": {"prices": p0, "seenAt": "0", "x": "6", "y": "19"}},
        sorted(a for a in person_ids(scn["params"]) if a not in ("n/0/0", "n/1/0")),
        {"coin": "2000", "grain": "40", "ore": "10", "tools": "4", "wood": "20"}),
       name + ": n/2/7 believes its home market; the org s/2 holds the market's stock and coin")
    b27 = world.control.get("belief", ["n/2/7", "s/2"])
    eq((b27["bidDepth"], b27["askDepth"], world.control.get("mind", "n/2/7")["intent"]),
       ({"grain": "40", "ore": "10", "tools": "4", "wood": "20"}, {"grain": "40", "ore": "10", "tools": "4", "wood": "20"},
        None), name + ": the genesis belief holds the genesis depth (M3 S7.2); no intent (M3 S7.5)")
    eq(world.state.get("actor", "s/0")["capabilities"], ["trade", "transfer"], name + ": org capabilities")
    eq(golden["final"]["sites"], {}, name + ": no site acted upon")
    coords = [(x, y) for y in range(32) for x in range(48)]
    rev = m.World(scn["seed"], scn["params"], cell_order=list(reversed(coords)))
    eq((rev.state_root(), rev.control_root(), rev.log_head),
       (golden["genesis"]["stateRoot"], golden["genesis"]["controlRoot"], golden["genesis"]["logHead"]),
       name + ": reversed cell order")
    return golden


def check_g2_terrain():
    expected = {
        "g2-terrain-a": ([(2, 4)], None),
        "g2-terrain-b": ([(3, 6), (9, 2)], None),
        "g2-terrain-c": ([(2, 2), (5, 2), (1, 9)],
                         [((2, 2), True, None), ((4, 4), False, 2), ((5, 2), True, 3), ((2, 1), False, 1),
                          ((4, 3), False, 1), ((5, 4), False, 2), ((3, 1), False, 1), ((1, 9), True, 7)]),
        "g2-terrain-d": ([(1, 6), (5, 5)], None),
    }
    for name, (centres, decisions) in expected.items():
        scn, golden, world, trace = run_g2(name)
        im = IndepMap(scn["seed"], scn["params"])
        g2_generic_checks(name, scn, golden, world, trace, im)
        eq(im.centres, centres, name + ": settlement centres (independent derivation)")
        if decisions is not None:
            eq(im.decisions, decisions, name + ": draw order; (5,2) is picked at exactly minSpacing 3, after a "
               "skip at Chebyshev 2 and before skips at 1 (< minSpacing 3)")
        W, Hh = int(scn["params"]["map"]["width"]), int(scn["params"]["map"]["height"])
        eq((len(golden["genesis"]["cells"]), {len(r) for r in golden["genesis"]["cells"]}),
           (Hh, {W}), name + ": cells is height rows of width letters")
        eq(golden["final"]["mind"], {a: {"thinkAt": "1"} for a in person_ids(scn["params"]) if a != "n/0/0"},
           name + ": every person but pA's n/0/0 is internal; nobody has thought yet")
        eq(sorted(golden["final"]["beliefs"]), sorted(a for a in person_ids(scn["params"]) if a != "n/0/0"),
           name + ": every internal person holds the belief of its home market")
    eq(letters_of("g2-terrain-a"), "wfph" + "m", "g2-terrain-a: all five terrains occur")
    eq(IndepMap(seed_tail("2"), load_scenario(scenario_path("g2-terrain-d"))["params"]).centres[0][0], 1,
       "g2-terrain-d: the first centre at x == radius")
    imc = IndepMap(seed_tail("6"), load_scenario(scenario_path("g2-terrain-c"))["params"])
    eq((imc.nx, imc.ny), (4, 5), "g2-terrain-c: lattice 4 x 5")
    for name, stage_ in (("g2-terrain-fail", "settlements"), ("g2-terrain-params", "params")):
        scn = load_scenario(scenario_path(name))
        golden, world = run_scenario(scn)
        eq(golden, {"name": name, "genesisError": "INVALID_PARAMS", "stage": stage_},
           name + ": genesis-failure golden form")
        eq(world, None, name + ": no world")
        eq(scn["steps"], [], name + ": no steps")
        gpath = os.path.join(ROOT, "fixtures", "golden", name + ".json")
        if os.path.exists(gpath):
            with open(gpath, "rb") as f:
                eq(f.read(), dump_golden(golden).encode("utf-8"), name + " golden file is current")
        golden2, _ = run_scenario(load_scenario(scenario_path(name)))
        eq(dump_golden(golden2), dump_golden(golden), name + " is deterministic")
    scn = load_scenario(scenario_path("g2-terrain-fail"))
    imf = IndepMap(scn["seed"], scn["params"])
    eq((len(imf.candidates), imf.centres, imf.ok), (26, [(5, 5)], False),
       "g2-terrain-fail: 26 candidates, only (5,5) placed")
    check(max(max(abs(c[0] - 5), abs(c[1] - 5)) for c in imf.candidates) < 5,
          "g2-terrain-fail: every candidate within Chebyshev 4 of (5,5)")
    scn = load_scenario(scenario_path("g2-terrain-params"))
    ok_params = json.loads(json.dumps(scn["params"]))
    ok_params["settlements"]["minSpacing"] = "5"
    eq(ok_params, load_scenario(scenario_path("g2-terrain-b"))["params"],
       "g2-terrain-params differs from g2-terrain-b in minSpacing only")
    try:
        m.validate_params_g2(load_scenario(scenario_path("g2-terrain-fail"))["params"])
        check(True, "g2-terrain-fail has valid Parameters: its failure is the placement")
    except m.GenesisError:
        check(False, "g2-terrain-fail must have valid Parameters")


def letters_of(name):
    scn = load_scenario(scenario_path(name))
    im = IndepMap(scn["seed"], scn["params"])
    return "".join(ch for ch in "wfphm" if any(ch in row for row in im.rows()))


INERT_PRICES = {"grain": 1, "ore": 1, "tools": 1, "wood": 1}


def check_g2_work():
    name = "g2-work"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    eq(im.centres, [(7, 2)], name + ": centre (7,2)")
    eq([im.letter[c] for c in ((8, 2), (6, 2), (8, 3), (9, 3))], ["p", "f", "h", "h"],
       name + ": field (8,2), woodlot (6,2), mines (8,3) (9,3)")
    eq((im.sites["8,2"]["stock"], im.sites["6,2"]["stock"], im.sites["8,3"]["stock"]), ("5", "6", "4"),
       name + ": fieldCap div 2 = 5, timberCap 6, mine oreMin 4 (oreSpan 1)")
    eq("7,2" in im.sites, False, name + ": the centre has no site row")
    A, B, C = "n/0/0", "n/0/1", "n/0/2"
    # P3: a MOVE and the WORK after it are two stages a tick apart (ticksPerStep 1); a stage holding a
    # MOVE and a WORK (ax3) is refused; o/4's WORK waits 3 ticks after its MOVE
    expect_g2(name, trace, [
        (ACC, 0, None), (ACC, 0, None), (ACC, 0, None), (INV, 0, None), (INV, 0, None), (INV, 0, None),
        (INV, 0, None),
        (TICKED, 1, [ok2("j/1/0", 1), failed("j/2/0", NA), failed("j/3/0", NA)]),
        (ACC, 1, None),
        (TICKED, 2, [ok2("j/1/1", 2), ok2("j/4/0", 3)]),
        (ACC, 2, None),
        (TICKED, 3, [ok2("j/5/0", 4)]),
        (ACC, 3, None), (ACC, 3, None),
        (TICKED, 4, [ok2("sys/day/1", 5), ok2("j/6/0", 6), ok2("j/7/0", 7)]),
        (TICKED, 5, [failed("j/4/1", DEP), ok2("j/6/1", 8), ok2("j/7/1", 9)]),
        (ACC, 5, None), (ACC, 5, None),
        (TICKED, 6, [ok2("j/8/0", 10), ok2("j/9/0", 11)]),
        (ACC, 6, None), (ACC, 6, None),
        (TICKED, 7, [failed("j/10/0", DEP), failed("j/11/0", DEP)]),
        (ACC, 7, None),
        (TICKED, 8, [ok2("sys/day/2", 12), ok2("j/12/0", 13)]),
        (TICKED, 9, []), (TICKED, 10, []), (TICKED, 11, []), (TICKED, 12, [ok2("sys/day/3", 14)]),
        (ACC, 12, None),
        (TICKED, 13, [ok2("j/13/0", 15)]), (TICKED, 14, [ok2("j/13/1", 16)]), (TICKED, 15, [ok2("j/13/2", 17)]),
    ])
    t = trace
    # vital tuples are (hunger, toolWear, fatigue); WORK tires by 1, a day start recovers 1
    eq((t[7]["bal"][A]["grain"], t[7]["pos"][A], t[7]["vital"][A], t[7]["sites"]["8,2"], t[7]["ready"][A]),
       (5, (8, 2), (0, 0, 0), (5, 0), 2), name + " T=1: A walks (readyTick 2), nothing harvested yet")
    eq((t[9]["bal"][A]["grain"], t[9]["vital"][A], t[9]["sites"]["8,2"], t[9]["led"]["grain"], t[9]["pos"][B]),
       (9, (0, 1, 1), (1, 0), LED(15, harvest=4), (8, 2)), name + " T=2: WORK with a tool: 2 + 2 of 5; B walks")
    eq((t[11]["bal"][A]["grain"], t[11]["vital"][A], t[11]["sites"]["8,2"]),
       (10, (0, 2, 2), (0, 0)), name + " T=3: q = min(stock 1, y 4)")
    eq(({a: t[14]["bal"][a]["grain"] for a in (A, B, C)}, t[14]["led"]["grain"], t[14]["vital"][A],
        t[14]["pos"][A], t[14]["pos"][C]),
       ({A: 9, B: 4, C: 4}, LED(15, harvest=5, eat=3), (0, 2, 1), (8, 3), (6, 2)),
       name + " T=4: daily meal, A's fatigue 2 - 1; A and C walk")
    eq((t[15]["bal"][A], t[15]["vital"][A], t[15]["sites"]["8,3"], t[15]["sites"]["8,2"], t[15]["led"]["tools"],
        t[15]["led"]["ore"]),
       (BAL(10, 9, 3, 0, 0), (0, 0, 2), (1, 1), (0, 0), LED(2, wear=1), LED(0, harvest=3)),
       name + " T=5: B's DEPLETED does not rewrite (8,2); A's tool wears out on its third use (ore 1 + 2)")
    eq((t[15]["bal"][C]["wood"], t[15]["vital"][C], t[15]["sites"]["6,2"]),
       (3, (0, 1, 1), (3, 1)), name + " T=5: woodlot at cap, 3 of 6")
    eq((t[18]["bal"][A]["ore"], t[18]["vital"][A], t[18]["sites"]["8,3"], t[18]["bal"][C]["wood"], t[18]["vital"][C],
        t[18]["sites"]["6,2"]),
       (4, (0, 0, 3), (0, 1), 6, (0, 2, 2), (0, 1)), name + " T=6: the mine without a tool gives 1; the woodlot's last 3")
    eq({k: v for k, v in t[21].items() if k in ("bal", "sites", "led", "vital", "pos")},
       {k: v for k, v in t[18].items() if k in ("bal", "sites", "led", "vital", "pos")},
       name + " T=7: two DEPLETED orders change nothing")
    eq((t[23]["bal"][C], t[23]["vital"][C], t[23]["sites"]["6,2"], t[23]["led"]["tools"], t[23]["led"]["wood"],
        t[23]["led"]["grain"]),
       (BAL(10, 3, 0, 0, 7), (0, 0, 2), (0, 2), LED(2, wear=2), LED(0, harvest=7), LED(15, harvest=5, eat=6)),
       name + " T=8: the woodlot regrew 1 in a day (any season); C's tool gone on its third use")
    eq((t[31]["pos"][B], t[31]["bal"][B], t[31]["sites"]["6,2"], t[31]["led"]["wood"], t[31]["led"]["grain"],
        [t[i]["pos"][B] for i in (29, 30)]),
       ((6, 2), BAL(10, 2, 0, 0, 1), (0, 3), LED(0, harvest=8), LED(15, harvest=5, eat=9), [(7, 2), (6, 2)]),
       name + " T=13..15: B walks one cell a tick and takes the 1 regrown on day 3; no tool: yield 1")
    eq({tr["prices"]["s/0"] == INERT_PRICES for tr in t}, {True}, name + ": the inert market never moves")
    expect_final_g2(name, golden,
                    balances={A: BAL(10, 7, 4, 0, 0), B: BAL(10, 2, 0, 0, 1), C: BAL(10, 2, 0, 0, 7), "s/0": ZB},
                    ledger={"coin": LED(30), "grain": LED(15, harvest=5, eat=9), "ore": LED(0, harvest=4),
                            "tools": LED(2, wear=2), "wood": LED(0, harvest=8)},
                    vital={A: (0, 0, 1), B: (0, 0, 1), C: (0, 0, 1)},
                    bodies={A: (8, 3), B: (6, 2), C: (6, 2)},
                    sites={"6,2": (0, 3), "8,2": (0, 0), "8,3": (0, 1)},
                    orders={"o/1": ("completed", "2", None), "o/2": ("failed", "0", NA),
                            "o/3": ("failed", "0", NA), "o/4": ("failed", "1", DEP),
                            "o/5": ("completed", "1", None), "o/6": ("completed", "2", None),
                            "o/7": ("completed", "2", None), "o/8": ("completed", "1", None),
                            "o/9": ("completed", "1", None), "o/10": ("failed", "0", DEP),
                            "o/11": ("failed", "0", DEP), "o/12": ("completed", "1", None),
                            "o/13": ("completed", "3", None)},
                    markets={"s/0": INERT_PRICES})
    expect_receipts(name, golden, {
        "pA": {"a1": cr("completed", 1, 2), "a2": cr("completed", 2, 1), "a3": cr("completed", 3, 2),
               "a4": cr("completed", 4, 1), "a5": cr("failed", 5, 0)},
        "pB": {"b1": cr("failed", 1, 0), "b2": cr("failed", 2, 1), "b3": cr("completed", 3, 3)},
        "pC": {"c1": cr("failed", 1, 0), "c2": cr("completed", 2, 2), "c3": cr("completed", 3, 1),
               "c4": cr("failed", 4, 0), "c5": cr("completed", 5, 1)}})
    eq([world.state.get("body", a)["readyTick"] for a in (A, B, C)], ["7", "16", "9"],
       name + ": final readyTick: the last body op + 1 (WORK)")
    d5, d9, d13 = world.deltas[4], world.deltas[8], world.deltas[12]
    eq([(c["table"], c["key"]) for c in d5["changes"]],
       [("balance", [A, "grain"]), ("balance", [B, "grain"]), ("balance", [C, "grain"]), ("ledger", "grain"),
        ("vital", A)],
       name + ": daily delta items (A's fatigue 2 -> 1 recovers; B and C are at 0; no price moves)")
    eq([(c["table"], c["key"]) for c in d9["changes"]],
       [("balance", [C, "wood"]), ("body", C), ("ledger", "wood"), ("site", "6,2"), ("vital", C)],
       name + ": a WORK's delta items, the body's readyTick included (P3 S3.2)")
    site_item = [c for c in d9["changes"] if c["table"] == "site"][0]
    eq((site_item["before"]["stock"], site_item["before"]["asOfDay"], site_item["after"]["stock"],
        site_item["after"]["asOfDay"]), ("6", "0", "3", "1"), name + ": settle then subtract, one item")
    body_item = [c for c in d9["changes"] if c["table"] == "body"][0]
    eq((body_item["before"], body_item["after"]),
       ({"actorId": C, "x": "6", "y": "2", "born": "0", "end": "1000000000", "readyTick": "5"},
        {"actorId": C, "x": "6", "y": "2", "born": "0", "end": "1000000000", "readyTick": "6"}),
       name + ": WORK at T=5 sets readyTick 6")
    eq([(c["table"], c["key"]) for c in d13["changes"]],
       [("balance", [C, "tools"]), ("balance", [C, "wood"]), ("body", C), ("ledger", "tools"), ("ledger", "wood"),
        ("site", "6,2"), ("vital", C)], name + ": the wearing WORK's delta items")
    vital_item = [c for c in d13["changes"] if c["table"] == "vital"][0]
    eq((vital_item["before"]["fatigue"], vital_item["after"]["fatigue"], vital_item["after"]["toolWear"]),
       ("1", "2", "0"), name + ": a WORK tires by 1; the worn tool resets toolWear")


def check_g2_growth():
    name = "g2-growth"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    eq((im.sites["8,2"]["stock"], im.sites["7,1"]["stock"], im.sites["6,2"]["stock"], im.sites["5,2"]["kind"]),
       ("4", "4", "5", "woodlot"), name + ": fields 9 div 2 = 4, woodlot at cap 5")
    A, B = "n/0/0", "n/0/1"
    day = lambda n, s: ok2("sys/day/%d" % n, s)   # noqa: E731
    # P3: every MOVE and WORK is its own stage, a tick apart (ticksPerStep 1)
    expect_g2(name, trace, [
        (ACC, 0, None), (ACC, 0, None),
        (TICKED, 1, [ok2("j/1/0", 1), ok2("j/2/0", 2)]),
        (TICKED, 2, [day(1, 3), ok2("j/1/1", 4), ok2("j/2/1", 5)]), (TICKED, 3, []), (TICKED, 4, [day(2, 6)]),
        (TICKED, 5, []),
        (ACC, 5, None), (ACC, 5, None), (ACC, 5, None),
        (TICKED, 6, [day(3, 7), failed("j/3/0", DEP), ok2("j/4/0", 8), failed("j/5/0", NA)]),
        (TICKED, 7, []),
        (ACC, 7, None),
        (TICKED, 8, [day(4, 9), ok2("j/6/0", 10)]), (TICKED, 9, []), (TICKED, 10, [day(5, 11)]),
        (TICKED, 11, []), (TICKED, 12, [day(6, 12)]), (TICKED, 13, []),
        (ACC, 13, None),
        (TICKED, 14, [day(7, 13), ok2("j/7/0", 14)]),
        (ACC, 14, None),
        (TICKED, 15, [ok2("j/8/0", 15)]), (TICKED, 16, [day(8, 16), ok2("j/8/1", 17)]), (TICKED, 17, [ok2("j/8/2", 18)]),
        (ACC, 17, None),
        (TICKED, 18, [day(9, 19), ok2("j/9/0", 20)]), (TICKED, 19, []),
    ])
    t = trace
    eq((t[2]["sites"]["8,2"], t[2]["sites"]["6,2"], t[2]["pos"][A], t[2]["pos"][B]),
       ((4, 0), (5, 0), (8, 2), (6, 2)), name + " T=1: both walk, nothing taken yet")
    eq((t[3]["sites"]["8,2"], t[3]["sites"]["6,2"], t[3]["bal"][A]["grain"], t[3]["bal"][B]["wood"],
        t[3]["vital"][A], t[3]["vital"][B]),
       ((0, 1), (0, 1), 25, 5, (0, 1, 1), (0, 1, 1)),
       name + " T=2 day 1: the field 4 + 2 x G(0,1) = 6 and the woodlot 5 taken whole; A ate first (20 - 1 + 6)")
    eq((t[5]["vital"][A], t[5]["vital"][B]), ((0, 1, 0), (0, 1, 0)), name + " T=4: fatigue 1 - 2 -> 0")
    eq((t[10]["sites"]["8,2"], t[10]["sites"]["6,2"], t[10]["bal"][B]["wood"], t[10]["sites"]["5,2"], t[10]["pos"][A]),
       ((0, 1), (0, 3), 7, (5, 0), (8, 2)),
       name + " T=6 day 3: G(1,3) = 0 -> DEPLETED, not rewritten, nobody moved; woodlot +2 in any season")
    eq((t[13]["sites"]["8,2"], t[13]["bal"][A]["grain"]), ((0, 4), 24),
       name + " T=8 day 4: G(1,4) = 1 (day 4 is season 2): 2; A ate 3 more")
    eq((t[20]["sites"]["8,2"], t[20]["bal"][A]["grain"]), ((0, 7), 27), name + " T=14 day 7: G(4,7) = 3 -> 6")
    eq((t[24]["sites"]["7,1"], t[24]["pos"][A], t[24]["bal"][A]["grain"], t[24]["vital"][A]),
       ((0, 8), (7, 1), 35, (0, 4, 1)),
       name + " T=17 day 8: untouched (7,1): 4 + 2 x G(0,8)=5 = 14 -> cap 9")
    eq((t[26]["sites"]["6,2"], t[26]["bal"][B]["wood"]), ((0, 9), 12),
       name + " T=18 day 9: woodlot 6 days -> cap 5")
    expect_final_g2(name, golden,
                    balances={A: BAL(0, 34, 0, 1, 0), B: BAL(0, 11, 0, 1, 12), "s/0": ZB},
                    ledger={"coin": LED(0), "grain": LED(40, harvest=23, eat=18), "ore": LED(0),
                            "tools": LED(2), "wood": LED(0, harvest=12)},
                    vital={A: (0, 4, 0), B: (0, 3, 1)},
                    bodies={A: (7, 1), B: (6, 2)},
                    sites={"6,2": (0, 9), "7,1": (0, 8), "8,2": (0, 7)},
                    orders={"o/1": ("completed", "2", None), "o/2": ("completed", "2", None),
                            "o/3": ("failed", "0", DEP), "o/4": ("completed", "1", None),
                            "o/5": ("failed", "0", NA), "o/6": ("completed", "1", None),
                            "o/7": ("completed", "1", None), "o/8": ("completed", "3", None),
                            "o/9": ("completed", "1", None)},
                    markets={"s/0": INERT_PRICES})
    g3 = golden["final"]["receipts"]["pA"]["g3"]
    eq((g3["status"], g3["reason"], g3["pc"], g3["stageCount"], g3["resultTick"], g3["deltaCount"]),
       ("failed", DEP, "0", "3", "6", "0"),
       name + ": g3's dry run tries its WORK at T=6, not at its own tick (M1 S10)")
    site_items = [(d["tick"], c["key"]) for d in world.deltas for c in d["changes"] if c["table"] == "site"]
    eq(site_items, [("2", "8,2"), ("2", "6,2"), ("6", "6,2"), ("8", "8,2"), ("14", "8,2"), ("17", "7,1"),
                    ("18", "6,2")], name + ": site rows are written only by successful WORKs")


def check_g2_daily():
    name = "g2-daily"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    A, B = "n/0/0", "n/0/1"
    day = lambda n, s: ok2("sys/day/%d" % n, s)   # noqa: E731
    expect_g2(name, trace, [
        (ACC, 0, None), (TICKED, 1, [ok2("j/1/0", 1)]),
        (ACC, 1, None), (TICKED, 2, [ok2("j/2/0", 2)]),
        (TICKED, 3, [day(1, 3)]), (TICKED, 4, []), (TICKED, 5, []),
        (ACC, 5, None),
        (TICKED, 6, [day(2, 4), failed("j/3/0", INS)]), (TICKED, 7, []), (TICKED, 8, []),
        (ACC, 8, None),
        (TICKED, 9, [day(3, 5), ok2("j/4/0", 6)]), (TICKED, 10, []), (TICKED, 11, []),
        (TICKED, 12, [day(4, 7)]),
        (ACC, 12, None), (TICKED, 13, [ok2("j/5/0", 8)]),
        (ACC, 13, None), (TICKED, 14, [ok2("j/6/0", 9)]),
        (TICKED, 15, [day(5, 10)]), (TICKED, 16, []), (TICKED, 17, []), (TICKED, 18, [day(6, 11)]),
        (TICKED, 19, []), (TICKED, 20, []),
        (ACC, 20, None), (ACC, 20, None),
        (TICKED, 21, [day(7, 12), ok2("j/7/0", 13)]), (TICKED, 22, [ok2("j/8/0", 14)]),
        (TICKED, 23, []), (TICKED, 24, [day(8, 15)]), (TICKED, 25, []),
    ])
    t = trace
    gh = lambda i: (t[i]["bal"][A]["grain"], t[i]["vital"][A][0], t[i]["bal"][B]["grain"], t[i]["vital"][B][0])  # noqa: E731
    eq(gh(3), (2, 0, 1, 0), name + " T=2: A harvested 1")
    eq(gh(4), (1, 0, 0, 0), name + " T=3 day 1: both eat")
    eq(gh(8), (0, 0, 0, 1), name + " T=6 day 2: A eats before its own transfer runs (INSUFFICIENT); B hungry")
    eq(gh(12), (1, 1, 0, 2), name + " T=9 day 3: both hungry, then A's WORK (cost 4) still runs")
    eq(gh(15), (0, 0, 0, 2), name + " T=12 day 4: A eats, hunger back to 0; B stays at hungerMax 2")
    eq(gh(19), (0, 0, 1, 2), name + " T=14: A gives B 1 grain")
    eq(gh(20), (0, 1, 0, 0), name + " T=15 day 5: B eats, hunger 2 -> 0")
    eq(gh(23), (0, 2, 0, 1), name + " T=18 day 6")
    eq(gh(28), (0, 2, 0, 2), name + " T=21 day 7: A stays at the cap")
    eq((t[28]["pos"][A], t[28]["pos"][B]), ((7, 2), (7, 2)), name + " T=21: o/7 ran, o/8 deferred")
    eq((t[29]["pos"][B], t[31]["deltas"]), ((8, 2), 15), name + " T=22: o/8 ran; 15 deltas by T=24")
    eq(t[31]["bal"], t[30]["bal"], name + " T=24: nobody can eat")
    eq((world.deltas[14]["cause"]["jobId"], world.deltas[14]["changes"]), ("sys/day/8", []),
       name + " T=24: the daily delta exists with no change (fatigueRecovery 0 keeps fatigue; "
       "the inert prices stay)")
    eq([(c["table"], c["key"]) for c in world.deltas[11]["changes"]], [("vital", B)],
       name + " T=21: only B's hunger changed (A stays at the cap)")
    eq((world.deltas[5]["execIndex"], world.deltas[5]["cause"]["jobId"]), ("1", "j/4/0"),
       name + " T=9: the order delta follows the daily delta")
    expect_final_g2(name, golden,
                    balances={A: BAL(0, 0, 0, 1, 0), B: BAL(0, 0, 0, 1, 0), "s/0": ZB},
                    ledger={"coin": LED(0), "grain": LED(2, harvest=3, eat=5), "ore": LED(0),
                            "tools": LED(2), "wood": LED(0)},
                    vital={A: (2, 3, 3), B: (2, 0, 0)},
                    bodies={A: (7, 2), B: (8, 2)},
                    sites={"8,2": (2, 4)},
                    orders={"o/1": ("completed", "1", None), "o/2": ("completed", "1", None),
                            "o/3": ("failed", "0", INS), "o/4": ("completed", "1", None),
                            "o/5": ("completed", "1", None), "o/6": ("completed", "1", None),
                            "o/7": ("completed", "1", None), "o/8": ("completed", "1", None)},
                    markets={"s/0": INERT_PRICES})
    scn2 = load_scenario(scenario_path(name))
    w = m.World(scn2["seed"], scn2["params"])
    for st in expand(scn2["steps"])[:29]:
        if st["op"] == "accept":
            w.accept(st["as"], st["payload"])
        else:
            w.tick()
    eq(w.receipt("pB", "b1")["status"], "deferred", name + ": o/8 is deferred after T=21")


def check_g2_craft():
    name = "g2-craft"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    eq(im.centres, [(4, 7), (7, 7)], name + ": centres (4,7) and (7,7), Chebyshev 3 = minSpacing")
    eq({k: im.sites[k]["kind"] for k in ("3,7", "3,8", "4,8", "5,7", "5,6", "6,7")},
       {"3,7": "mine", "3,8": "mine", "4,8": "woodlot", "5,7": "field", "5,6": "woodlot", "6,7": "woodlot"},
       name + ": sites used")
    eq(im.sites["6,7"]["settlement"], "s/1", name + ": (6,7) is a woodlot of s/1")
    A, B, C, D = "n/0/0", "n/0/1", "n/1/0", "n/1/1"
    # P3: one body op a stage and a tick (ticksPerStep 1); ticksPerDay 20: no day start
    expect_g2(name, trace, [
        (ACC, 0, None), (INV, 0, None), (ACC, 0, None), (ACC, 0, None),
        (TICKED, 1, [failed("j/1/0", INS), ok2("j/2/0", 1), ok2("j/3/0", 2)]),
        (TICKED, 2, [ok2("j/2/1", 3), ok2("j/3/1", 4)]), (TICKED, 3, [ok2("j/2/2", 5)]),
        (ACC, 3, None), (ACC, 3, None), (ACC, 3, None),
        (TICKED, 4, [ok2("j/4/0", 6), failed("j/5/0", NA), failed("j/6/0", INS)]),
        (TICKED, 5, [ok2("j/4/1", 7)]), (TICKED, 6, [ok2("j/4/2", 8)]),
        (ACC, 6, None),
        (TICKED, 7, [ok2("j/7/0", 9)]), (TICKED, 8, [ok2("j/7/1", 10)]), (TICKED, 9, [ok2("j/7/2", 11)]),
        (ACC, 9, None),
        (TICKED, 10, [failed("j/8/0", NA)]),
        (ACC, 10, None),
        (TICKED, 11, [ok2("j/9/0", 12)]), (TICKED, 12, [ok2("j/9/1", 13)]),
        (ACC, 12, None), (ACC, 12, None),
        (TICKED, 13, [failed("j/10/0", INS), ok2("j/11/0", 14)]),
        (ACC, 13, None), (ACC, 13, None),
        (TICKED, 14, [ok2("j/12/0", 15), failed("j/13/0", INS)]),
        (ACC, 14, None),
        (TICKED, 15, [ok2("j/12/1", 16), ok2("j/14/0", 17)]), (TICKED, 16, [ok2("j/12/2", 18), ok2("j/14/1", 19)]),
        (TICKED, 17, [ok2("j/12/3", 20)]), (TICKED, 18, [ok2("j/12/4", 21)]),
    ])
    t = trace
    eq((t[6]["pos"][B], t[6]["bal"][B]["wood"], t[6]["sites"]["5,6"], t[5]["pos"][C], t[5]["bal"][C]["wood"],
        t[5]["vital"][C], t[5]["sites"]["6,7"]),
       ((5, 6), 2, (8, 0), (6, 7), 3, (0, 1, 1), (7, 0)), name + " T=1..3: wood for B (no tool) and C (tool)")
    eq((t[12]["pos"][A], t[12]["bal"][A]["ore"], t[12]["vital"][A], t[12]["sites"]["3,7"], t[10]["pos"][C]),
       ((3, 7), 4, (0, 2, 2), (1, 0), (6, 7)), name + " T=4..6: two WORKs 5 -> 3 -> 1; C's dry run failed and "
       "moved nobody")
    eq((t[16]["pos"][A], t[16]["bal"][A]["wood"], t[16]["vital"][A], t[16]["sites"]["4,8"]),
       ((4, 8), 3, (0, 3, 3), (7, 0)), name + " T=7..9: wood 3 for A")
    eq(t[18]["pos"][A], (4, 8), name + " T=10: CRAFT at (4,8) is NOT_AVAILABLE")
    eq((t[24]["pos"][A], t[24]["bal"][A], t[24]["vital"][A], t[24]["bal"][B]["ore"], t[24]["bal"][C]["ore"],
        t[24]["led"]["wood"], t[24]["led"]["ore"], t[24]["led"]["tools"]),
       ((4, 7), BAL(3, 5, 1, 2, 1), (0, 3, 4), 1, 1, LED(0, harvest=8, sink_craft=2),
        LED(0, harvest=4, sink_craft=1), LED(2, src_craft=1)),
       name + " T=11..13: craft at the own centre (fatigue +1), wood 1 < 2 refused, ore handed on")
    eq((t[32]["pos"][B], t[32]["bal"][B], t[32]["vital"][B], t[32]["sites"]["6,7"], t[27]["pos"][C],
        t[27]["bal"][C]),
       ((7, 7), BAL(3, 5, 0, 1, 2), (0, 0, 3), (5, 0), (6, 7), BAL(3, 5, 1, 1, 3)),
       name + " T=14..18: B works s/1's woodlot (7 -> 5, no tool) and crafts at s/1's centre; C's [MOVE] / "
       "[CRAFT] / [CRAFT] fails whole in its dry run (the second CRAFT: wood 1)")
    eq((t[30]["pos"][C], t[30]["bal"][C], t[30]["vital"][C]), ((7, 7), BAL(3, 5, 0, 2, 1), (0, 1, 2)),
       name + " T=16: C crafts")
    expect_final_g2(name, golden,
                    balances={A: BAL(3, 5, 1, 2, 1), B: BAL(3, 5, 0, 1, 2), C: BAL(3, 5, 0, 2, 1),
                              D: BAL(3, 5, 0, 0, 0), "s/0": ZB, "s/1": ZB},
                    ledger={"coin": LED(12), "grain": LED(20), "ore": LED(0, harvest=4, sink_craft=3),
                            "tools": LED(2, src_craft=3), "wood": LED(0, harvest=10, sink_craft=6)},
                    vital={A: (0, 3, 4), B: (0, 0, 3), C: (0, 1, 2), D: (0, 0, 0)},
                    bodies={A: (4, 7), B: (7, 7), C: (7, 7), D: (7, 7)},
                    sites={"4,8": (7, 0), "5,6": (8, 0), "6,7": (5, 0), "3,7": (1, 0)},
                    orders={"o/1": ("failed", "0", INS), "o/2": ("completed", "3", None),
                            "o/3": ("completed", "2", None), "o/4": ("completed", "3", None),
                            "o/5": ("failed", "0", NA), "o/6": ("failed", "0", INS),
                            "o/7": ("completed", "3", None), "o/8": ("failed", "0", NA),
                            "o/9": ("completed", "2", None), "o/10": ("failed", "0", INS),
                            "o/11": ("completed", "1", None), "o/12": ("completed", "5", None),
                            "o/13": ("failed", "0", INS), "o/14": ("completed", "2", None)},
                    markets={"s/0": INERT_PRICES, "s/1": INERT_PRICES})
    expect_receipts(name, golden, {
        "pA": {"k1": cr("failed", 1, 0), "k2": cr("completed", 2, 3), "k3": cr("completed", 3, 3),
               "k4": cr("failed", 4, 0), "k5": cr("completed", 5, 2), "k6": cr("failed", 6, 0),
               "k7": cr("completed", 7, 1)},
        "pB": {"b1": cr("completed", 1, 3), "b2": cr("failed", 2, 0), "b3": cr("completed", 3, 5)},
        "pC": {"c1": cr("completed", 1, 2), "c2": cr("failed", 2, 0), "c3": cr("failed", 3, 0),
               "c4": cr("completed", 4, 2)}})
    eq([world.state.get("body", a)["readyTick"] for a in (A, B, C, D)], ["13", "19", "17", "0"],
       name + ": final readyTick (a CRAFT sets T + 1)")
    craft = [d for d in world.deltas if {"kind": "CRAFT", "recipe": "tools"} in d["ops"]]
    eq([d["cause"]["jobId"] for d in craft], ["j/9/1", "j/14/1", "j/12/4"], name + ": three crafts")
    eq(sorted((c["table"], c["key"] if isinstance(c["key"], str) else c["key"][1]) for c in craft[0]["changes"]),
       [("balance", "ore"), ("balance", "tools"), ("balance", "wood"), ("body", A), ("ledger", "ore"),
        ("ledger", "tools"), ("ledger", "wood"), ("vital", A)], name + ": a craft delta (the body: readyTick)")
    w = m.World(scn["seed"], scn["params"])
    w.state.put("settlement", "s/9", {"settlementId": "s/9", "x": "4", "y": "8", "radius": "1"})
    w.state.put("balance", [A, "wood"], {"actorId": A, "resource": "wood", "qty": "2"})
    w.state.put("balance", [A, "ore"], {"actorId": A, "resource": "ore", "qty": "1"})
    w.accept("pA", {"schema": "command-v1", "key": "q", "actor": A, "expiresTick": "99",
                    "plan": [{"after": "0", "ops": [{"kind": "MOVE", "toX": "4", "toY": "8"}]},
                             {"after": "1", "ops": [{"kind": "CRAFT", "recipe": "tools"}]}]})
    w.tick()
    eq(w.tick()["executed"][0]["outcome"], "ok",
       name + ": CRAFT reads the centre from the settlement table (a planted row at (4,8))")


def one_cmd(key, actor, ops, expires="99"):
    return {"schema": "command-v1", "key": key, "actor": actor, "expiresTick": expires,
            "plan": [{"after": "0", "ops": ops}]}


def check_g2_ledger():
    name = "g2-ledger"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    eq({k: im.sites[k]["kind"] for k in ("4,6", "4,8", "7,8", "6,7", "3,7", "5,7")},
       {"4,6": "field", "4,8": "woodlot", "7,8": "field", "6,7": "woodlot", "3,7": "mine", "5,7": "field"},
       name + ": sites used")
    eq(im.sites["3,7"]["stock"], "3", name + ": mine (3,7) holds oreMin 3 (oreSpan 1)")
    A, B, C, D = "n/0/0", "n/0/1", "n/1/0", "n/1/1"
    day = lambda n, s: ok2("sys/day/%d" % n, s)   # noqa: E731
    E_ = []

    def ticks(first, last, days):
        for T in range(first, last + 1):
            E_.append((TICKED, T, [days[T]] if T in days else []))

    # P3: every MOVE and WORK / CRAFT is its own stage, a tick apart (ticksPerStep 1)
    E_ += [(ACC, 0, None)] * 4 + [("UNSUPPORTED_VERSION", 0, None)]
    E_ += [(TICKED, 1, [ok2("j/1/0", 1), ok2("j/2/0", 2), ok2("j/3/0", 3), ok2("j/4/0", 4)]),
           (TICKED, 2, [ok2("j/1/1", 5), ok2("j/2/1", 6), ok2("j/3/1", 7), ok2("j/4/1", 8)])]
    E_ += [(ACC, 2, None)] * 3 + [(TICKED, 3, [ok2("j/5/0", 9), ok2("j/6/0", 10), ok2("j/7/0", 11)]),
                                  (TICKED, 4, [ok2("j/5/1", 12)]),
                                  (TICKED, 5, [day(1, 13), ok2("j/7/1", 14), ok2("j/5/2", 15)])]
    E_ += [(ACC, 5, None)] * 3 + [(TICKED, 6, [ok2("j/8/0", 16), ok2("j/9/0", 17), ok2("j/10/0", 18)]),
                                  (TICKED, 7, [ok2("j/9/1", 19)])]
    E_ += [(ACC, 7, None)] * 4 + [(TICKED, 8, [failed("j/11/0", INS), ok2("j/12/0", 20), ok2("j/13/0", 21),
                                               ok2("j/14/0", 22)])]
    E_ += [(ACC, 8, None)] * 2 + [(TICKED, 9, [ok2("j/15/0", 23), ok2("j/16/0", 24)])]
    E_ += [(ACC, 9, None), (TICKED, 10, [day(2, 25), cjob("c/17", "cancelled")]), (TICKED, 11, []),
           (TICKED, 12, [])]
    E_ += [("RULES_SWITCHED", 12, None), (ACC, 12, None), (TICKED, 13, [ok2("j/18/0", 26)]),
           (TICKED, 14, [ok2("j/18/1", 27)]), (TICKED, 15, [day(3, 28), ok2("j/18/2", 29)])]
    ticks(16, 17, {})
    E_ += [(ACC, 17, None), ("NOT_QUIESCENT", 17, None), (TICKED, 18, [ok2("j/19/0", 30)]),
           ("NOT_QUIESCENT", 18, None), (TICKED, 19, [ok2("j/19/1", 31)]), ("RULES_SWITCHED", 19, None)]
    ticks(20, 27, {20: day(4, 32), 25: day(5, 33)})
    E_ += [(ACC, 27, None), (TICKED, 28, [ok2("j/20/0", 34)])]
    ticks(29, 31, {30: day(6, 35)})
    E_ += [(ACC, 31, None), (TICKED, 32, [ok2("j/21/0", 36)]), (TICKED, 33, [ok2("j/21/1", 37)])]
    ticks(34, 37, {35: day(7, 38)})
    E_ += [(ACC, 37, None), (TICKED, 38, [ok2("j/22/0", 39)])]
    ticks(39, 43, {40: day(8, 40)})
    E_ += [(ACC, 43, None), (TICKED, 44, [failed("j/23/0", INS)])]
    expect_g2(name, trace, E_)
    eq(trace[-1]["bal"], trace[-3]["bal"], name + " T=44: the gold transfer changed nothing")
    at = {int(tr["head"]["tick"]): tr for tr in trace if tr["kind"] == "tick"}
    eq((at[5]["bal"][A], at[5]["vital"][A], at[5]["sites"]["3,7"], at[5]["led"]["tools"]),
       (BAL(5, 5, 2, 0, 0), (0, 0, 1), (1, 1), LED(4, wear=1)),
       name + " T=5: A's tool wears out at the mine (toolLife 2); A ate first (6 - 1)")
    eq((at[6]["bal"][D], at[6]["sites"]["6,7"], at[6]["led"]["tools"]),
       (BAL(5, 3, 0, 0, 5), (0, 1), LED(4, wear=2)),
       name + " T=6: D takes the woodlot's 1 + 1 regrown on day 1 and wears out its tool")
    eq((at[7]["bal"][A], at[7]["vital"][A], at[7]["led"]["tools"]),
       (BAL(5, 5, 1, 1, 0), (0, 0, 2), LED(4, src_craft=1, wear=2)), name + " T=7: A crafts with B's wood")
    eq((at[9]["bal"][C], at[9]["bal"][D]["coin"], at[9]["vital"][C]), (BAL(6, 2, 0, 2, 0), 4, (0, 1, 1)),
       name + " T=9: C crafts; d4 stage 0 pays 1 coin")
    eq(({a: at[10]["bal"][a]["grain"] for a in (A, B, C, D)}, {a: at[10]["vital"][a][2] for a in (A, B, C, D)},
        at[10]["bal"][D]["coin"], at[10]["vital"][B]),
       ({A: 4, B: 0, C: 1, D: 2}, {A: 1, B: 0, C: 0, D: 0}, 4, (1, 1, 0)),
       name + " T=10 day 2: three meals (B is hungry), fatigue - 1; the cancel stops d4 after one stage")
    eq((at[15]["sites"]["5,7"], at[15]["bal"][B], at[15]["led"]["tools"], at[15]["vital"][B]),
       ((1, 3), BAL(3, 3, 0, 0, 1), LED(4, src_craft=2, wear=3), (2, 0, 1)),
       name + " T=15 (alias): field 3 + G(0,3)=1 -> 4, 3 taken; B's tool wears out")
    eq((at[19]["sites"]["4,6"], at[19]["bal"][A]["grain"]), ((0, 3), 4),
       name + " T=19: field (4,6) regrew 1 (only day 2 grows in days 1-3)")
    eq((at[33]["sites"]["7,8"], at[33]["bal"][C], at[33]["vital"][C]),
       ((0, 6), BAL(6, 3, 0, 1, 0), (0, 0, 1)),
       name + " T=33 day 6: G(0,6)=3 -> 3 harvested, one of C's two tools worn out")
    expect_final_g2(name, golden,
                    balances={A: BAL(5, 0, 0, 1, 0), B: BAL(3, 0, 0, 0, 1), C: BAL(6, 1, 0, 0, 0),
                              D: BAL(4, 0, 0, 1, 3), "s/0": BAL(2, 0, 0, 0, 0), "s/1": ZB},
                    ledger={"coin": LED(20), "grain": LED(8, harvest=13, eat=20),
                            "ore": LED(0, harvest=2, sink_craft=2), "tools": LED(4, src_craft=2, wear=4),
                            "wood": LED(0, harvest=8, sink_craft=4)},
                    vital={A: (3, 1, 0), B: (2, 0, 0), C: (0, 0, 0), D: (2, 0, 0)},
                    bodies={A: (4, 6), B: (5, 7), C: (7, 8), D: (6, 7)},
                    sites={"4,8": (1, 0), "7,8": (0, 6), "6,7": (0, 1), "5,7": (1, 3), "3,7": (1, 1),
                           "4,6": (0, 3)},
                    orders=dict({"o/%d" % i: ("completed", "1", None) for i in (6, 8, 10, 12, 13, 14, 15, 20, 22)},
                                **{"o/%d" % i: ("completed", "2", None) for i in (1, 2, 3, 4, 7, 9, 19, 21)},
                                **{"o/5": ("completed", "3", None), "o/18": ("completed", "3", None),
                                   "o/11": ("failed", "0", INS), "o/16": ("cancelled", "1", "CANCELLED"),
                                   "o/23": ("failed", "0", INS)}),
                    markets={"s/0": INERT_PRICES, "s/1": INERT_PRICES},
                    boards={"s/0": {"s/1": (INERT_PRICES, 40)}, "s/1": {"s/0": (INERT_PRICES, 40)}})
    # M4 S7: the centres are 3 steps apart, 3 div cellsPerDay 10 = 0 -> every day (iv = 1); the
    # last day start is T=40.  Population 0 and tax 0 (M4 S10): no other daily change.
    eq(sorted({d["tick"] for d in world.deltas if d["cause"]["jobId"].startswith("sys/day/")}),
       sorted(str(T) for T in range(5, 41, 5)), name + ": a daily delta every 5 ticks")
    eq([d["deltaSeq"] for d in world.deltas if d["rules"] == ALIAS14], ["26", "27", "28", "29", "30", "31"],
       name + ": deltas 26-31 ran under the r9 alias")
    eq(len(world.deltas), 40, name + ": 40 deltas")
    eq(world.control.get("rules", "rules")["rules"], RULES14, name + ": back on r9 version 1")




# ---------------------------------------------------------------------------
# M3 market scenarios on the g2-work map: every trade and price derived by hand
# ---------------------------------------------------------------------------

def day_job(n, seq):
    return ok2("sys/day/%d" % n, seq)


def check_g2_market_basic():
    name = "g2-market-basic"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    A, B, S = "n/0/0", "n/0/1", "s/0"
    eq(im.centres, [(7, 2)], name + ": centre (7,2)")
    # bids by hand: grain max(1, 2 x 900 div 1000 = 1) = 1, ore 5400 div 1000 = 5, tools 27, wood 3
    eq([bid_indep(scn["params"], a) for a in (2, 6, 30, 4)], [1, 5, 27, 3], name + ": the bids")
    # T=1: o/1 A sells 4 grain: +4 coin, market coin 20 -> 16; o/2 A buys a tool: 54 -> 24, market
    #   tools 2 -> 1, coin 46; o/3 B buys the market's 5 ore at 6: 50 -> 20, market coin 76;
    #   o/4 B buys 1 ore: coin 20 >= 6 but the market holds 0: MARKET_EMPTY.
    # T=2: o/5 A moves to (8,2) and sells there: not a centre, NOT_AVAILABLE (the dry run moves
    #   nobody); o/6 A: coin 24 < 30: INSUFFICIENT; o/7 B sells 5 ore at bid 5: +25, market 76 -> 51;
    #   o/8 B has no wood: INSUFFICIENT.
    # T=3: o/9 A sells 2 tools: 2 x 27 = 54 > market coin 51: MARKET_EMPTY; o/10 A sells 1: +27,
    #   market 51 -> 24; o/11 B buys 3 tools: coin 45 < 90 is checked before the market's 2 < 3:
    #   INSUFFICIENT; o/12 B has no ore left: INSUFFICIENT.
    expect_g2(name, trace, [(ACC, 0, None)] * 4 + [(INV, 0, None)] * 4 + [
        (TICKED, 1, [ok2("j/1/0", 1), ok2("j/2/0", 2), ok2("j/3/0", 3), failed("j/4/0", MEMPTY)])]
        + [(ACC, 1, None)] * 4 + [
        (TICKED, 2, [failed("j/5/0", NA), failed("j/6/0", INS), ok2("j/7/0", 4), failed("j/8/0", INS)])]
        + [(ACC, 2, None)] * 4 + [
        (TICKED, 3, [failed("j/9/0", MEMPTY), ok2("j/10/0", 5), failed("j/11/0", INS), failed("j/12/0", INS)])])
    t = trace
    eq((t[8]["bal"][A], t[8]["bal"][B], t[8]["bal"][S]),
       (BAL(24, 6, 0, 2, 0), BAL(20, 10, 5, 0, 0), BAL(76, 24, 0, 1, 10)), name + " T=1: sell, buy, buy")
    eq((t[13]["bal"][A], t[13]["bal"][B], t[13]["bal"][S], t[13]["pos"][A]),
       (BAL(24, 6, 0, 2, 0), BAL(45, 10, 0, 0, 0), BAL(51, 24, 5, 1, 10), (7, 2)),
       name + " T=2: B sells the ore back at the bid; A did not move")
    eq((t[18]["bal"][A], t[18]["bal"][S]), (BAL(51, 6, 0, 1, 0), BAL(24, 24, 5, 2, 10)),
       name + " T=3: one tool sold back")
    eq([(c["table"], c["key"], c["before"]["qty"], c["after"]["qty"]) for c in world.deltas[0]["changes"]],
       [("balance", [A, "coin"], "50", "54"), ("balance", [A, "grain"], "10", "6"),
        ("balance", [S, "coin"], "20", "16"), ("balance", [S, "grain"], "20", "24")],
       name + ": a SELL is a transfer both ways: balances only, no ledger, no fatigue (M3 S5)")
    eq([(c["key"], c["after"]["qty"]) for c in world.deltas[1]["changes"]],
       [([A, "coin"], "24"), ([A, "tools"], "2"), ([S, "coin"], "46"), ([S, "tools"], "1")],
       name + ": a BUY at the ask")
    eq({tr["prices"][S] == P0 for tr in t}, {True}, name + ": no day start: prices never move")
    rc = golden["final"]["receipts"]
    eq([(rc[p_][k]["status"], rc[p_][k]["reason"]) for p_, k in (("pB", "b2"), ("pA", "a5"), ("pA", "a3"))],
       [("failed", MEMPTY), ("failed", MEMPTY), ("failed", NA)], name + ": MARKET_EMPTY is a terminal reason")
    expect_receipts(name, golden, {
        "pA": {"a1": cr("completed", 1, 1), "a2": cr("completed", 2, 1), "a3": cr("failed", 3, 0),
               "a4": cr("failed", 4, 0), "a5": cr("failed", 5, 0), "a6": cr("completed", 6, 1)},
        "pB": {"b1": cr("completed", 1, 1), "b2": cr("failed", 2, 0), "b3": cr("completed", 3, 1),
               "b4": cr("failed", 4, 0), "b5": cr("failed", 5, 0), "b6": cr("failed", 6, 0)}})
    expect_final_g2(name, golden,
                    balances={A: BAL(51, 6, 0, 1, 0), B: BAL(45, 10, 0, 0, 0), S: BAL(24, 24, 5, 2, 10)},
                    ledger={"coin": LED(120), "grain": LED(40), "ore": LED(5), "tools": LED(3), "wood": LED(10)},
                    vital={A: (0, 0, 0), B: (0, 0, 0)},
                    bodies={A: (7, 2), B: (7, 2)},
                    sites={},
                    orders={"o/1": ("completed", "1", None), "o/2": ("completed", "1", None),
                            "o/3": ("completed", "1", None), "o/4": ("failed", "0", MEMPTY),
                            "o/5": ("failed", "0", NA), "o/6": ("failed", "0", INS),
                            "o/7": ("completed", "1", None), "o/8": ("failed", "0", INS),
                            "o/9": ("failed", "0", MEMPTY), "o/10": ("completed", "1", None),
                            "o/11": ("failed", "0", INS), "o/12": ("failed", "0", INS)},
                    markets={S: P0})


def check_g2_market_price():
    name = "g2-market-price"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    A, B, S = "n/0/0", "n/0/1", "s/0"
    # By hand, priceMin 1, priceMax 50; targets grain 40, ore 10, tools 4, wood 10; the market's
    # 2000 coin keep every affordable price (M4 S8a) above the M3 price: grain 2000 div 36 = 55 ->
    # 61, tools 2000 div 4 = 500 -> 555, wood after the BUYs 2035 div 5 = 407 -> 452.
    # T=2 (day 1): grain I 4 < 40: 30 + max(1, 30 x 36 div 400 = 2) = 32; ore I 30 > 10:
    #   3 - max(1, 3 x 20 div 100 = 0) = 2; tools I 0 < 4: 48 + max(1, 48 x 4 div 40 = 4) = 52 -> 50
    #   (priceMax); wood I 10 = 10: 7 (unchanged).
    # T=3: A buys 3 wood, B 2 wood, both at 7 (the first BUY does not change the price): wood 10 -> 5.
    # T=4 (day 2): grain 32 + (1152 div 400 = 2) = 34; ore 2 - 1 = 1; tools 50 + 5 -> 50; wood I 5 < 10:
    #   7 + max(1, 35 div 100 = 0) = 8.
    # T=6 (day 3): grain 34 + (1224 div 400 = 3) = 37; ore max(1, 1 - 1) = 1 (priceMin); tools 50; wood 9.
    expect_g2(name, trace, [
        (TICKED, 1, []), (TICKED, 2, [day_job(1, 1)]), (ACC, 2, None), (ACC, 2, None),
        (TICKED, 3, [ok2("j/1/0", 2), ok2("j/2/0", 3)]), (TICKED, 4, [day_job(2, 4)]), (TICKED, 5, []),
        (TICKED, 6, [day_job(3, 5)])])
    t = trace
    eq([t[i]["prices"][S] for i in (0, 1, 4, 5, 6, 7)],
       [PR(30, 3, 48, 7), PR(32, 2, 50, 7), PR(32, 2, 50, 7), PR(34, 1, 50, 8), PR(34, 1, 50, 8), PR(37, 1, 50, 9)],
       name + ": prices after T=1, 2, 3, 4, 5, 6")
    eq((t[4]["bal"][A], t[4]["bal"][B], t[4]["bal"][S]),
       (BAL(79, 4, 0, 1, 3), BAL(86, 4, 0, 0, 2), BAL(2035, 4, 30, 0, 5)),
       name + " T=3: 3 x 7 and 2 x 7: both at the same price")
    items = {d["tick"]: [c for c in d["changes"] if c["table"] == "market"] for d in world.deltas
             if d["cause"]["jobId"].startswith("sys/day/")}
    eq({tk: [(c["key"], c["before"]["prices"], c["after"]["prices"]) for c in v] for tk, v in items.items()},
       {"2": [(S, {"grain": "30", "ore": "3", "tools": "48", "wood": "7"},
               {"grain": "32", "ore": "2", "tools": "50", "wood": "7"})],
        "4": [(S, {"grain": "32", "ore": "2", "tools": "50", "wood": "7"},
               {"grain": "34", "ore": "1", "tools": "50", "wood": "8"})],
        "6": [(S, {"grain": "34", "ore": "1", "tools": "50", "wood": "8"},
               {"grain": "37", "ore": "1", "tools": "50", "wood": "9"})]},
       name + ": one market item per day start, in the daily delta (M3 S6)")
    eq([(c["table"], c["key"]) for c in world.deltas[0]["changes"]],
       [("balance", [A, "grain"]), ("balance", [B, "grain"]), ("ledger", "grain"), ("market", S)],
       name + ": the daily delta: meals, then prices")
    expect_receipts(name, golden, {"pA": {"a1": cr("completed", 1, 1)}, "pB": {"b1": cr("completed", 1, 1)}})
    expect_final_g2(name, golden,
                    balances={A: BAL(79, 2, 0, 1, 3), B: BAL(86, 2, 0, 0, 2), S: BAL(2035, 4, 30, 0, 5)},
                    ledger={"coin": LED(2200), "grain": LED(14, eat=6), "ore": LED(30), "tools": LED(1),
                            "wood": LED(10)},
                    vital={A: (0, 0, 0), B: (0, 0, 0)},
                    bodies={A: (7, 2), B: (7, 2)},
                    sites={},
                    orders={"o/1": ("completed", "1", None), "o/2": ("completed", "1", None)},
                    markets={S: PR(37, 1, 50, 9)})


# ---------------------------------------------------------------------------
# M2, M3 and M4 scenarios (rebuilt for g2 v4).  Each think is re-derived by the commit hook
# (indep_think) and the whole run is compared with a second whole-world model (expect_g2.py);
# the points each scenario is about are derived by hand below (comments), then checked.
# Utilities (M2 S6.4-S6.5 with M3 S7.4's stepCost): F = min(1000, 250 hunger + 100 max(0,
# 5 - grain)); H = grain + 2 wood + 3 ore + 10 tools; W = min(1000, max(0, 300 + 40 t - 5 H));
# harvest F + W/2 + 10d - stepCost dist; chop / mine 400 (no tool and wood < 2 / ore < 1) +
# W/2 + 10d - stepCost dist (- 10c for a mine); craft 900 - stepCost dist; rest 100 + 25 (9 - d)
# + 150 fatigue.
# ---------------------------------------------------------------------------

from expect_g2 import EXPECT     # noqa: E402  (the second model's expectations, see its docstring)


def mind_plan(*ops, step="1"):
    return [{"after": "0" if i == 0 else step, "ops": [op]} for i, op in enumerate(ops)]


def MV_(x, y):
    return {"kind": "MOVE", "toX": str(x), "toY": str(y)}


def WK_(x, y):
    return {"kind": "WORK", "site": "%d,%d" % (x, y)}


def SELL_(r, q):
    return {"kind": "SELL", "resource": r, "qty": str(q)}


def BUY_(r, q):
    return {"kind": "BUY", "resource": r, "qty": str(q)}


CRAFT_ = {"kind": "CRAFT", "recipe": "tools"}


def SAY_(text_b64):
    return {"kind": "SAY", "textB64": text_b64}
P0 = PR(2, 6, 30, 4)          # the fixture's prices


def check_mind_orders(name, world, expected):
    """expected: {orderId: (plan, expiresTick, status, pc, reason)}: the mind order rows."""
    actual = {k: (r["plan"], int(r["expiresTick"]), r["status"], r["pc"], r["reason"])
              for k, r in world.control.rows("order") if "plan" in r}
    eq(actual, expected, name + ": mind orders (plan, expiresTick, status, pc, reason)")


def check_expected(name, scn, golden, world, trace, log):
    """The engine against the second whole-world model (EXPECT): every think with all its
    candidates, every belief learned from a failure or a board, every mind and principal
    order, every tick's executed list and the final rows (depth, intents and population
    included)."""
    ex = EXPECT[name]
    eq(thinks_of(log), ex["thinks"], name + ": every think (T, actor, key, U) as the second model has it")
    for (T, a), cs in sorted(ex["cands"].items()):
        eq(cands_at(log, T, a), cs, "%s T=%d %s: every candidate in order (second model)" % (name, T, a))
    eq([(T, a, s_) for T, a, d in log.thinks for s_ in d["learned"]],
       [(T, a, s_) for T, a, s_, k, r in ex["learned"]], name + ": learning from failure (M3 S7.2)")
    eq([(T, a, h, u) for T, a, d in log.thinks for h, u in d["board_learned"]], ex["board_learned"],
       name + ": learning from boards (M4 S8.2)")
    for a, tr in ex["traits"].items():
        eq({n: trait_of(scn["seed"], a, n) for n in ("caution", "diligence", "thrift")}, tr,
           name + ": traits of " + a + " (hand-typed draw)")
        eq(golden["final"]["npc"][a]["traits"], {n: str(v) for n, v in tr.items()}, name + ": npc row of " + a)
    check_mind_orders(name, world, ex["orders"])
    eq({k: (r["status"], r["pc"], r["reason"]) for k, r in golden["final"]["orders"].items() if k.startswith("o/")},
       ex["principal"], name + ": principals' orders")
    eq({int(tr["head"]["tick"]): tr["executed"] for tr in trace if tr["kind"] == "tick"}, ex["executed"],
       name + ": the executed list of every tick")
    f, fin = ex["final"], golden["final"]
    eq({a: {r: int(q) for r, q in b.items()} for a, b in fin["balances"].items()}, f["balances"],
       name + ": final balances")
    eq({r: (int(x["genesis"]), int(x["sources"]["craft"]), int(x["sources"]["harvest"]), int(x["sinks"]["craft"]),
            int(x["sinks"]["eat"]), int(x["sinks"]["wear"]), int(x["sinks"]["build"])) for r, x in fin["ledger"].items()},
       f["ledger"],
       name + ": final ledger")
    eq({a: (int(v["hunger"]), int(v["toolWear"]), int(v["fatigue"])) for a, v in fin["vital"].items()}, f["vital"],
       name + ": final vitals (hunger, toolWear, fatigue)")
    eq({a: (int(x), int(y)) for a, (x, y) in fin["bodies"].items()}, f["bodies"], name + ": final bodies")
    eq({a: int(r["readyTick"]) for a, r in world.state.rows("body")}, f["ready"], name + ": final readyTick (P3 S3.2)")
    eq({k: (int(v["stock"]), int(v["asOfDay"])) for k, v in fin["sites"].items()}, f["sites"], name + ": final sites")
    eq({a: int(v["thinkAt"]) for a, v in fin["mind"].items()}, f["mind"], name + ": final thinkAt")
    eq({s_: {r: int(v) for r, v in x["prices"].items()} for s_, x in fin["markets"].items()}, f["markets"],
       name + ": final prices")
    eq({a: {s_: ({r: int(v) for r, v in b["prices"].items()}, int(b["seenAt"]), int(b["x"]), int(b["y"]))
            for s_, b in bs.items()} for a, bs in fin["beliefs"].items()}, f["beliefs"], name + ": final beliefs")
    depth = {}
    for (a, s_), r in world.control.rows("belief"):
        depth.setdefault(a, {})[s_] = ({k: int(v) for k, v in r["bidDepth"].items()},
                                       {k: int(v) for k, v in r["askDepth"].items()})
    eq(depth, f["depth"], name + ": final believed depth")
    eq({s_: {"acc": int(r["birthAcc"]), "tacc": int(r["toolAcc"]), "births": int(r["births"]), "count": int(r["count"]), "deaths": int(r["deaths"]),
             "hungerDays": int(r["hungerDays"]), "in": int(r["migratedIn"]), "out": int(r["migratedOut"])}
        for s_, r in fin["population"].items()}, f["population"], name + ": final population")
    eq({(h, u): ({r: int(v) for r, v in b["prices"].items()}, int(b["seenAt"]))
        for h, us in fin["boards"].items() for u, b in us.items()}, f["boards"], name + ": final boards")
    eq({a: r["intent"] for a, r in world.control.rows("mind")}, f["intent"], name + ": final intents")


def run_mind(name):
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    _, log = g2_generic_checks(name, scn, golden, world, trace, im)
    check_expected(name, scn, golden, world, trace, log)
    return scn, golden, world, trace, im, log


def check_g2_mind_basic():
    name = "g2-mind-basic"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(4, 2)], name + ": centre (4,2)")
    eq({k: (r["kind"], r["stock"]) for k, r in im.sites.items()},
       {"3,2": ("field", "5"), "5,1": ("field", "5"), "4,1": ("woodlot", "2"), "3,1": ("mine", "1")},
       name + ": the four sites of the region (the rest is water)")
    # By hand (c 1, d 7, t 0: 10d = 70, mines -10; stepCost 15; rest = 150 + 150 fatigue; no tool):
    # T=1 (4,2), grain 0: F = 500, H = 0, W = 300 -> 150: harvest:3,2 d1 = 500+150+70-15 = 705 >
    #   harvest:5,1 d2 = 690 > chop:4,1 d1 = 400+150+70-15 = 605 > mine:3,1 d2 = 400+150+70-30-10 = 580.
    # T=3 (3,2), grain 5, fatigue 1: F = 0, H = 5, W/2 = 137: mine:3,1 d1 = 400+137+70-15-10 = 582 >
    #   chop:4,1 d2 = 577 > rest 300.
    # T=5 (3,1), ore 1, fatigue 2: H = 8, W/2 = 130: chop:4,1 d1 = 400+130+70-15 = 585 > rest 450.
    # T=7 (4,1), wood 2, ore 1: craft:4,2 d1 = 885 > rest 600.  T=9 (4,2), tools 1, fatigue 4: rest 750.
    # T=10 day 1: grain 5 -> 4, fatigue 4 -> 0.
    # T=12 (4,2), grain 4, tools 1: F = 100, H = 14, W/2 = 115: harvest:5,1 d2 = 100+115+70-30 = 255.
    # T=15 (5,1), grain 9 (5 of 5 with the tool), fatigue 1: rest 300 > sell:grain:s/0 (q = 9 - 8 = 1,
    #   bid 1, bidDepth min(200, 80 - 40)): 150 + 0 + 0 - 15 x 2 = 120.
    eq(thinks_of(log), [(1, P, "harvest:3,2", 705), (3, P, "mine:3,1", 582), (5, P, "chop:4,1", 585),
                        (7, P, "craft:4,2", 885), (9, P, "rest", 750), (12, P, "harvest:5,1", 255),
                        (15, P, "rest", 300)], name + ": every think (key, U) by hand")
    eq(cands_at(log, 1), [("harvest:3,2", 705), ("harvest:5,1", 690), ("chop:4,1", 605), ("mine:3,1", 580),
                          ("rest", 150)], name + " T=1: all candidates by hand")
    eq(cands_at(log, 15)[-1], ("sell:grain:s/0", 120), name + " T=15: the first M3 candidate, a surplus of 1")
    th = {T: d for T, a, d in log.thinks}
    eq(th[12]["path"], [(4, 1), (5, 1)], name + " T=12: the BFS path round the water")
    eq([(T, w) for T, a, w in log.belief_writes], [(T, ["s/0"]) for T in (1, 3, 5, 7, 9, 12, 15)],
       name + ": the home centre is in the window at every think: the belief is refreshed each time")
    jobs = {k: (r["enqueueSeq"], r["dueTick"]) for k, r in world.control.rows("job")}
    eq([jobs["m/1/n/0/1/0"], jobs["m/1/n/0/1/1"], jobs["m/12/n/0/1/0"], jobs["m/12/n/0/1/2"]],
       [("1", "2"), ("2", "3"), ("9", "13"), ("11", "15")], name + ": enqueueSeq and dueTick of mind jobs")
    eq(golden["final"]["mind"], {P: {"thinkAt": "18"}}, name + ": rest at T=15: thinkAt 15 + restTicks 3")


def check_g2_mind_path():
    name = "g2-mind-path"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(4, 2)], name + ": centre (4,2)")
    eq((im.letter[3, 2], im.letter[3, 3], im.sites["2,3"]["kind"], im.sites["5,4"]["kind"]),
       ("w", "w", "woodlot", "mine"), name + ": water at (3,2), (3,3) between the centre and the woodlot (2,3)")
    # By hand (c 5, d 7, t 2: W = 380 - 5H; 10d = 70; mines -50; rest = 150 + 150 fatigue):
    # T=1 (4,2), grain 5: H = 5, W/2 = 177: chop:2,3 d5 (round the water by (4,3), (4,4), (3,4), (2,4))
    #   = 400+177+70-75 = 572 > mine:6,2 = mine:5,3 d2 = 400+177+70-50-30 = 567 (the draw orders them) >
    #   chop:2,2 d6 (a second woodlot one step beyond (2,3)) = 557 > mine:5,4 d3 = 552 > chop:2,1 d7 = 542 >
    #   harvest:4,3 / 5,2 d1 = 232.  n = 5 >= maxStages 3: three MOVEs only, expiresTick = 1 + 1 + 2 + 50 = 54.
    # T=4 (3,4): chop:2,3 d2 = 400+177+70-30 = 617 -> [MOVE 2,4; MOVE 2,3; WORK].
    # T=7 (2,3), wood 2, fatigue 1: H = 9, W/2 = 167: rest 300 > chop:2,3 d0 (Nw 0) = 167+70 = 237.  The
    #   mines are outside the window (x 0..4): (5,4) is 4 steps away on the map and would be 400+167+70-50-60
    #   = 527 > 300 if seen.  T=17 (same state): rest 300.
    eq(thinks_of(log), [(1, P, "chop:2,3", 572), (4, P, "chop:2,3", 617), (7, P, "rest", 300),
                        (17, P, "rest", 300)], name + ": every think (key, U) by hand")
    th = {T: d for T, a, d in log.thinks}
    eq((th[1]["path"], th[1]["dist"][2, 3], abs(2 - 4) + abs(3 - 2)),
       ([(4, 3), (4, 4), (3, 4), (2, 4), (2, 3)], 5, 3), name + " T=1: BFS goes round the water: 5 steps, Manhattan 3")
    mtie = sorted(["mine:6,2", "mine:5,3"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, P, 1, k))
    eq((im.sites["2,2"]["kind"], th[1]["dist"][2, 2]), ("woodlot", 6), name + ": the woodlot (2,2), 6 steps away")
    eq(cands_at(log, 1)[:6], [("chop:2,3", 572)] + [(k, 567) for k in mtie] + [("chop:2,2", 557), ("mine:5,4", 552),
                                                                               ("chop:2,1", 542)],
       name + " T=1: the best six candidates (the two mines at d2 in the draw's order)")
    # the fields (4,3) and (5,2), each one step away, tie at 232; the r14 draw orders them
    tie = sorted(["harvest:4,3", "harvest:5,2"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, P, 1, k))
    eq(cands_at(log, 1)[6:8], [(k, 232) for k in tie], name + " T=1: then the two fields at d1, in the draw's order")
    eq([k for k, u in cands_at(log, 7) if k.startswith("mine")], [], name + " T=7: no mine in the window")
    eq((th[7]["mdist"][5, 4], 400 + 167 + 70 - 50 - 15 * 4), (4, 527),
       name + " T=7: the mine (5,4) is 4 steps away on the map and would beat rest 300 if seen")


def check_g2_mind_tie():
    name = "g2-mind-tie"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(3, 1)], name + ": centre (3,1)")
    # T=1 (3,1), grain 5 (c 0, d 8, t 5): H = 5, W = 475 -> 237, 10d = 80: mine:3,0 d1 = 400+237+80-15 =
    #   702 and chop:2,1 d1 = 702: an exact tie, decided by the draw.
    eq((400 + 475 // 2 + 80 - 15, 400 + 475 // 2 + 80 - 15 - 10 * 0), (702, 702), name + ": the two utilities by hand")
    dm = mind_draw_indep(scn["seed"], RULES14, P, 1, "mine:3,0")
    dc = mind_draw_indep(scn["seed"], RULES14, P, 1, "chop:2,1")
    check(dm < dc and b"chop:2,1" < b"mine:3,0", name + ": the draw, not the key order, decides (%d < %d)" % (dm, dc))
    # T=3 (3,0), ore 1, fatigue 1: H = 8, W/2 = 230: chop:2,1 d2 = 400+230+80-30 = 680 > rest 275.
    # T=6 (2,1), wood 2, ore 1: craft:3,1 d1 = 885.
    eq(thinks_of(log), [(1, P, "mine:3,0", 702), (3, P, "chop:2,1", 680), (6, P, "craft:3,1", 885)],
       name + ": every think (key, U) by hand")
    eq(cands_at(log, 1)[:2], [("mine:3,0", 702), ("chop:2,1", 702)], name + " T=1: the tie, the draw's order")


def check_g2_mind_tie_alias():
    name = "g2-mind-tie-alias"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(6, 5)], name + ": centre (6,5)")
    # T=1 (6,5) (c 0, d 7, t 0): H = 5, W = 275 -> 137: mine:6,4 d1 = 400+137+70-15 = 592 = chop:5,5 d1.
    #   Under r7 version 1 chop:5,5 would win; under the alias mine:6,4 does.
    v1 = sorted(["chop:5,5", "mine:6,4"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, P, 1, k))
    al = sorted(["chop:5,5", "mine:6,4"], key=lambda k: mind_draw_indep(scn["seed"], ALIAS14, P, 1, k))
    eq((v1[0], al[0]), ("chop:5,5", "mine:6,4"), name + ": the alias draw decides differently")
    # T=3 (6,4), ore 1, fatigue 1: H = 8, W/2 = 130: chop:5,5 d2 = 400+130+70-30 = 570; T=6: craft 885.
    eq(thinks_of(log), [(1, P, "mine:6,4", 592), (3, P, "chop:5,5", 570), (6, P, "craft:6,5", 885)],
       name + ": every think by hand")
    eq(golden["steps"][0]["code"], "RULES_SWITCHED", name + ": the alias is in effect from tick 0")
    eq({d["rules"] for d in world.deltas}, {ALIAS14}, name + ": every delta under the alias")


def check_g2_mind_fail():
    name = "g2-mind-fail"
    scn, golden, world, trace, im, log = run_mind(name)
    P1, P2 = "n/0/1", "n/0/2"
    eq(im.centres, [(1, 2)], name + ": centre (1,2)")
    eq({k: r["kind"] for k, r in im.sites.items()}, {"0,2": "field", "0,3": "field", "1,3": "woodlot"},
       name + ": the region: two fields and the woodlot (1,3) (stock timberCap 2); no mine")
    eq([im.letter[c] for c in ((0, 1), (1, 1), (2, 1), (2, 2), (2, 3))], ["w"] * 5,
       name + ": the rest of the ring is water")
    eq([[trait_of(scn["seed"], a, n) for n in ("caution", "diligence", "thrift")] for a in (P1, P2)],
       [[3, 8, 1], [0, 0, 4]], name + ": traits (hand-typed draw)")
    # By hand (no tool, coin 0; ticksPerDay 1: every tick starts a day, grain 8 -> 7 at T=1; stepCost 15):
    # T=1 at (1,2) n/0/1 (c 3, d 8, t 1): F = 0, H = 7, W = 300 + 40 - 35 = 305 -> 152: chop:1,3 d1 = 400 +
    #   152 + 80 - 15 = 617 > harvest:0,2 d1 = 217 > harvest:0,3 d2 = 202 > rest 100 + 25 = 125.  n/0/2 (c 0, d 0,
    #   t 4): W = 300 + 160 - 35 = 425 -> 212: chop:1,3 = 400 + 212 - 15 = 597 > rest 325 > harvest 197.  Both
    #   [MOVE 1,3; WORK 1,3], expiresTick 1+1+1+1 = 4.
    # mindBudget 8: T=2 n/0/1's stage 0 (7) runs, n/0/2's (7 > 1) cuts the mind pool; T=3 n/0/2's stage 0
    #   runs, n/0/1's WORK (2 > 1) waits; T=4 both WORKs: T >= 4: expired (charged 2 each).
    # T=4 on the woodlot, grain 4: F = 100, H = 4: n/0/1 W = 320 -> 160: chop d0 = 400 + 160 + 80 = 640 >
    #   harvest:0,3 d1 = 100 + 160 + 80 - 15 = 325; n/0/2 W = 440 -> 220: chop d0 = 620.  [WORK] costs 4: both
    #   run at T=5 (8 <= 8): n/0/1 takes 2 of 2, n/0/2's dry run is DEPLETED.
    # T=5 grain 3 (F = 200), the woodlot empty: n/0/1 (wood 2, fatigue 1, H = 7): harvest:0,3 d1 = 200 + 152 + 80
    #   - 15 = 417 > harvest:0,2 d2 402 > rest 125 + 150 = 275; n/0/2 (H 3, W = 445 -> 222): harvest:0,3 = 200 +
    #   222 - 15 = 407 > rest 325 (no tie in this world).
    eq(thinks_of(log)[:6], [(1, P1, "chop:1,3", 617), (1, P2, "chop:1,3", 597), (4, P1, "chop:1,3", 640),
                            (4, P2, "chop:1,3", 620), (5, P1, "harvest:0,3", 417), (5, P2, "harvest:0,3", 407)],
       name + ": the thinks of T=1, 4 and 5 by hand")
    ex = {int(tr["head"]["tick"]): tr["executed"] for tr in trace if tr["kind"] == "tick"}
    day = lambda n, d: ("sys/day/%d" % n, "ok", None, str(d))      # noqa: E731
    eq([ex[T] for T in (1, 2, 3, 4, 5)],
       [[day(1, 1)], [day(2, 2), ("m/1/n/0/1/0", "ok", None, "3")], [day(3, 4), ("m/1/n/0/2/0", "ok", None, "5")],
        [day(4, 6), ("m/1/n/0/1/1", "expired", "EXPIRED", None), ("m/1/n/0/2/1", "expired", "EXPIRED", None)],
        [day(5, 7), ("m/4/n/0/1/0", "ok", None, "8"), ("m/4/n/0/2/0", "failed", DEP, None)]],
       name + ": T=1..5: the mind pool defers, both orders expire, then DEPLETED")
    mp = {"mind": 8, "principal": 128}
    eq((pools_run([("m/1/n/0/1/0", "mind", 7), ("m/1/n/0/2/0", "mind", 7)], mp),
        pools_run([("m/1/n/0/2/0", "mind", 7), ("m/1/n/0/1/1", "mind", 2)], mp),
        pools_run([("m/4/n/0/1/0", "mind", 4), ("m/4/n/0/2/0", "mind", 4)], mp)),
       (["m/1/n/0/1/0"], ["m/1/n/0/2/0"], ["m/4/n/0/1/0", "m/4/n/0/2/0"]), name + ": the mind pool of 8 by hand")
    # P2 S12: mind plans are cut to cost(0) <= min(tickBudget 128, mindBudget 8) = 8: [MOVE, WORK] (7)
    # and [WORK] (4) fit, a three-stage plan (1 + 1 + 1 + (3 + 3) = 9) would lose its last stage
    eq((m.stage_cost(mind_plan(MV_(1, 3), WK_(1, 3)), 0), m.stage_cost(mind_plan(WK_(1, 3)), 0),
        m.stage_cost(mind_plan(MV_(0, 2), MV_(0, 3), WK_(0, 3)), 0)), (7, 4, 9),
       name + ": costs by hand against the cap 8")
    check(all(m.stage_cost(r["plan"], 0) <= 8 for k, r in world.control.rows("order") if "plan" in r),
          name + ": every mind order within min(tickBudget, mindBudget) = 8")
    eq([world.control.get("order", k)["budgetUsed"] for k in ("m/1/n/0/1", "m/1/n/0/2", "m/4/n/0/2")], ["9", "9", "4"],
       name + ": budgetUsed: 7 + 2 for each expired order (the expired attempt is charged); 4 for the failed one")


def check_g2_mind_external():
    name = "g2-mind-external"
    scn, golden, world, trace, im, log = run_mind(name)
    P, X = "n/0/1", "n/0/0"
    eq(golden["final"]["npc"][X]["controller"], "external", name + ": n/0/0 is external")
    eq((sorted(golden["final"]["mind"]), sorted(golden["final"]["beliefs"])), ([P], [P]),
       name + ": only the internal n/0/1 has a mind row and beliefs")
    # T=1: n/0/0 has only walked to (3,2) (P3: its WORK is the next stage): harvest:3,2 d1 = 500+150+70-15
    #   = 705.  T=2: n/0/0's WORK (enqueued at T=1, before the mind order) takes (3,2) whole; the mind
    #   order's dry run is DEPLETED and n/0/1 thinks again: harvest:5,1 d2 = 500+150+70-30 = 690.
    # tick 2: the switch to the alias succeeds (only a mind order is live) and cancels m/2/n/0/1.
    # T=3: the same state: harvest:5,1 = 690 again.
    # T=6 (5,1), grain 5, fatigue 1: W/2 = 137: chop:4,1 d1 = 400+137+70-15 = 592.
    # T=8 (4,1), wood 2: H = 9, W/2 = 127: mine:3,1 d1 = 400+127+70-15-10 = 572.
    # T=10: the mine is empty (stock 1); n/0/1 at (3,1): craft:4,2 d2 = 870.  T=11: n/0/0's WORK there
    #   fails DEPLETED at its dry run.  Tick 12: the switch back cancels the craft order after its two
    #   MOVEs (pc 2); T=13 at the centre: craft d0 = 900; T=14 tools 1, fatigue 2 (WORKs at T=6, 8, day
    #   10 recovers 6, WORK at 10, CRAFT at 14): rest 100 + 25 x 2 + 300 = 450.
    eq(thinks_of(log), [(1, P, "harvest:3,2", 705), (2, P, "harvest:5,1", 690), (3, P, "harvest:5,1", 690),
                        (6, P, "chop:4,1", 592), (8, P, "mine:3,1", 572), (10, P, "craft:4,2", 870),
                        (13, P, "craft:4,2", 900), (14, P, "rest", 450)], name + ": every think by hand")
    eq([golden["steps"][i]["code"] for i in range(len(golden["steps"]))
        if golden["steps"][i]["code"] not in (TICKED, ACC)], [NA, NA, "RULES_SWITCHED", "RULES_SWITCHED"],
       name + ": pA cannot command the internal body nor cancel a mind order; both switches succeed")
    eq({k: (r["status"], r["pc"], r["reason"]) for k, r in world.control.rows("order")
        if k in ("m/1/n/0/1", "m/2/n/0/1", "m/10/n/0/1", "o/2")},
       {"m/1/n/0/1": ("failed", "0", DEP), "m/2/n/0/1": ("cancelled", "0", "RULES_SWITCHED"),
        "m/10/n/0/1": ("cancelled", "2", "RULES_SWITCHED"), "o/2": ("failed", "0", DEP)},
       name + ": the mind order beaten to (3,2), the two cancelled by switches, n/0/0's late WORK")


def check_g2_mind_limits():
    name = "g2-mind-limits"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(m.stage_cost(mind_plan(MV_(3, 2), WK_(3, 2)), 0) > 6 >= m.stage_cost(mind_plan(MV_(3, 2)), 0), True,
       name + ": a two-stage plan exceeds tickBudget 6, one stage fits")
    # Every plan is cut to its first stage: a think on every arrival; at distance 0 the WORK alone
    # (U + 15): T=2 harvest:3,2 d0 = 720, T=4 mine d0 = 597, T=6 chop d0 = 600, T=8 craft d0 900.
    eq(thinks_of(log)[:8], [(1, P, "harvest:3,2", 705), (2, P, "harvest:3,2", 720), (3, P, "mine:3,1", 582),
                            (4, P, "mine:3,1", 597), (5, P, "chop:4,1", 585), (6, P, "chop:4,1", 600),
                            (7, P, "craft:4,2", 885), (8, P, "craft:4,2", 900)], name + ": the first eight thinks")
    check(all(len(r["plan"]) == 1 for k, r in world.control.rows("order") if "plan" in r),
          name + ": every mind order has one stage")


def check_g2_mind_limits_span():
    name = "g2-mind-limits-span"
    scn, golden, world, trace, im, log = run_mind(name)
    # ticksPerStep 5, maxSpanTicks 5: [MOVE, WORK] (span 5) fits.  T=25 (4,2), grain 3 (days at
    # T=10, 20), tools 1: F = 200, H = 13, W/2 = 117: harvest:5,1 d2 = 200+117+70-30 = 357; its
    # plan [MOVE 4,1; MOVE 5,1; WORK] spans 10 > 5 and loses the WORK.  T=31 at (5,1), grain 2
    # (day at T=30): F = 300, H = 12, W/2 = 120: harvest d0 = 490 -> [WORK].
    eq([(T, k, u) for T, a, k, u in thinks_of(log) if T in (25, 31)], [(25, "harvest:5,1", 357), (31, "harvest:5,1", 490)],
       name + ": T=25 and T=31 by hand")
    eq((world.control.get("order", "m/25/n/0/1")["plan"], world.control.get("order", "m/31/n/0/1")["plan"]),
       (mind_plan(MV_(4, 1), MV_(5, 1), step="5"), mind_plan(WK_(5, 1))),
       name + ": the span limit cuts the WORK; the next think finishes the job")
    # P3 S3.3: the second MOVE ran at T=31 (readyTick 31 + 5 = 36), so the order made at T=31 is due at 36
    eq((world.control.get("job", "m/25/n/0/1/1")["dueTick"], world.control.get("job", "m/31/n/0/1/0")["dueTick"]),
       ("31", "36"), name + ": the first job of a mind order made right after a MOVE waits for readyTick")


def check_g2_mind_limits_rest():
    name = "g2-mind-limits-rest"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    # tickBudget 3 < cost of any one stage: every plan is cut to nothing = a rest (thinkAt T + 3).
    # T=10 day 1: grain 0 -> hunger 1: F = 250 + 500 = 750: harvest:3,2 = 750+150+70-15 = 955.
    eq(thinks_of(log), [(1, P, "harvest:3,2", 705), (4, P, "harvest:3,2", 705), (7, P, "harvest:3,2", 705),
                        (10, P, "harvest:3,2", 955)], name + ": every think by hand")
    eq((len(world.deltas), golden["final"]["mind"]), (1, {P: {"thinkAt": "13"}}),
       name + ": no mind order, only the daily delta; thinkAt 10 + 3")


def check_g2_belief():
    name = "g2-belief"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(7, 3)], name + ": centre (7,3)")
    eq(sorted(k for k, r in im.sites.items() if r["kind"] == "mine"), ["8,3", "9,2", "9,4"], name + ": the mines")
    eq([im.letter[c] for c in ((9, 3), (8, 2), (8, 4))], ["m", "p", "p"], name + ": a mountain between the far mines")
    eq([trait_of(scn["seed"], P, n) for n in ("caution", "diligence", "thrift")], [2, 6, 6],
       name + ": traits (hand-typed draw)")
    # By hand (c 2, d 6, t 6: 10d = 60, mines -20, sell +60; rest 175 + 150f; tool; keep ore 1; M < 1, so
    # no S (P4: wood at 20, bid 18)):
    # The market's ore (stock 8 < target 10) rises 1 a day (6 x 2 div 100 = 0 -> +1): 10 at T=8,
    #   15 at T=18, 17 at T=22; its affordable price 40 div 2 = 20 -> 22 is never reached.
    # T=1 (7,3), grain 8, tools 1: H = 18, W/2 = 225: mine:8,3 d1 = 225+60-15-20 = 250 > rest 175 (the far
    #   mines are outside the window).
    # T=3 (8,3), ore 2, fatigue 1, grain 7: H 23, W/2 212: rest 325 > mine:9,2 = mine:9,4 d2 (212+60-30-20 =
    #   222) > sell 1 ore (bid 6: 150 + 3 + 60 - 15 = 198).
    # T=9 (8,3), grain 4, fatigue 0: H = 20, W/2 = 220: mine:9,2 = mine:9,4 d2 = 220+60-30-20 = 230 (a tie the
    #   draw decides; around the mountain (9,3)) > sell:ore:s/0 q 1 = 150 + 9 div 2 + 60 - 15 = 199 > rest 175.
    #   (9,2): the centre is 2 away, outside the window (sightRadius 1): the belief of s/0 stays at seenAt 9
    #   (ore 10, bid 9, bidDepth min(40 div 9, 20 - 8) = 4).
    # T=18 (9,2), grain 0, ore 4: sell:ore:s/0, q = min(4 - 1, 10, 4) = 3, 3 steps: 150 + 27 div 2 + 60 - 15 x 3
    #   = 178 > rest 175.
    # T=22 at the centre: 3 x 15 = 45 > coin 40: MARKET_EMPTY; the think learns bidDepth 0, then the
    #   window rewrites it with min(40 div 15, 12) = 2: SELL 2: 150 + 30 div 2 + 60 = 225.
    # T=23 hunger 3: F = 1000: buygrain q = min(4, 10, 20, 30 div 2) = 4: 1100.  T=24: the market's coin
    #   14 < bid 15: no sale; rest 175.
    tie = sorted(["mine:9,2", "mine:9,4"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, P, 9, k))
    eq(thinks_of(log), [(1, P, "mine:8,3", 250), (3, P, "rest", 325), (9, P, tie[0], 230),
                        (12, P, "rest", 325), (18, P, "sell:ore:s/0", 178), (22, P, "sell:ore:s/0", 225),
                        (23, P, "buygrain:s/0", 1100), (24, P, "rest", 175)],
       name + ": every think (key, U) by hand")
    eq(tie[0], "mine:9,2", name + ": the draw puts mine:9,2 first (the story's far mine, 3 steps from the centre)")
    eq((trace[17]["prices"]["s/0"]["ore"], trace[21]["prices"]["s/0"]["ore"], bid_indep(scn["params"], 15),
        bid_indep(scn["params"], 17)), (15, 17, 13, 15), name + ": ore 15 at T=18, 17 at T=22; bids 13, 15")
    eq(world.control.get("order", "m/18/n/0/1")["reason"], MEMPTY, name + ": the stale sell fails MARKET_EMPTY")
    eq(log.learned, [(T, P, []) for T in (1, 3, 9, 12, 18, 22, 23, 24)],
       name + ": the depth learned at T=22 is at the market in the window (rewritten right after)")


def check_g2_market_learn():
    name = "g2-market-learn"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    # The g2-belief world; pA's n/0/0 sells its tool at T=15 at the affordable tools price 22
    # (stock 2 < 4: 40 div 2 = 20 -> 22), bid 19: market coin 40 -> 21.  From T=16 the ore price
    # is held at 21 div 2 = 10 -> 11 (bid 9).
    # T=18 as in g2-belief: sell:ore:s/0 q 3 on the belief of T=9 (178).  T=19: the stage-0 dry run
    #   finds 3 x 9 = 27 > 21: MARKET_EMPTY, nobody moved (pc 0).  The think at T=19 learns bidDepth
    #   ore 0 with seenAt 19 (M4 S8c; the prices stay those of T=9, ore 10): no sell candidate; rest
    #   175; T=25 rest again.
    eq(thinks_of(log)[4:], [(18, P, "sell:ore:s/0", 178), (19, P, "rest", 175), (25, P, "rest", 175)],
       name + ": the failure is learned once and never rebuilt")
    eq((trace[15]["bal"]["s/0"]["coin"], trace[16]["prices"]["s/0"]["ore"]), (21, 11),
       name + ": the tool sale drains the market; the ore price falls to its affordable 11")
    b = world.control.get("belief", [P, "s/0"])
    eq((b["seenAt"], b["bidDepth"]["ore"], b["prices"]["ore"]), ("19", "0", "10"),
       name + ": the belief of T=9 with bidDepth ore 0, seenAt 19 (M3 S7.2, M4 S8c)")
    eq(log.learned[5], (19, P, ["s/0"]), name + ": T=19 learns at s/0, outside the window")
    nl = log.nolearn[19, P]
    eq((nl["key"], nl["U"], nl["plan"][-1]["ops"]), ("sell:ore:s/0", 178, [SELL_("ore", 3)]),
       name + ": pre-ruling, T=19 would rebuild SELL 3 at s/0 (and fail at every tick)")


def check_g2_mind_trade():
    name = "g2-mind-trade"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(1, 4)], name + ": centre (1,4)")
    # By hand (c 4, d 8, t 4; grain 2, coin 60, no tool; keep wood 0; tools stock 9 of target 4: no room,
    # so no mt and K stays closed, P4 S3, even after the purchase):
    # T=1: buytools:s/0 (coin 60 >= 30, askDepth 9) = 700 > buygrain (q = min(4, 10, 20, 60 div 2)) =
    #   F 300 + 100 = 400.  T=2 (tools 1, coin 30): buygrain = 400.
    # T=3 (grain 6, coin 22): H = 16, W/2 = 190: chop:2,3 d2 = 190+80-30 = 240 > rest 125.
    # T=19 (2,3), wood 6: wood rose at T=8, 16 (stock 10 < 20; affordable 238 div 10 -> 26): 6, bid 5:
    #   sell:wood:s/0 q = min(6, 10, min(238 div 5, 40 - 10)) = 6: 150 + 30 div 2 + 40 - 15 x 2 = 175.
    eq([(T, k, u) for T, a, k, u in thinks_of(log)][:3] + [(T, k, u) for T, a, k, u in thinks_of(log) if T == 19],
       [(1, "buytools:s/0", 700), (2, "buygrain:s/0", 400), (3, "chop:2,3", 240), (19, "sell:wood:s/0", 175)],
       name + ": the trades by hand")
    eq([(d["tick"], d["ops"]) for d in world.deltas if any(op["kind"] in ("SELL", "BUY") for op in d["ops"])],
       [("2", [BUY_("tools", 1)]), ("3", [BUY_("grain", 4)]), ("22", [SELL_("wood", 6)])],
       name + ": three trades")


def check_g2_market_depth():
    name = "g2-market-depth"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    # By hand (grain 18, keep 8: surplus 10; market coin 4, grain bid 1: bidDepth min(4, 80 - 40) = 4):
    # T=1: sell:grain:s/0 q = min(10, 10, 4) = 4: 150 + 4 div 2 + 40 = 192 > rest 125.
    # T=2: sold (market coin 0): bidDepth 0, no sell candidate: rest.  T=3: pA buys 2 grain (+4 coin).
    # T=5: q 4 again (192); T=6, T=9: rest.
    eq(thinks_of(log), [(1, P, "sell:grain:s/0", 192), (2, P, "rest", 125), (5, P, "sell:grain:s/0", 192),
                        (6, P, "rest", 125), (9, P, "rest", 125)], name + ": every think by hand")
    pre = log.pre[1, P]
    eq((pre["key"], pre["plan"][-1]["ops"]), ("sell:grain:s/0", [SELL_("grain", 10)]),
       name + ": without depth (M3 before S11) the same view sells 10 and fails MARKET_EMPTY")


def check_g2_arbitrage():
    name = "g2-arbitrage"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(4, 4), (1, 5)], name + ": s/0 (4,4), s/1 (1,5)")
    # By hand (c 3, d 1, t 9, coin 400, tool, keep wood 2, stepCost 25; D(s/0, s/1) = 4; rest = 100 +
    # 25 x 8 + 150 fatigue = 300 + 150f; fatigueRecovery 0, restTicks 10):
    # T=1 (4,4), grain 8: H = 18, W/2 = 285: rest 300 > harvest d1 = 0 + 285 + 10 - 25 = 270.
    # T=11, grain 3: F = 200, H = 13, W/2 = 297: the three fields next to the centre, (3,4), (4,3), (4,5), d1 =
    #   200+297+10-25 = 482: a tie the draw orders.
    # T=13 at (3,4), fatigue 1 for good: rest 450.  s/1's wood (pB took 10 at T=1) rose 2 a day to 52
    #   (its affordable price 700 div 10 = 70 -> 77 does not bind): trade:wood:s/0:s/1: pi = 46 - 40 =
    #   6, q = min(10, 400 div 40, 20, min(700 div 46, 40 - 10)) = 10: 100 + 300 + 180 - 25 x (1 + 4) =
    #   455 > 450.  untilTick = 13 + 2 + (1 + 1) x 5 = 25 (M4 S8b).
    # T=15 at s/0 with 10 wood (s/1's price 54, bid 48): sell:wood:s/1 q 10 = 150 + 240 + 90 - 100 = 380
    #   < rest 450: committed (M4 S8b), the sale is the only candidate; four MOVEs and SELL 10 at T=20
    #   (price 60, bid 54: +540; stock 10 + 10 = 20 <= 2 x 20).
    f3 = sorted(["harvest:3,4", "harvest:4,3", "harvest:4,5"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, P, 11, k))
    eq(sorted(k for k, u in cands_at(log, 11) if u == 482), sorted(f3), name + " T=11: the three fields tie at 482")
    eq([(T, k, u) for T, a, k, u in thinks_of(log) if T in (11, 13, 15)],
       [(11, f3[0], 482), (13, "trade:wood:s/0:s/1", 455), (15, "sell:wood:s/1", 380)],
       name + ": the trade and the delivery by hand")
    eq(cands_at(log, 15), [("sell:wood:s/1", 380)], name + " T=15: no rest, no other candidate (M4 S8b)")
    eq({"resource": "wood", "from": "s/0", "to": "s/1", "untilTick": "25"} in
       [d["intent"] for T, a, d in log.thinks if T == 13], True, name + ": the intent of T=13, untilTick 25")
    sells = [(d["tick"], d["ops"]) for d in world.deltas if any(op["kind"] == "SELL" for op in d["ops"])]
    eq(sells, [("20", [SELL_("wood", 10)])], name + ": all 10 sold at s/1 at T=20")
    eq(golden["final"]["balances"][P]["coin"], "540", name + ": 400 - 400 + 10 x 54")
    # The carrier that rests and loses the cargo (M3 S7.5 before M4 S8b), by hand: at T=15 rest
    # 450 > 380 wins; restTicks 10 puts the next think at T=25, after the M3 untilTick 13 + 2 + 1 x 5
    # = 20: the intent is gone, and the 10 wood bought for 400 are never delivered.
    nc = log.nocommit[15, P]
    eq((nc["key"], nc["U"], [k for k, u in nc["cands"]][:2]), ("rest", 450, ["rest", "sell:wood:s/1"]),
       name + ": without the commitment the carrier rests at T=15")
    eq(log.nocommit[13, P]["intent"]["untilTick"], "20", name + ": the M3 untilTick of the same trade")


def check_g2_price_cap():
    name = "g2-price-cap"
    scn, golden, world, trace, im, log = run_mind(name)
    P, S = "n/0/1", "s/0"
    eq(im.centres, [(7, 2)], name + ": the g2-work map")
    # By hand: wood stock 0 < target 4, price 100, market coin 80, bidPerMille 900.
    # M3 S6 alone: 100 + max(1, 100 x 4 div 40) = 110, then 121, 133: bids 99, 108, 119 > 80, so
    #   bidDepth 80 div 99 = 0: nobody could ever sell wood here.
    # M4 S8a: c = 80 div (4 - 0) = 20, a = max(1, min(1000, 20 x 1000 div 900)) = 22: T=4 (day 1)
    #   110 -> 22 (lowered from 100); T=8: 22 + max(1, 22 x 4 div 40) = 24 -> 22; T=12: 22.
    #   bid 19 x shortfall 4 = 76 <= 80.
    eq([trace[T - 1]["prices"][S]["wood"] for T in (3, 4, 8, 12)], [100, 22, 22, 22],
       name + ": the affordable wood price, lowered from 100 and then held")
    eq([adjust_indep(scn["params"], 100, 0, 4), adjust_indep(scn["params"], 22, 0, 4), bid_indep(scn["params"], 22)],
       [110, 24, 19], name + ": the M3 prices the cap replaces; the bid at 22")
    # n/0/1 (c 8, d 7, t 2; tool; keep wood 0): chops at (6,2) (T=1, T=7); at T=12 (6,2), wood 6:
    # sell:wood:s/0 q = min(6, 10, min(80 div 19 = 4, 8 - 0)) = 4: 150 + 76 div 2 + 20 - 15 = 193.
    # SELL 4 at T=14: +76 coin; the market holds wood 4 = target, coin 4.
    eq([(T, k, u) for T, a, k, u in thinks_of(log) if T == 12], [(12, "sell:wood:s/0", 193)],
       name + " T=12: the sale into the affordable price, by hand")
    sells = [(d["tick"], d["ops"]) for d in world.deltas if any(op["kind"] == "SELL" for op in d["ops"])]
    eq(sells, [("14", [SELL_("wood", 4)])], name + ": 4 wood sold at T=14")
    eq((golden["final"]["balances"][P]["coin"], golden["final"]["balances"][S]["coin"],
        golden["final"]["balances"][S]["wood"], golden["final"]["markets"][S]["prices"]["wood"]),
       ("76", "4", "4", "22"), name + ": coin 76; the market keeps 4 coin; at the target the price stays 22")
    eq((80 // bid_indep(scn["params"], 121), 80 // bid_indep(scn["params"], 133)), (0, 0),
       name + ": under M3 S6 alone bidDepth 0: no sell candidate")


def check_g2_market_ceiling():
    name = "g2-market-ceiling"
    scn, golden, world, trace, im, log = run_mind(name)
    P, X, S = "n/0/1", "n/0/0", "s/0"
    eq(im.centres, [(7, 2)], name + ": the g2-work map")
    # By hand: grain stock 78, target 40: the room below the ceiling is 80 - 78 = 2; coin 200, grain
    # priced 20 (bid 18); persons hold 12 grain (keep 8).  No site, no day start.  The market's tools stock
    # is 8 = 2 x target (bidDepth tools 0): no mt, K closed, so r10's new candidates stay out (P4 S3).
    # T=1: pA's SELL 3 passes INSUFFICIENT (12 >= 3) and the coin check (3 x 18 = 54 <= 200), then
    #   3 > room 2: MARKET_EMPTY (M5 S4).  Under M4 the coin check was the last: accepted, stock 81 > 80.
    # T=1 think of n/0/1 (c 8, d 7, t 2): bidDepth = min(200 div 18 = 11, 2) = 2: sell:grain:s/0 q =
    #   min(12 - 8, 10, 2) = 2: 150 + 36 div 2 + 20 = 188 > rest 150.  SELL 2 at T=2: stock 80, coin 164.
    # T=2: room 0: bidDepth 0: no sell candidate although 2 grain are surplus: rest 150 (and at T=5, 8).
    # T=3: pA's SELL 1: 1 > room 0: MARKET_EMPTY (under M4: accepted, 81).
    eq(golden["final"]["orders"]["o/1"], {"status": "failed", "pc": "0", "reason": MEMPTY},
       name + ": the sale of 3 beyond the room of 2 fails")
    eq((12 >= 3, 3 * bid_indep(scn["params"], 20) <= 200, 78 + 3 > 2 * 40), (True, True, True),
       name + ": by hand, M4's checks (holding, coin) passed it and the stock would have been 81 > 80")
    eq(thinks_of(log), [(1, P, "sell:grain:s/0", 188), (2, P, "rest", 150), (5, P, "rest", 150), (8, P, "rest", 150)],
       name + ": every think by hand")
    eq(cands_at(log, 2), [("rest", 150)], name + " T=2: with the room 0 there is no sell candidate")
    eq([log.thinks[0][2]["beliefs"]["s/0"]["bidDepth"]["grain"], log.thinks[1][2]["beliefs"]["s/0"]["bidDepth"]["grain"]],
       ["2", "0"], name + ": the believed depth is the room: 2, then 0")
    eq(golden["final"]["orders"]["o/2"], {"status": "failed", "pc": "0", "reason": MEMPTY},
       name + ": the sale of 1 at room 0 fails")
    eq((golden["final"]["balances"][S]["grain"], golden["final"]["balances"][S]["coin"],
        golden["final"]["balances"][P]["coin"], golden["final"]["balances"][X]["grain"]), ("80", "164", "36", "12"),
       name + ": the stock stops at twice the target; n/0/1 got 36; n/0/0 kept its 12 grain")


# ---- M4 and M5 population and tax scenarios ------------------------------------------------------

def pops_of(trace, i):
    return {s_: (r["count"], r["hungerDays"], r["births"], r["deaths"], r["migratedIn"], r["migratedOut"])
            for s_, r in trace[i]["population"].items()}


def check_g2_pop_basic():
    name = "g2-pop-basic"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(4, 7), (7, 7)], name + ": the g2-craft map")
    pp = {k: int(v) for k, v in scn["params"]["population"].items()}
    # Population 5 + 5, max 10; grainPerMille 100: need = (count x 100 + 999) div 1000 = 1 for 1..10
    # people (rounded up); births 150 per mille on even days into birthAcc; deaths from the 2nd hungry
    # day, 5 x 50 div 1000 = 0 -> the minimum 1.  T=1: pA's n/0/0 buys s/0's 60 grain.  Day d at T=2d.
    # s/0 (no grain): d1 hungry 1; d2..d6 one death a day: 4, 3, 2, 1, then k = min(1, max(1, 0)) = 1:
    #   the last one (T=12); from d7 need 0 = eat: hungerDays 0, and no birth (count 0).
    # s/1 (60 grain) eats 1 a day; births on even days: d2 acc 750 -> 0 born; d4 750 + 750 = 1500 -> 1
    #   (acc 500); d6 6 x 150 + 500 = 1400 -> 1 (400); d8 7 x 150 + 400 = 1450 -> 1 (450); d10 1200 +
    #   450 = 1650 -> 1 (650); d12 1350 + 650 = 2000 -> min(2, 10 - 9) = 1 (acc 0: the second whole
    #   birth is lost at the maximum); d14 1500 -> min(1, 0) = 0 (acc 500).
    def need(c):
        return (c * pp["grainPerMille"] + 999) // 1000
    eq([need(c) for c in (1, 5, 9, 10)], [1, 1, 1, 1], name + ": 1 to 10 people need 1 grain (rounded up)")
    want = {}
    c0, hd0, d0 = 5, 0, 0
    for d in range(1, 16):
        hd0 = hd0 + 1 if need(c0) > 0 else 0
        if hd0 >= 2 and c0 >= 1:
            c0, d0 = c0 - 1, d0 + 1
        want[d] = (c0, hd0, d0)
    eq([want[d][0] for d in range(1, 16)], [5, 4, 3, 2, 1, 0] + [0] * 9, name + ": s/0 counts by hand")
    eq({d: (q[0], q[1], q[3]) for d, q in ((T // 2, pops_of(trace, T)["s/0"]) for T in range(2, 31, 2))}, want,
       name + ": s/0 dies out (the minimum 1, then the last 1 of 1 at T=12) and stays at 0")
    eq([pops_of(trace, T)["s/1"][0] for T in range(2, 31, 2)], [5, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 10, 10],
       name + ": s/1 grows every 2nd day from accumulated fractions up to max 10")
    eq([trace[T]["population"]["s/1"]["birthAcc"] for T in (4, 8, 12, 16, 20, 24, 28)],
       [750, 500, 400, 450, 650, 0, 500], name + ": s/1's birthAcc after each birth day")
    eq(trace[30]["bal"]["s/1"]["grain"], 45, name + ": s/1's population ate 1 a day for 15 days")
    eq(golden["final"]["population"],
       {"s/0": {"settlementId": "s/0", "count": "0", "hungerDays": "0", "birthAcc": "0", "toolAcc": "0", "births": "0",
                "deaths": "5", "migratedIn": "0", "migratedOut": "0", "incarnated": "0"},
        "s/1": {"settlementId": "s/1", "count": "10", "hungerDays": "0", "birthAcc": "500", "toolAcc": "0", "births": "5",
                "deaths": "0", "migratedIn": "0", "migratedOut": "0", "incarnated": "0"}}, name + ": final population by hand")
    eq(golden["final"]["ledger"]["grain"]["sinks"]["eat"], "30",
       name + ": the ledger's eat holds n/0/0's 15 meals and the population's 15 (M4 S6.1)")
    # The frozen small population of the earlier rule, by hand: need = count x 100 div 1000 = 0 and
    # births = count x 150 div 1000 = 0 for 5 people: s/0 would never be hungry nor die without its
    # grain, s/1 would never eat nor grow: both stay at 5 for ever.
    eq([(c * 100 // 1000, c * 150 // 1000) for c in (5, 6)], [(0, 0), (0, 0)],
       name + ": the old floors: no meal, no birth below 10 and 7 people")


def check_g2_pop_work():
    name = "g2-pop-work"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(4, 7), (7, 7)], name + ": the g2-craft map")
    eq({k: (r["settlement"], r["stock"]) for k, r in im.sites.items() if r["kind"] == "field"},
       {"4,6": ("s/0", "2"), "5,7": ("s/0", "2"), "5,8": ("s/0", "2"), "6,8": ("s/1", "2"), "7,8": ("s/1", "2"),
        "8,6": ("s/1", "2"), "8,7": ("s/1", "2"), "8,8": ("s/1", "2")},
       name + ": the fields of each settlement, fieldCap 4 div 2 = 2 each, no regrowth")
    # By hand (M5 S4a, then M4 S6): need = count (grainPerMille 1000), want = (count x 400 + 999) div
    # 1000: 6 -> 3 (2.4 up), 12 -> 5 (4.8 up); migrateDays 1, migratePerMille 1000; day d at T = 3d.
    # T=1: n/0/0 (pA, a tool) walks to 4,6 and harvests it at T=2 (P3): 2 of 2.  pB's n/1/0 buys s/1's
    #   20 grain at T=1.
    # Day 1: s/0 want 3: 4,6 is empty (not written), 5,7 gives 2, 5,8 1; eats 6 of 23 (17 left).
    #   s/1 want 3: 6,8 2, 7,8 1; eats 3 of 6: hungry 1: all 6 move to s/0 (17 > 0); s/1 is empty.
    # Day 2: s/0 (12) want 5: only 5,8's last 1 (its fields are spent); eats 12 of 18 (6 left).  s/1
    #   (0) works nothing: 8,6, 8,7, 8,8 keep 2, 7,8 keeps 1.
    # Day 3: s/0 eats its 6 of 12: hungry 1; m = 12 but nobody has more grain than its 0: no move.
    # T=10: pB gives s/1 10 grain.  Day 4: s/0 hungry 2: its 12 resettle s/1 (10 > 0); s/0 is empty.
    # Day 5: s/1 (12) want 5: 7,8 1 + 8,6 2 + 8,7 2; eats 12 of 15.  Day 6: 8,8 2; eats 5 of 12: hungry,
    #   no destination (s/0 has 0).
    at = lambda T: trace[T + 1] if T <= 9 else trace[T + 2]     # noqa: E731 (index of the state after T)
    eq([(at(T)["population"]["s/0"]["count"], at(T)["population"]["s/1"]["count"],
         at(T)["bal"]["s/0"]["grain"], at(T)["bal"]["s/1"]["grain"]) for T in (3, 6, 9, 12, 15, 18)],
       [(12, 0, 17, 0), (12, 0, 6, 0), (12, 0, 0, 0), (0, 12, 0, 10), (0, 12, 0, 3), (0, 12, 0, 0)],
       name + ": counts and settlement grain day by day")
    work = {}
    for d in world.deltas:
        if d["cause"]["jobId"].startswith("sys/day/"):
            work[d["tick"]] = [(c["key"], c["before"]["stock"], c["after"]["stock"]) for c in d["changes"]
                               if c["table"] == "site"]
    eq(work, {"3": [("5,7", "2", "0"), ("5,8", "2", "1"), ("6,8", "2", "0"), ("7,8", "2", "1")],
              "6": [("5,8", "1", "0")], "9": [], "12": [],
              "15": [("7,8", "1", "0"), ("8,6", "2", "0"), ("8,7", "2", "0")], "18": [("8,8", "2", "0")]},
       name + ": the fields each daily delta takes from (several per day, the spent and the empty untouched)")
    eq([(d["tick"], [c["key"] for c in d["changes"] if c["table"] == "site"]) for d in world.deltas
        if d["cause"]["orderId"] == "o/1"], [("1", []), ("2", ["4,6"])],
       name + ": n/0/0 walked at T=1 and took field 4,6 at T=2, before the population's first day")
    eq(golden["final"]["population"],
       {"s/0": {"settlementId": "s/0", "count": "0", "hungerDays": "0", "birthAcc": "0", "toolAcc": "210",
                "births": "0", "deaths": "0", "migratedIn": "6", "migratedOut": "12", "incarnated": "0"},
        "s/1": {"settlementId": "s/1", "count": "12", "hungerDays": "1", "birthAcc": "0", "toolAcc": "150",
                "births": "0", "deaths": "0", "migratedIn": "12", "migratedOut": "6", "incarnated": "0"}},
       name + ": final population by hand (toolAcc: 5 per person a day with tools: s/0 6 + 12 + 12 + 12, s/1 6 + "
       "12 + 12; no tool wears out)")
    g = golden["final"]["ledger"]["grain"]
    eq((g["sources"]["harvest"], g["sinks"]["eat"]), ("16", "56"),
       name + ": harvest 2 (n/0/0) + 3 + 3 + 1 + 5 + 2 (the population); eat 12 (persons) + 9 + 12 + 6 + 0 + "
       "12 + 5 (the population)")


def check_g2_pop_goods():
    name = "g2-pop-goods"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(4, 7), (7, 7)], name + ": the g2-craft map")
    # By hand (M5 S4b): population 10 each, need (10 x 100 + 999) div 1000 = 1 (11 people: 2), w0
    # (10 x 500 + 999) div 1000 = 5 (11: 6); granary cap 2 x 40 - grain + need; toolAcc += 250 a person
    # while the settlement holds tools; a birth needs 5 wood.  Markets: grain 78, tools 4, wood 7.
    # T=1: pA's n/0/0 buys s/0's 4 tools (120) and 10 grain (20): s/0 grain 68, tools 0.
    # s/0 (no tools): day 1 w0 (5 + 1) div 2 = 3, cap 80 - 68 + 1 = 13: 3 from 4,6; eats 1 (70).
    #   Day 2: 3 (73 - 1 = 72); births 10 x 200 = 2000 -> 2, wood 7 div 5 = 1: 1 born, 5 wood built,
    #   wood 2, birthAcc 0.  Day 3 (11): w0 (6 + 1) div 2 = 3, cap 80 - 72 + 2 = 10: 3 (75 - 2 = 73).
    #   Day 4: cap 9: 3 = 4,6's last 1 + 2 of 5,7 (76 - 2 = 74); births 2200 -> 2, wood 2: none,
    #   birthAcc 200 (the whole births are dropped).
    # s/1 (tools 4): day 1 w0 5, cap 80 - 78 + 1 = 3: 3 from 6,8 (81 - 1 = 80); toolAcc 2500: 2 tools
    #   worn, 500 carried.  Day 2: cap 1: 1 (81 - 1 = 80); toolAcc 500 + 2500 = 3000: min(3, 2) = 2 worn
    #   (tools 0), 1000 capped to 999; 1 birth (wood 7 -> 2).  T=5: pB gives s/1 a tool.  Day 3 (11,
    #   tools 1): w0 6, cap 2: 2 (82 - 2 = 80); toolAcc 999 + 2750 = 3749: min(3, 1) = 1 worn, 2749 ->
    #   999.  Day 4 (no tools): w0 3, cap 2: 2 (82 - 2 = 80); no wear; no birth (wood 2).
    at = lambda T: trace[T] if T <= 4 else trace[T + 1]       # noqa: E731 (one accept before T=1, one after T=4)
    eq([(at(T)["bal"]["s/0"]["grain"], at(T)["bal"]["s/1"]["grain"], at(T)["bal"]["s/1"]["tools"],
         at(T)["population"]["s/1"]["toolAcc"]) for T in (2, 4, 6, 8)],
       [(70, 80, 2, 500), (72, 80, 0, 999), (73, 80, 0, 999), (74, 80, 0, 999)],
       name + ": grain, s/1's tools and toolAcc day by day (carried 500, capped at 999)")
    work = {}
    for d in world.deltas:
        if d["cause"]["jobId"].startswith("sys/day/"):
            work[d["tick"]] = [(c["key"], c["before"]["stock"], c["after"]["stock"]) for c in d["changes"]
                               if c["table"] == "site"]
    eq(work, {"2": [("4,6", "10", "7"), ("6,8", "10", "7")], "4": [("4,6", "7", "4"), ("6,8", "7", "6")],
              "6": [("4,6", "4", "1"), ("6,8", "6", "4")], "8": [("4,6", "1", "0"), ("5,7", "10", "8"), ("6,8", "4", "2")]},
       name + ": s/0 halved (3 a day), s/1 under the granary cap (3, 1, 2, 2)")
    eq([(c["after"]["count"], c["after"]["births"], c["after"]["birthAcc"]) for d in world.deltas
        if d["cause"]["jobId"] in ("sys/day/2", "sys/day/4") for c in d["changes"]
        if c["table"] == "population" and c["key"] == "s/0"],
       [("11", "1", "0"), ("11", "1", "200")], name + ": 2 births, 1 for the wood; then none for 2 wood")
    led = golden["final"]["ledger"]
    eq((led["tools"]["sinks"]["wear"], led["wood"]["sinks"]["build"], led["grain"]["sources"]["harvest"]),
       ("5", "10", "20"), name + ": 2 + 2 + 1 tools worn, 2 x 5 wood built, 12 + 8 grain produced")
    eq(golden["final"]["population"]["s/1"],
       {"settlementId": "s/1", "count": "11", "hungerDays": "0", "birthAcc": "200", "toolAcc": "999", "births": "1",
        "deaths": "0", "migratedIn": "0", "migratedOut": "0", "incarnated": "0"}, name + ": s/1's final row by hand")


def check_g2_pop_migrate():
    name = "g2-pop-migrate"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(4, 1), (1, 2), (5, 5)], name + ": the g2-terrain-c map")
    # 10 per settlement, 1 grain a person a day; migration 200 per mille from the 2nd hungry day.
    # T=1: n/0/0 buys s/0's 100 grain.  Day 1: s/1, s/2 eat 10 (90 each); s/0 hungry 1.
    # Day 2 (T=4): s/1 and s/2 eat 10 (80 = 80); s/0 hungry 2: m = 10 x 200 div 1000 = 2; the tie at 80
    #   goes to s/1 (settlementId order); the 2 did not eat at s/1 that day (s/1 ate 10, not 12).
    # Day 3: s/1 eats 12 (68), s/2 10 (70): m = 8 x 0.2 = 1 to s/2 (70 > 68).  Days 4-6: 1 a day to s/2
    #   (59 > 56, 47 > 44, 34 > 32).  Day 7: m = 4 x 200 div 1000 = 0: nobody moves.
    # Day 9: s/1 (12) and s/2 (14) eat their last 8 and 6; day 10 (T=20): both hungry 2, m = 2: no
    #   settlement has more grain than 0: no destination.
    eq([pops_of(trace, T)["s/1"][0] for T in (2, 4, 6)], [10, 12, 12], name + ": day 2 brings 2 to s/1")
    eq((trace[2]["bal"]["s/1"]["grain"], trace[4]["bal"]["s/1"]["grain"], trace[6]["bal"]["s/1"]["grain"]),
       (90, 80, 68), name + ": s/1 ate 10 on day 2 (the migrants did not eat there) and 12 on day 3")
    eq([pops_of(trace, T)["s/2"][0] for T in range(4, 16, 2)], [10, 11, 12, 13, 14, 14],
       name + ": then one a day to s/2, the destination with more grain, until m = 0")
    eq([pops_of(trace, T)["s/0"][5] for T in (18, 20, 24)], [6, 6, 6], name + ": nobody leaves s/0 after day 6")
    eq([(pops_of(trace, T)["s/1"][1], pops_of(trace, T)["s/1"][0], pops_of(trace, T)["s/2"][0]) for T in (20, 24)],
       [(2, 12, 14), (4, 12, 14)], name + ": hungry s/1 and s/2 have no destination (every market is empty)")
    eq({s_: (r["count"], r["migratedIn"], r["migratedOut"]) for s_, r in golden["final"]["population"].items()},
       {"s/0": ("4", "0", "6"), "s/1": ("12", "2", "0"), "s/2": ("14", "4", "0")}, name + ": final population")
    eq(golden["final"]["ledger"]["grain"]["sinks"]["eat"], "212",
       name + ": 100 + 100 eaten by the populations, 12 by n/0/0")


def check_g2_tax():
    name = "g2-tax"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(7, 2)], name + ": the g2-work map")
    # Coin 2 each; tax 1.  pA's n/0/0 gives its 2 coin to pC's n/0/2 at T=1 (n/0/2 holds 4).
    # Day 1 (T=4): n/0/0 0 < 1 pays nothing; n/0/1 2 -> 1; n/0/2 4 -> 3; s/0 200 -> 202.
    # Day 2: n/0/1 -> 0, n/0/2 -> 2 (204).  Day 3: n/0/2 -> 1 (205).  Day 4: n/0/2 -> 0 (206).  Day 5:
    #   nobody can pay.  The external n/0/2 pays like everybody; no debt is recorded.
    eq([tuple(trace[T]["bal"][a]["coin"] for a in ("n/0/0", P, "n/0/2", "s/0")) for T in (4, 8, 12, 16, 20)],
       [(0, 1, 3, 202), (0, 0, 2, 204), (0, 0, 1, 205), (0, 0, 0, 206), (0, 0, 0, 206)],
       name + ": the head tax day by day (index = tick: one tick a step after the accept)")
    day1 = [d for d in world.deltas if d["cause"]["jobId"] == "sys/day/1"][0]
    eq([(c["key"], c["before"]["qty"], c["after"]["qty"]) for c in day1["changes"]
        if c["table"] == "balance" and c["key"][1] == "coin"],
       [([P, "coin"], "2", "1"), (["n/0/2", "coin"], "4", "3"), (["s/0", "coin"], "200", "202")],
       name + ": day 1's delta: coin moves person -> home org, no ledger change (M4 S5)")
    # n/0/1 (c 8, d 7, t 2; no tool): T=1 H 5, W/2 177: chop:6,2 d1 = 400 + 177 + 70 - 15 = 632;
    # T=3 (wood 2): W/2 167: mine:6,3 d1 = 400 + 167 + 70 - 15 - 80 = 542; T=5: craft:7,2 d2 = 870;
    # T=8 (grain 3, tools 1): F 200, H 13, W/2 157: harvest:7,1 d1 = 200 + 157 + 70 - 15 = 412; but the new
    #   tool opens K (P4 S3: 1 - keep 1 = 0 < s/0's bidDepth tools 4, M = 27 - 6 - 5 = 16, S = 320):
    #   chop:6,2 d1 = 320 + 157 + 70 - 15 = 532 > mine:6,3 d2 = 320 + 157 + 70 - 30 - 80 = 437 > 412.
    eq(thinks_of(log)[:4], [(1, P, "chop:6,2", 632), (3, P, "mine:6,3", 542), (5, P, "craft:7,2", 870),
                            (8, P, "chop:6,2", 532)], name + ": n/0/1's first thinks by hand")
    eq([cand_u(log, 8, P, k) for k in ("mine:6,3", "harvest:7,1")], [437, 412], name + " T=8: S for the mine too")


def check_g2_rumour():
    name = "g2-rumour"
    scn, golden, world, trace, im, log = run_mind(name)
    P = "n/0/1"
    eq(im.centres, [(5, 8), (3, 3), (9, 4)], name + ": s/0 (5,8), s/1 (3,3), s/2 (9,4)")
    eq((im.sites["4,9"]["kind"], sorted(k for k, r in im.sites.items() if r["settlement"] == "s/0" and r["kind"] != "field")),
       ("woodlot", ["4,9"]), name + ": s/0's only non-field site is the woodlot (4,9) (its fields hold fieldCap 0)")
    eq([trait_of(scn["seed"], P, n) for n in ("caution", "diligence", "thrift")], [8, 8, 2],
       name + ": n/0/1's traits (hand-typed draw)")
    # dist(s/0, s/1) = 7 on the map: iv = max(1, 7 div 3) = 2: boards at days 2, 4, 6 (T=8, 16, 24);
    # s/2 cannot be reached from either: no board with s/2 (M4 S7).
    eq(sorted({k for tr in trace for k in tr["boards"]}), [("s/0", "s/1"), ("s/1", "s/0")],
       name + ": the only boards are of the reachable pair")
    eq(sorted({t for tr in trace for (k, (pr, t)) in tr["boards"].items()}), [8, 16, 24],
       name + ": boards are written every 2nd day (7 div 3)")
    # T=1: pA's n/0/0 sells its tool at s/0 (bid 27): s/0's coin 27 -> 0: no sale at home.
    # n/0/1 (c 8, d 8, t 2; tool; keep wood 0; stepCost 5): T=1 (5,8), grain 8: H 18, W = 300 + 80 - 90 = 290
    #   -> 145; only s/0 is believed and bids nothing: no mt, K closed (P4 S3): chop:4,9 d2 = 0 + 145 + 80 - 10 =
    #   215 > rest 100 + 25 x 1 = 125.  T=4 (4,9) wood 3, fatigue 1 (its WORK ran after the day's recovery): rest
    #   125 + 150 = 275 > chop d0 (H 23: 132 + 80 = 212).
    # T=8 (4,9), s/0's centre in the window: board[s/0, s/1] (seenAt 8) teaches s/1 (bidDepth wood
    #   min(27 div 3, 40 - 20) = 9, tools min(27 div 27, 8 - 4) = 1): mt = s/1, 1 - 1 = 0 < 1: K opens, M =
    #   27 - 6 - 5 = 16, but with wood 3, no ore and no coin nothing new applies (no S for chop, no
    #   craftsell, buymat q 0).  chop:4,9 (H 22, W/2 135: 135 + 80 = 215) beats sell:wood:s/1 q 3 (150 + 9
    #   div 2 + 20 - 5 x 7 = 139; (4,9) -> (3,3) is 7 steps).  T=9 wood 6, fatigue 1: rest 275 > that sale (144).
    # T=13 (4,9), wood 6, fatigue 0: sell:wood:s/1 q = min(6, 10, 9) = 6: 150 + 18 div 2 + 20 - 5 x 7 =
    #   144 > rest 125: seven MOVEs (T=14..20) and SELL 6 at T=21 (bid 3: +18 coin).
    # T=21 at s/1: board[s/1, s/0] of T=16 is newer than the belief of s/0 (seenAt 13): learned.
    eq([(T, k, u) for T, a, k, u in thinks_of(log) if T in (1, 4, 8, 9, 13)],
       [(1, "chop:4,9", 215), (4, "rest", 275), (8, "chop:4,9", 215), (9, "rest", 275),
        (13, "sell:wood:s/1", 144)], name + ": by hand")
    eq([u for k, u in cands_at(log, 8) if k == "sell:wood:s/1"], [139], name + " T=8: the far sale of 3, by hand")
    eq([(T, terms_at(log, T, P)["mt"], terms_at(log, T, P)["K"]) for T in (1, 8)], [(1, None, False), (8, "s/1", True)],
       name + ": K opens when the board teaches s/1's tools bid (P4 S3)")
    eq([(T, a, h, u) for T, a, d in log.thinks for h, u in d["board_learned"]],
       [(8, P, "s/0", "s/1"), (21, P, "s/1", "s/0")], name + ": a far market learned from a board")
    bpos = {T: tr["pos"][P] for T, tr in enumerate(trace)}
    check(all(max(abs(bpos[T][0] - 3), abs(bpos[T][1] - 3)) > 1 for T in (1, 4, 8, 9, 13)),
          name + ": s/1's centre was never in the window before T=21: the board is the only source")
    eq([(d["tick"], d["ops"]) for d in world.deltas if any(op["kind"] == "SELL" for op in d["ops"])],
       [("1", [SELL_("tools", 1)]), ("21", [SELL_("wood", 6)])], name + ": the far sale")
    eq(log.noboard[8, P]["beliefs"].get("s/1"), None, name + ": without boards nothing about s/1 is known at T=8")


def check_g2_tax_wealth():
    name = "g2-tax-wealth"
    scn, golden, world, trace, im, log = run_mind(name)
    A, B, C, S = "n/0/0", "n/0/1", "n/0/2", "s/0"
    eq(im.centres, [(7, 2)], name + ": the g2-work map")
    # Tax head 2, wealthPerMille 100 (M5 S3): pay = min(c, 2 + c x 100 div 1000).  T=1: n/0/0 gives
    # its 100 coin and n/0/1 99 to n/0/2: 0, 1, 299.
    # Day 1 (T=4): n/0/0 pays min(0, 2) = 0; n/0/1 owes 2 + 0 = 2, pays the 1 it has; n/0/2 owes
    #   2 + 29 = 31: 268.  s/0 200 -> 232.
    # Day 2: n/0/2 2 + 26 = 28: 240 (s/0 260).  Day 3: 2 + 24 = 26: 214 (286).  Day 4: 2 + 21 = 23: 191 (309).
    eq([tuple(trace[T + 1]["bal"][a]["coin"] for a in (A, B, C, S)) for T in (1, 4, 8, 12, 16)],
       [(0, 1, 299, 200), (0, 0, 268, 232), (0, 0, 240, 260), (0, 0, 214, 286), (0, 0, 191, 309)],
       name + ": head and wealth tax day by day (pays what it can, nothing from nothing)")
    day1 = [d for d in world.deltas if d["cause"]["jobId"] == "sys/day/1"][0]
    eq([(c["key"], c["before"]["qty"], c["after"]["qty"]) for c in day1["changes"]
        if c["table"] == "balance" and c["key"][1] == "coin"],
       [([B, "coin"], "1", "0"), ([C, "coin"], "299", "268"), ([S, "coin"], "200", "232")],
       name + ": day 1's delta: coin moves person -> home org, no ledger change")
    eq(golden["final"]["ledger"]["coin"], {"resource": "coin", "genesis": "500",
                                           "sources": {"craft": "0", "harvest": "0", "transform": "0"},
                                           "sinks": {"build": "0", "craft": "0", "eat": "0", "experiment": "0",
                                                     "transform": "0", "wear": "0"}},
       name + ": the tax is a transfer: the coin ledger never moves")


def check_g2_year_small():
    name = "g2-year-small"
    scn, golden, world, trace, im, log = run_mind(name)
    eq(im.centres, [(4, 7), (7, 7)], name + ": the g2-craft map")
    eq((len(trace), trace[-1]["head"]["tick"]), (96, "96"), name + ": one year of 24 days x 4 ticks")
    eq((len(golden["final"]["mind"]), scn["params"]["principals"]), (6, {}),
       name + ": six internal persons, no principal")
    kinds = {}
    for T, a, d in log.thinks:
        kinds[d["key"].split(":")[0]] = kinds.get(d["key"].split(":")[0], 0) + 1
    trades = [d for d in world.deltas if any(op["kind"] in ("SELL", "BUY") for op in d["ops"])]
    pop = {s_: [trace[T]["population"][s_]["count"] for T in range(23, 96, 24)] for s_ in ("s/0", "s/1")}
    moved = sum(int(r["migratedOut"]) for r in golden["final"]["population"].values())
    known = {}
    for (a, s_), r in world.control.rows("belief"):
        known[a] = known.get(a, 0) + 1
    print("note: %s: %d thinks %s, %d deltas (%d with a trade); population at days 6/12/18/24 %s; "
          "migrants %d; coin of the markets %s; markets known per NPC %s" % (
              name, len(log.thinks), dict(sorted(kinds.items())), len(world.deltas), len(trades), pop, moved,
              {s_: golden["final"]["balances"][s_]["coin"] for s_ in ("s/0", "s/1")}, sorted(known.values())))
    eq(dict(sorted(kinds.items())), {"buygrain": 17, "buytools": 2, "chop": 24, "craft": 8, "harvest": 33, "mine": 8,
                                     "rest": 52, "sell": 21, "trade": 9},
       name + ": the kinds of the 174 thinks (second model, g2 v10 traits and r14 draws; nobody crafts to sell or "
       "buys materials in the year: g2-craftsell and g2-buymat pin those)")
    eq(world.control.t["inbox"], {}, name + ": no input from outside")
    check(all(int(r["births"]) > 0 for r in golden["final"]["population"].values())
          and int(golden["final"]["ledger"]["wood"]["sinks"]["build"]) > 0
          and int(golden["final"]["ledger"]["tools"]["sinks"]["wear"]) > 0,
          name + ": the populations are born (with wood) and wear tools (M5 S4a, S4b)")
    if not QUICK:
        golden2, _ = run_scenario(load_scenario(scenario_path(name)))
        eq([s_["stateRoot"] + s_["controlRoot"] for s_ in golden2["steps"]],
           [s_["stateRoot"] + s_["controlRoot"] for s_ in golden["steps"]], name + ": both roots equal at every tick")


# ===========================================================================
# Phase 2 M1 scenarios (phase2-rules-m1.md S10), by hand
# ===========================================================================

def X(who, seq, tick, level, kind, **fields):
    """One experience item as P2 S4.2 lays it out."""
    return dict(fields, kind=kind, actorId=who, seq=str(seq), tick=str(tick), attention=level)


def born(a, seq, tick, s_, x, y):
    return X(a, seq, tick, "notify", "born", settlementId=s_, x=str(x), y=str(y))


def order_x(a, seq, tick, level, key, status, reason, pc, routine=False, actor=None):
    """An order item (C1b S5.1: with actor, the body the order moved; a by default)."""
    return X(a, seq, tick, level, "order", actor=a if actor is None else actor, orderKey=key, routine=routine,
             status=status, reason=reason, pc=str(pc))


def daily_x(a, seq, tick, level, ate, hunger, fatigue=0, tax=0):
    return X(a, seq, tick, level, "daily", ate=ate, hunger=str(hunger), fatigue=str(fatigue), taxPaid=str(tax))


def heard_x(a, seq, tick, level, speaker, x, y, text):
    return X(a, seq, tick, level, "heard", speaker=speaker, x=str(x), y=str(y), textB64=text)


def stopped_x(a, seq, tick, level, reason, runs):
    return X(a, seq, tick, level, "routineStopped", reason=reason, runs=str(runs))


def muse_row(a, owner, exp_seq, attention=None, routine=None):
    return {"actorId": a, "owner": owner, "expSeq": str(exp_seq), "routine": routine,
            "attention": dict(attention or ATT_DEFAULT)}


def p2_world_facts(name, im):
    """The P2_SEED map of the Phase 2 scenarios (independent derivation)."""
    eq(im.centres, [(8, 5), (2, 5)], name + ": s/0 (8,5), s/1 (2,5)")
    eq({k: im.sites[k]["kind"] for k in ("7,4", "8,4", "7,5", "7,6", "8,6", "9,6", "1,4", "2,4", "3,4", "1,5", "3,5",
                                         "1,6", "2,6", "3,6")},
       {"7,4": "woodlot", "8,4": "field", "7,5": "field", "7,6": "field", "8,6": "field", "9,6": "field",
        "1,4": "woodlot", "2,4": "mine", "3,4": "mine", "1,5": "woodlot", "3,5": "mine", "1,6": "woodlot",
        "2,6": "field", "3,6": "field"}, name + ": the sites next to the centres (s/1's ring is new in g2 v10)")
    eq([im.letter[c] for c in ((9, 4), (9, 5), (8, 3), (8, 7))], list("wwpp"),
       name + ": water east of s/0; (8,3) and (8,7) are plains")
    eq(sorted(k for k in im.sites), ["1,4", "1,5", "1,6", "2,4", "2,6", "3,4", "3,5", "3,6", "7,4", "7,5", "7,6", "8,4",
                                     "8,6", "9,6"], name + ": no other site")


def check_g2_incarnate():
    name = "g2-incarnate"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    AL = "ALREADY_INCARNATE"
    NP = "NO_POPULATION"
    eq([s_["code"] for s_ in golden["steps"]],
       [INCARNATED, AL, NP, NA, INV, INV, AL, INCARNATED, ACC, NA, ACC, TICKED, TICKED, TICKED, TICKED, NP],
       name + ": incarnations, the four refusals in their order of checks, commands, ticks")
    eq([tr.get("executed") for tr in trace if tr["kind"] == "tick"],
       [[("j/1/0", "ok", None, "3"), ("j/2/0", "failed", "INSUFFICIENT", None)], [("j/1/1", "ok", None, "4")], [],
        [("sys/day/1", "ok", None, "5")]],
       name + ": executed lists (incarnations made deltas 1 and 2; x1 walks at T=1 and works at T=2, P3)")
    fin = golden["final"]
    # m/1 (pX): born at (8,5), x1 harvests 4 at (8,4) (no tool), eats on day 1; m/2 (pY): nothing to sell
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 2, "notify", "x1", "completed", None, 2),
                daily_x("m/1", 3, 4, "low", True, 0)],
        "m/2": [born("m/2", 1, 0, "s/1", 2, 5), order_x("m/2", 2, 1, "wake", "y2", "failed", "INSUFFICIENT", 0),
                daily_x("m/2", 3, 4, "low", False, 1)],
        "n/0/0": [daily_x("n/0/0", 1, 4, "low", True, 0)], "n/1/0": [daily_x("n/1/0", 1, 4, "low", True, 0)]},
       name + ": every experience item (born notify, completed notify, failed wake, daily low)")
    eq(fin["muses"], {"m/1": muse_row("m/1", "pX", 3), "m/2": muse_row("m/2", "pY", 3),
                      "n/0/0": muse_row("n/0/0", "pA", 1), "n/1/0": muse_row("n/1/0", "pB", 1)},
       name + ": the muse rows (genesis owners pA, pB)")
    zero_pop = {"hungerDays": "0", "birthAcc": "0", "toolAcc": "0", "births": "0", "deaths": "0",
                "migratedIn": "0", "migratedOut": "0"}
    eq(fin["population"], {s_: dict(zero_pop, settlementId=s_, count="0", incarnated="1") for s_ in ("s/0", "s/1")},
       name + ": each settlement gave its one person (1 = 1 + 0 - 0 + ... - 1 incarnated: count 0)")
    eq((fin["balances"]["m/1"], fin["balances"]["m/2"]),
       ({"coin": "0", "grain": "3", "ore": "0", "tools": "0", "wood": "0"}, dict.fromkeys(RES5, "0")),
       name + ": a body starts with nothing (P2 S5); m/1 harvested 4 and ate 1")
    eq((fin["bodies"]["m/1"], fin["bodies"]["m/2"], fin["vital"]["m/1"], fin["vital"]["m/2"]),
       (["8", "4"], ["2", "5"], {"fatigue": "0", "hunger": "0", "toolWear": "0"},
        {"fatigue": "0", "hunger": "1", "toolWear": "0"}), name + ": bodies and vitals")
    eq((fin["npc"]["m/1"]["home"], fin["npc"]["m/1"]["controller"], fin["npc"]["m/2"]["home"]),
       ("s/0", "external", "s/1"), name + ": npc rows of the new bodies")
    eq({r: (int(x["genesis"]), int(x["sources"]["harvest"]), int(x["sinks"]["eat"])) for r, x in fin["ledger"].items()},
       {"coin": (420, 0, 0), "grain": (90, 4, 3), "ore": (20, 0, 0), "tools": (10, 0, 0), "wood": (40, 0, 0)},
       name + ": incarnation moves no resource: the ledger is genesis + 4 harvested - 3 eaten")
    eq(world.control.get("counters", "counters")["incarnations"], "2", name + ": two incarnations")
    eq({tuple(k): (r["fromTick"], r["ops"]) for k, r in world.control.rows("authority") if k[1].startswith("m/")},
       {("pX", "m/1"): ("1", ["cancel", "command"]), ("pY", "m/2"): ("1", ["cancel", "command"])},
       name + ": authority over the new bodies from t + 1")
    eq({k: r["seq"] for k, r in world.control.rows("principal")}, {"pA": "0", "pB": "0", "pX": "1", "pY": "1"},
       name + ": pX and pY got principal rows (seq 0, then 1 by their accepted command)")
    eq((fin["receipts"]["pX"]["x1"]["status"], fin["receipts"]["pY"]["y2"]["status"], sorted(fin["receipts"]["pY"])),
       ("completed", "failed", ["y2"]), name + ": receipts (y1 was refused)")
    eq(fin["sites"], {"8,4": {"stock": "16", "asOfDay": "0"}}, name + ": the field 8,4 gave 4")


SAY_X = ("aGk=", "eW8=", "bm8=", "bGF0ZXI=", "cGluZw==", "MTIzNDU2Nzg=", "8J+YgA==", "ZcyB")


def check_g2_say():
    name = "g2-say"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([b64_indep(t) for t in (b"hi", b"yo", b"no", b"later", b"ping", b"12345678", bytes([0xF0, 0x9F, 0x98, 0x80]),
                               b"e\xcc\x81")], list(SAY_X), name + ": the eight texts encode by hand")
    HI_, YO_, NO_, LATER_, PING_, EIGHT_, SMILE_, NFC_ = SAY_X
    eq([s_["code"] for s_ in golden["steps"]],
       [INCARNATED] * 3 + [ACC] + [INV] * 13 + [TICKED] + [ACC] * 3 + [TICKED] + [ACC] * 4 + [TICKED] * 3,
       name + ": every malformed text is INVALID_DECLARATION, by accept and by acceptRaw")
    T1, T2 = [tr["executed"] for tr in trace if tr["kind"] == "tick"][:2]
    eq(T1, [("j/1/0", "ok", None, "4")], name + " T=1: m/2's first step")
    eq(T2, [("j/1/1", "ok", None, "5"), ("m/1/n/0/1/0", "ok", None, "6"), ("j/2/0", "ok", None, "7"),
            ("j/3/0", "ok", None, "8"), ("j/4/0", "failed", "INSUFFICIENT", None)],
       name + " T=2: m/2's second step and the NPC's first mind stage first (both enqueued at T=1); the dry run "
       "of a1 fails at BUY tools")
    eq([d["changes"] for d in world.deltas if d["cause"]["jobId"] == "j/2/0"], [[]],
       name + ": SAY changes no state: its delta lists no change (P2 S6)")
    fin = golden["final"]
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 2, "notify", "x1", "completed", None, 1),
                heard_x("m/1", 3, 2, "notify", "m/3", 8, 6, YO_),
                order_x("m/1", 4, 3, "notify", "x2", "completed", None, 1),
                heard_x("m/1", 5, 3, "notify", "m/3", 8, 6, SMILE_), heard_x("m/1", 6, 5, "notify", "n/0/0", 7, 5, LATER_)],
        "m/2": [born("m/2", 1, 0, "s/0", 8, 5), order_x("m/2", 2, 2, "notify", "y1", "completed", None, 2),
                heard_x("m/2", 3, 2, "notify", "m/3", 8, 6, YO_), heard_x("m/2", 4, 3, "notify", "m/3", 8, 6, SMILE_),
                order_x("m/2", 5, 3, "notify", "y2", "completed", None, 1)],
        "m/3": [born("m/3", 1, 0, "s/0", 8, 5), heard_x("m/3", 2, 2, "notify", "m/1", 8, 5, HI_),
                order_x("m/3", 3, 2, "notify", "z1", "completed", None, 1),
                heard_x("m/3", 4, 3, "notify", "m/1", 8, 5, EIGHT_),
                order_x("m/3", 5, 3, "notify", "z2", "completed", None, 1),
                heard_x("m/3", 6, 3, "notify", "m/2", 8, 7, NFC_), heard_x("m/3", 7, 5, "notify", "n/0/0", 7, 5, LATER_)],
        "n/0/0": [heard_x("n/0/0", 1, 2, "notify", "m/1", 8, 5, HI_), heard_x("n/0/0", 2, 2, "notify", "m/3", 8, 6, YO_),
                  order_x("n/0/0", 3, 2, "wake", "a1", "failed", "INSUFFICIENT", 0),
                  heard_x("n/0/0", 4, 3, "notify", "m/1", 8, 5, EIGHT_),
                  heard_x("n/0/0", 5, 3, "notify", "m/3", 8, 6, SMILE_),
                  order_x("n/0/0", 6, 5, "notify", "a2", "completed", None, 2)]},
       name + ": who heard what, in actorId order, from where (P2 S6)")
    every = [it for its in fin["exp"].values() for it in its]
    eq([it for it in every if it.get("textB64") == NO_], [], name + ": the SAY of a failed dry run reached nobody")
    check(not any(it["kind"] == "heard" and it["speaker"] == it["actorId"] for it in every),
          name + ": the speaker never hears itself")
    eq(sorted(fin["exp"]), ["m/1", "m/2", "m/3", "n/0/0"], name + ": the NPC n/0/1 (no muse row) hears nothing; "
       "n/1/0 and n/1/1 are 6 cells away")
    npc = trace[[i for i, tr in enumerate(trace) if tr["kind"] == "tick"][1]]["pos"]["n/0/1"]
    check(max(abs(npc[0] - 8), abs(npc[1] - 5)) <= 1,
          name + " T=2: the NPC (one step from the centre after its mind stage) stood within hearRadius 1 of m/1's "
          "\"hi\" at (8,5) and heard nothing: %r" % (npc,))
    eq((fin["bodies"]["m/2"], fin["bodies"]["m/3"], fin["bodies"]["n/0/0"]), (["8", "7"], ["8", "6"], ["7", "5"]),
       name + ": final positions")


ROUTINE_W84 = [{"after": "0", "ops": [{"kind": "WORK", "site": "8,4"}]}]
ROUTINE_PING = [{"after": "0", "ops": [{"kind": "SAY", "textB64": "cGluZw=="}]}]


def check_g2_routine():
    name = "g2-routine"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]],
       [INCARNATED, INCARNATED, ACC, ACC, ACC, NA, NA, INV, INV, INV, NA, TICKED, ACC, BUSY, TICKED, TICKED,
        ACC] + [TICKED] * 5 + [ACC, ACC, TICKED, "RULES_SWITCHED", TICKED, TICKED],
       name + ": configs applied; not the owner, no authority, maxRuns > 5, untilTick = E, no field, "
       "a cancel of a config; o/4 admitted beside a live routine order, x3 BUSY")
    ex = [tr["executed"] for tr in trace if tr["kind"] == "tick"]
    eq(ex, [[("j/1/0", "ok", None, "3")],
            [("r/1/m/1/0", "ok", None, "4"), ("r/1/m/2/0", "ok", None, "5"), ("j/4/0", "ok", None, "6")],
            [("r/2/m/2/0", "ok", None, "7")], [("sys/day/1", "ok", None, "8")], [("j/4/1", "ok", None, "9")],
            [("r/5/m/1/0", "ok", None, "10")], [("r/6/m/1/0", "ok", None, "11")], [("sys/day/2", "ok", None, "12")],
            [("j/6/0", "ok", None, "13")], [], [("r/10/m/1/0", "ok", None, "14")]],
       name + ": T=1..8: m/1 waits for o/4 at T=3 and T=4, works at T=2, 6, 7; T=9 pB's b1; r/9/m/1 is cancelled "
       "by the switch before it runs; T=11 r/10/m/1")
    jobs = {k: (r["enqueueSeq"], r["dueTick"]) for k, r in world.control.rows("job")}
    eq([jobs[k] for k in ("j/1/0", "r/1/m/1/0", "r/1/m/2/0", "j/4/0", "j/4/1", "r/2/m/2/0", "r/5/m/1/0", "r/6/m/1/0",
                          "j/6/0", "r/9/m/1/0", "r/10/m/1/0", "r/11/m/1/0")],
       [("1", "1"), ("4", "2"), ("5", "2"), ("6", "2"), ("7", "5"), ("8", "3"), ("10", "6"), ("11", "7"),
        ("12", "9"), ("14", "10"), ("15", "11"), ("16", "12")],
       name + ": enqueueSeq: x1 1, c1 2, c2 3 (a config draws one, S6.4 step 6), the routine phase in "
       "actorId order, then x2; c8 took 9")
    fin = golden["final"]
    R = True
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 1, "notify", "x1", "completed", None, 1),
                order_x("m/1", 3, 2, "notify", None, "completed", None, 1, R), daily_x("m/1", 4, 4, "low", True, 0),
                order_x("m/1", 5, 5, "notify", "x2", "completed", None, 2),
                order_x("m/1", 6, 6, "notify", None, "completed", None, 1, R),
                order_x("m/1", 7, 7, "notify", None, "completed", None, 1, R),
                stopped_x("m/1", 8, 7, "wake", "MAX_RUNS", 3), daily_x("m/1", 9, 8, "low", True, 0),
                order_x("m/1", 10, 9, "notify", None, "cancelled", "RULES_SWITCHED", 0, R),
                order_x("m/1", 11, 11, "notify", None, "completed", None, 1, R)],
        "m/2": [born("m/2", 1, 0, "s/1", 2, 5), order_x("m/2", 2, 2, "notify", None, "completed", None, 1, R),
                order_x("m/2", 3, 3, "notify", None, "completed", None, 1, R), stopped_x("m/2", 4, 3, "wake", "EXPIRED", 2),
                daily_x("m/2", 5, 4, "low", False, 1), stopped_x("m/2", 6, 4, "wake", "HUNGRY", 0),
                daily_x("m/2", 7, 8, "low", False, 2)],
        "n/0/0": [heard_x("n/0/0", 1, 2, "notify", "m/1", 8, 4, "aGk="), daily_x("n/0/0", 2, 4, "low", True, 0),
                  heard_x("n/0/0", 3, 5, "notify", "m/1", 8, 4, "aGk="), daily_x("n/0/0", 4, 8, "low", True, 0),
                  order_x("n/0/0", 5, 9, "notify", None, "completed", None, 1),
                  heard_x("n/0/0", 6, 11, "notify", "m/1", 8, 4, "cGluZw==")],
        "n/1/0": [heard_x("n/1/0", 1, 2, "notify", "m/2", 2, 5, "cGluZw=="),
                  heard_x("n/1/0", 2, 3, "notify", "m/2", 2, 5, "cGluZw=="),
                  daily_x("n/1/0", 3, 4, "low", True, 0), daily_x("n/1/0", 4, 8, "low", True, 0)]},
       name + ": runs, waiting, MAX_RUNS, EXPIRED and HUNGRY; pB's b1 in n/0/0's log with orderKey null (pA owns "
       "n/0/0, P2 S12); the switch's cancellation item and the routine's next order, by hand")
    eq(fin["muses"], {"m/1": muse_row("m/1", "pX", 11, routine=routine_row(ROUTINE_PING, 5, 100, 9, 1, 5, 3, 0, 11,
                                                                           "r/11/m/1")),
                      "m/2": muse_row("m/2", "pY", 7),
                      "n/0/0": muse_row("n/0/0", "pA", 6), "n/1/0": muse_row("n/1/0", "pC", 4)},
       name + ": the first routines have stopped; m/1's second routine survives the switch (runs 3: r/9 cancelled "
       "(failures 1 at T=10), r/10 done (failures 0), r/11 made); n/0/0 is pA's (first key), not pB's")
    r9 = world.control.get("order", "r/9/m/1")
    eq((r9["status"], r9["reason"], r9["resultTick"], r9["pc"], world.control.get("job", "r/9/m/1/0")["status"]),
       ("cancelled", "RULES_SWITCHED", "9", "0", "cancelled"),
       name + ": the switch at t=9 cancels the live routine order and its pending job (P2 S12)")
    eq(world.control.get("rules", "rules")["rules"], ALIAS14, name + ": the alias is in effect from t=9")
    eq({k: (r["status"], r["pc"]) for k, r in fin["orders"].items()},
       {"o/1": ("completed", "1"), "o/4": ("completed", "2"), "o/6": ("completed", "1"), "r/1/m/1": ("completed", "1"),
        "r/1/m/2": ("completed", "1"), "r/2/m/2": ("completed", "1"), "r/5/m/1": ("completed", "1"),
        "r/6/m/1": ("completed", "1"), "r/9/m/1": ("cancelled", "0"), "r/10/m/1": ("completed", "1"),
        "r/11/m/1": ("pending", "0")}, name + ": the orders")
    r1 = world.control.get("order", "r/1/m/1")
    eq((r1["issuer"], r1["plan"], r1["expiresTick"]), (["sys/routine", "m/1"], ROUTINE_W84, "6"),
       name + ": a routine order: issuer [sys/routine, actor], the routine's plan, expiresTick 1 + 1 + 0 + 4")
    eq({k: {f: r[f] for f in ("kind", "status", "pc", "targetKey")} for k, r in fin["receipts"]["pX"].items()},
       {"x1": {"kind": "command", "status": "completed", "pc": "1", "targetKey": None},
        "c1": {"kind": "config", "status": "applied", "pc": None, "targetKey": None},
        "x2": {"kind": "command", "status": "completed", "pc": "2", "targetKey": None},
        "c9": {"kind": "config", "status": "applied", "pc": None, "targetKey": None}},
       name + ": pX's receipts (P2 S7: a config is applied)")
    eq(sorted(fin["receipts"]["pY"]), ["c2", "c8"], name + ": pY's two configs")
    eq((fin["balances"]["m/1"]["grain"], fin["sites"]["8,4"], fin["balances"]["n/0/0"]["grain"]),
       ("10", {"stock": "8", "asOfDay": "1"}, "2"),
       name + ": m/1 worked 8,4 three times (12) and ate twice; the field 20 - 12; n/0/0 5 - 2 meals - 1 given")
    eq(fin["receipts"]["pB"]["b1"]["status"], "completed", name + ": pB's command to the shared body ran")
    w = m.World(scn["seed"], scn["params"])
    w.incarnate("pX", "s/0")
    eq(w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "routine": {
        "plan": ROUTINE_PING, "maxRuns": "1", "untilTick": "9", "stopIfHungerAtLeast": "1", "everyTicks": "1",
        "stopAfterFailures": "1"}})["code"], ACC,
       name + ": (aside) a config in the incarnation's own tick")
    w.tick()
    eq(sorted(k for k, _ in w.control.rows("order")), ["r/1/m/1"], name + ": (aside) the routine starts at T=1")


ATT_NEW_ = {"contract": "low", "daily": "notify", "heard": "wake", "hungerWake": "2", "orderDone": "low",
            "orderFailed": "notify", "org": "low", "research": "low", "routineStopped": "low"}


def check_g2_attention():
    name = "g2-attention"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]], [INCARNATED, ACC, ACC, ACC, ACC, TICKED, ACC, TICKED, ACC, ACC, ACC]
       + [TICKED] * 4, name + ": codes")
    ex = [tr["executed"] for tr in trace if tr["kind"] == "tick"]
    eq(ex, [[("j/1/0", "ok", None, "2"), ("j/2/0", "failed", NA, None), ("j/3/0", "ok", None, "3"),
             ("j/4/0", "ok", None, "4")], [("sys/day/1", "ok", None, "5"), ("c/5", "cancelled", None, None)],
            [("j/8/0", "ok", None, "6")], [("sys/day/2", "ok", None, "7"), ("r/3/m/1/0", "ok", None, "8")], [],
            [("sys/day/3", "ok", None, "9")]], name + ": executed lists")
    fin = golden["final"]
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 1, "notify", "x1", "completed", None, 1),
                order_x("m/1", 3, 1, "wake", "x2", "failed", NA, 0), heard_x("m/1", 4, 1, "notify", "n/0/0", 8, 5, "eW8="),
                daily_x("m/1", 5, 2, "low", False, 1), order_x("m/1", 6, 2, "wake", "x3", "cancelled", "CANCELLED", 1),
                heard_x("m/1", 7, 3, "wake", "n/0/0", 8, 5, "eW8="), daily_x("m/1", 8, 4, "wake", False, 2),
                order_x("m/1", 9, 4, "low", None, "completed", None, 1, True),
                stopped_x("m/1", 10, 4, "low", "MAX_RUNS", 1), daily_x("m/1", 11, 6, "wake", False, 3)],
        "n/0/0": [heard_x("n/0/0", 1, 1, "notify", "m/1", 8, 4, "aGk="),
                  order_x("n/0/0", 2, 1, "notify", "a1", "completed", None, 1), daily_x("n/0/0", 3, 2, "low", True, 0),
                  order_x("n/0/0", 4, 3, "notify", "a2", "completed", None, 1), daily_x("n/0/0", 5, 4, "wake", True, 0),
                  heard_x("n/0/0", 6, 4, "notify", "m/1", 8, 4, "cGluZw=="), daily_x("n/0/0", 7, 6, "wake", True, 0)],
        "n/1/0": [daily_x("n/1/0", 1, 2, "low", True, 0), daily_x("n/1/0", 2, 4, "low", True, 0),
                  daily_x("n/1/0", 3, 6, "low", True, 0)]},
       name + ": the levels: defaults until t=2, then m/1's new attention (wake at hunger 2) and n/0/0's daily wake")
    eq(fin["muses"], {"m/1": muse_row("m/1", "pX", 11, ATT_NEW_), "n/0/0": muse_row("n/0/0", "pA", 7,
                                                                                  dict(ATT_DEFAULT, daily="wake")),
                      "n/1/0": muse_row("n/1/0", "pB", 3)}, name + ": the attention is replaced whole by a config")


def pools_run(jobs, budgets):
    """P2 S3 (or, with one pool for everything, the r7 rule) by hand: jobs [(id, pool, cost)] in
    (dueTick, enqueueSeq) order; returns the ids that run."""
    room, cut, ran = dict(budgets), set(), []
    for jid, pool, c in jobs:
        if pool in cut:
            continue
        if room[pool] < c:
            cut.add(pool)
            continue
        room[pool] -= c
        ran.append(jid)
    return ran


def check_g2_budget_pools():
    name = "g2-budget-pools"
    scn, golden, world, trace, im, log = run_mind(name)
    p2_world_facts(name, im)
    two = mind_plan(MV_(8, 4), WK_(8, 4))
    eq((m.stage_cost(two, 0), m.stage_cost(two, 1), m.stage_cost([{"after": "0", "ops": [SAY_("aGk=")]}], 0),
        m.stage_cost([{"after": "0", "ops": [SAY_("aGk=")] * 3}], 0)), (7, 2, 4, 8),
       name + ": costs: 1+1+1+(2+2) = 7 and 1+1 = 2 for [MOVE, WORK]; 2n + 2 for one stage of n SAYs")
    orders = {k: r for k, r in world.control.rows("order")}
    eq([(k, [st_["ops"][0]["kind"] for st_ in orders[k]["plan"]]) for k in ("m/1/n/0/1", "m/1/n/0/2", "m/1/n/0/3")],
       [(k, ["MOVE", "WORK"]) for k in ("m/1/n/0/1", "m/1/n/0/2", "m/1/n/0/3")],
       name + ": T=1: each NPC (no grain, F = 500) chooses a field one step away")
    ex = [tr["executed"] for tr in trace if tr["kind"] == "tick"]
    jobs = lambda xs: [j for j, o, r, d in xs]          # noqa: E731
    P8, M11 = {"principal": 8, "mind": 11}, {"all": 8}
    t2 = [("m/1/n/0/1/0", "mind", 7), ("m/1/n/0/2/0", "mind", 7), ("m/1/n/0/3/0", "mind", 7), ("j/1/0", "principal", 4)]
    t3 = [("m/1/n/0/2/0", "mind", 7), ("m/1/n/0/3/0", "mind", 7), ("m/1/n/0/1/1", "mind", 2),
          ("j/2/0", "principal", 4), ("j/3/0", "principal", 8), ("j/4/0", "principal", 4)]
    t4 = [("m/1/n/0/3/0", "mind", 7), ("m/1/n/0/1/1", "mind", 2), ("j/3/0", "principal", 8),
          ("j/4/0", "principal", 4), ("m/1/n/0/2/1", "mind", 2)]
    pools = {"principal": 8, "mind": 11}
    eq((pools_run(t2, pools), pools_run(t3, pools), pools_run(t4, pools)),
       (["m/1/n/0/1/0", "j/1/0"], ["m/1/n/0/2/0", "j/2/0"],
        ["m/1/n/0/3/0", "m/1/n/0/1/1", "j/3/0", "m/1/n/0/2/1"]), name + ": the two pools by hand")
    eq((jobs(ex[1]), jobs(ex[2]), jobs(ex[3])), (pools_run(t2, pools), pools_run(t3, pools), pools_run(t4, pools)),
       name + ": T=2..4: mind exhaustion does not defer the principal's job and the reverse; each pool is cut "
       "at its own head (m/1/n/0/1/1 and j/4/0 fit but wait at T=3)")
    eq(pools_run([(j, "all", c) for j, pl, c in t2], {"all": 8}), ["m/1/n/0/1/0"],
       name + ": under r7 (one budget of 8 for all) the second mind job would stop T=2 and defer j/1/0")
    eq([o for j, o, r, d in ex[1] + ex[2] + ex[3]], ["ok"] * 8, name + ": every job that ran succeeded")
    eq(ex[0], [], name + " T=1: nothing due")
    del P8, M11


# ==========================================================================================
# Phase 2 M3b (phase2-rules-m3.md): the five scenarios of P3 S8, every number typed out by hand
# ==========================================================================================
PACE, EXH, MAXR, FAILING = "PACE", "EXHAUSTED", "MAX_RUNS", "FAILING"
HI_B, YO_B, NO_B, PING_B = "aGk=", "eW8=", "bm8=", "cGluZw=="


def p3_exec(trace):
    return [tr["executed"] for tr in trace if tr["kind"] == "tick"]


def p3_receipts(fin, principal, fields=("status", "reason", "pc", "eligibleTick")):
    return {k: tuple(r[f] for f in fields) for k, r in fin["receipts"].get(principal, {}).items()}


def routine_row(plan, max_runs, until, hunger, every, stop, runs, failures, last_run, last_order):
    return {"plan": plan, "maxRuns": str(max_runs), "untilTick": str(until), "stopIfHungerAtLeast": str(hunger),
            "everyTicks": str(every), "stopAfterFailures": str(stop), "runs": str(runs), "failures": str(failures),
            "lastRunTick": None if last_run is None else str(last_run), "lastOrder": last_order}


def check_g2_pace_structure():
    name = "g2-pace-structure"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]], [INV] * 5 + [ACC, ACC] + [INV] * 8 + [ACC] + [TICKED] * 5,
       name + ": two MOVEs, WORK + CRAFT, MOVE + CRAFT, after 1 behind a MOVE (twice) are refused in a command; "
       "one body op beside TRANSFER and SAY, after == ticksPerStep, and a stage of non-body ops are accepted; the "
       "same three plans and the five bad routine fields are refused in a routine; a good routine is applied")
    eq(p3_exec(trace), [[("j/1/0", "ok", None, "1"), ("j/2/0", "ok", None, "2")],
                        [("r/1/n/1/0/0", "ok", None, "3")], [("j/1/1", "ok", None, "4")],
                        [("r/1/n/1/0/1", "ok", None, "5"), ("j/1/2", "ok", None, "6")], []],
       name + ": T=1 stage 0 of ok1 (walks: readyTick 3) and ok2; T=2 the routine's MOVE; T=3 ok1's WORK at readyTick "
       "3; T=4 the routine's MOVE back (2 + 2) and ok1's last WORK (one tick after a WORK)")
    eq([tr["ready"] for tr in trace if tr["kind"] == "tick"][:4],
       [{"n/0/0": 3, "n/1/0": 0}, {"n/0/0": 3, "n/1/0": 4}, {"n/0/0": 4, "n/1/0": 4}, {"n/0/0": 5, "n/1/0": 6}],
       name + ": readyTick: T + ticksPerStep (2) after a MOVE, T + 1 after a WORK; nothing for TRANSFER, SAY, SELL, BUY")
    fin = golden["final"]
    eq(fin["exp"], {
        "n/0/0": [order_x("n/0/0", 1, 4, "notify", "ok1", "completed", None, 3)],
        "n/1/0": [order_x("n/1/0", 1, 1, "notify", "ok2", "completed", None, 1),
                  order_x("n/1/0", 2, 4, "notify", None, "completed", None, 2, True),
                  stopped_x("n/1/0", 3, 4, "wake", "MAX_RUNS", 1)]},
       name + ": the refused inputs leave no trace; ok1, ok2, the routine's one run and its stop")
    eq(fin["muses"]["n/1/0"]["routine"], None, name + ": the good routine ran once and stopped")
    eq((fin["bodies"]["n/0/0"], fin["bodies"]["n/1/0"]), (["8", "4"], ["2", "5"]), name + ": final positions")
    eq((world.state.get("body", "n/0/0")["readyTick"], world.state.get("body", "n/1/0")["readyTick"]), ("5", "6"),
       name + ": final readyTick")
    eq((fin["balances"]["n/0/0"], fin["balances"]["n/1/0"], fin["balances"]["s/1"]["coin"], fin["balances"]["s/1"]["grain"]),
       ({"coin": "10", "grain": "17", "ore": "0", "tools": "1", "wood": "0"},
        {"coin": "9", "grain": "5", "ore": "0", "tools": "1", "wood": "0"}, "201", "40"),
       name + ": n/0/0 gave 1 coin, got 1 back and harvested 6 + 6; n/1/0 sold 1 grain for 1, bought 1 for 2")
    eq(fin["sites"], {"8,4": {"stock": "8", "asOfDay": "0"}}, name + ": the field 8,4: 20 - 6 - 6")
    eq(p3_receipts(fin, "pA"), {"ok1": ("completed", None, "3", "1")}, name + ": pA's receipts (refusals have none)")
    eq(p3_receipts(fin, "pB", ("kind", "status")), {"ok2": ("command", "completed"), "r9": ("config", "applied")},
       name + ": pB's receipts")
    # the details name the stage (P3 S3.4)
    lim, step = scn["params"]["limits"], 2
    for plan, n_ in (([{"after": "0", "ops": [{"kind": "MOVE", "toX": "8", "toY": "4"}, {"kind": "CRAFT", "recipe": "tools"}]}], 0),
                     ([{"after": "0", "ops": [{"kind": "SAY", "textB64": HI_B}]},
                       {"after": "2", "ops": [{"kind": "MOVE", "toX": "8", "toY": "4"}]},
                       {"after": "1", "ops": [{"kind": "WORK", "site": "8,4"}]}], 2)):
        try:
            m.check_plan(plan, lim, "r14", 10, 280, "command-v1", step)
            check(False, name + ": the plan must be refused")
        except m.DeclError as e:
            check("stage %d" % n_ in str(e), name + ": the detail names stage %d (P3 S3.4): %s" % (n_, e))


def check_g2_pace_parallel():
    name = "g2-pace-parallel"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]],
       [INCARNATED, INCARNATED] + [ACC] * 5 + [TICKED] + [ACC, ACC, INV, ACC, ACC] + [TICKED] * 3 + [ACC] * 3
       + [TICKED] + [ACC] + [TICKED] * 3,
       name + ": q4 is refused: due max(2, readyTick 3) + 0 is not < expiresTick 3 (P3 S10); q4b (4) is accepted")
    eq(p3_exec(trace), [
        [("j/1/0", "ok", None, "3"), ("j/2/0", "ok", None, "4"), ("j/3/0", "ok", None, "5"),
         ("j/4/0", "ok", None, "6"), ("j/5/0", "failed", PACE, None)],
        [("j/1/1", "failed", NA, None), ("j/3/1", "failed", PACE, None), ("j/9/0", "ok", None, "7")],
        [("j/6/0", "ok", None, "8"), ("j/7/0", "ok", None, "9"), ("j/8/0", "ok", None, "10")],
        [], [("j/10/0", "ok", None, "11")],
        [("r/5/m/2/0", "ok", None, "12"), ("j/13/0", "failed", PACE, None)],
        [("r/5/m/1/0", "ok", None, "13")], []],
       name + ": T=1 o/5's MOVE right after o/4's fails PACE (its dry run passed); T=2 o/1's MOVE is NOT_AVAILABLE "
       "(location before pace), o/3's MOVE is PACE; o/6, o/7, o/8 waited for readyTick 3; T=6 the routine order "
       "runs before o/11, which fails PACE; T=7 m/1's routine order, due max(6, 7)")
    jobs = {k: (r["dueTick"], r["enqueueSeq"]) for k, r in world.control.rows("job")}
    eq([jobs[k] for k in ("j/6/0", "j/7/0", "j/8/0", "j/9/0", "j/10/0", "r/5/m/1/0", "r/5/m/2/0", "j/13/0")],
       [("3", "8"), ("3", "9"), ("3", "10"), ("2", "11"), ("5", "12"), ("7", "15"), ("6", "16"), ("6", "17")],
       name + ": first-job due ticks max(E or T + 1, readyTick) (P3 S3.3) and enqueueSeq (c1 13, c2 14)")
    fin = golden["final"]
    eq(p3_receipts(fin, "pX"), {"p1": ("failed", NA, "1", "1"), "p2": ("completed", None, "1", "1"),
                               "p3": ("failed", PACE, "1", "1"), "p4": ("completed", None, "1", "3"),
                               "p5": ("completed", None, "1", "5"), "c1": ("applied", None, None, "5")},
       name + ": pX's receipts: p4 eligible at 3 (readyTick), not 2")
    eq(p3_receipts(fin, "pY"), {"q1": ("completed", None, "1", "1"), "q2": ("failed", PACE, "0", "1"),
                               "q3": ("completed", None, "1", "3"), "q4b": ("completed", None, "1", "3"),
                               "c2": ("applied", None, None, "5"), "q5": ("failed", PACE, "0", "6")},
       name + ": pY's receipts: a SAY waits for readyTick too; q4 was refused and has none")
    eq(p3_receipts(fin, "pA"), {"a1": ("completed", None, "1", "2")}, name + ": n/0/0 never walked: eligibleTick E")
    eq((world.control.get("order", "o/8")["expiresTick"], world.control.get("job", "j/8/0")["dueTick"]), ("4", "3"),
       name + ": expiresTick is not moved (P3 S3.3); the first job is due at readyTick 3")
    eq([world.control.get("inbox", [p_, k_])["eligibleTick"] for p_, k_ in (("pX", "p4"), ("pY", "q3"), ("pY", "q4b"))],
       ["2", "2", "2"], name + ": the inbox rows keep eligibleTick E (P3 S10: the admission count is unchanged)")
    R = True
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 1, "notify", "p2", "completed", None, 1),
                order_x("m/1", 3, 2, "wake", "p1", "failed", NA, 1), order_x("m/1", 4, 2, "wake", "p3", "failed", PACE, 1),
                heard_x("m/1", 5, 2, "notify", "n/0/0", 8, 5, NO_B),
                order_x("m/1", 6, 3, "notify", "p4", "completed", None, 1),
                heard_x("m/1", 7, 3, "notify", "m/2", 7, 5, PING_B),
                order_x("m/1", 8, 5, "notify", "p5", "completed", None, 1),
                order_x("m/1", 9, 7, "notify", None, "completed", None, 1, R),
                stopped_x("m/1", 10, 7, "wake", MAXR, 1)],
        "m/2": [born("m/2", 1, 0, "s/0", 8, 5), heard_x("m/2", 2, 1, "notify", "m/1", 8, 5, HI_B),
                heard_x("m/2", 3, 1, "notify", "m/1", 8, 4, YO_B),
                order_x("m/2", 4, 1, "notify", "q1", "completed", None, 1),
                order_x("m/2", 5, 1, "wake", "q2", "failed", PACE, 0),
                heard_x("m/2", 6, 2, "notify", "n/0/0", 8, 5, NO_B),
                order_x("m/2", 7, 3, "notify", "q3", "completed", None, 1),
                order_x("m/2", 8, 3, "notify", "q4b", "completed", None, 1),
                order_x("m/2", 9, 6, "notify", None, "completed", None, 1, R),
                order_x("m/2", 10, 6, "wake", "q5", "failed", PACE, 0),
                stopped_x("m/2", 11, 6, "wake", MAXR, 1),
                heard_x("m/2", 12, 7, "notify", "m/1", 8, 3, PING_B)],
        "n/0/0": [heard_x("n/0/0", 1, 1, "notify", "m/1", 8, 5, HI_B), heard_x("n/0/0", 2, 1, "notify", "m/1", 8, 4, YO_B),
                  order_x("n/0/0", 3, 2, "notify", "a1", "completed", None, 1),
                  heard_x("n/0/0", 4, 3, "notify", "m/2", 7, 5, PING_B),
                  heard_x("n/0/0", 5, 7, "notify", "m/1", 8, 3, PING_B)]},
       name + ": every experience item, PACE in the order items' reason (P3 S6)")
    eq({k: (b, world.state.get("body", k)["readyTick"]) for k, b in fin["bodies"].items()},
       {"m/1": (["8", "3"], "7"), "m/2": (["7", "5"], "7"), "n/0/0": (["8", "5"], "0"), "n/1/0": (["2", "5"], "0")},
       name + ": final positions and readyTick")
    eq((fin["sites"], fin["balances"]["m/1"]["grain"], fin["balances"]["m/2"]["grain"],
        fin["vital"]["m/1"]["fatigue"], fin["vital"]["m/2"]["fatigue"]),
       ({"7,5": {"stock": "12", "asOfDay": "0"}, "8,4": {"stock": "16", "asOfDay": "0"}}, "4", "8", "1", "2"),
       name + ": m/1 worked once, m/2 twice (no tool: 4 each)")
    eq((fin["muses"]["m/1"]["routine"], fin["muses"]["m/2"]["routine"]), (None, None), name + ": both routines ran once")


def check_g2_exhausted():
    name = "g2-exhausted"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]],
       [ACC, ACC, TICKED, TICKED, ACC] + [TICKED] * 8 + [ACC, TICKED, ACC, TICKED, TICKED, ACC] + [TICKED] * 7
       + [ACC, ACC, TICKED, ACC, TICKED], name + ": codes")
    ex = p3_exec(trace)
    eq(ex, [[("j/1/0", "failed", EXH, None), ("j/2/0", "ok", None, "1")], [("j/2/1", "ok", None, "2")],
            [("j/3/0", "ok", None, "3")], [("j/2/2", "failed", EXH, None)], [], [], [], [], [],
            [("sys/day/1", "ok", None, "4")], [("j/4/0", "ok", None, "5")], [("j/5/0", "ok", None, "6")],
            [("j/4/1", "ok", None, "7"), ("j/5/1", "failed", PACE, None)], [("j/6/0", "failed", EXH, None)],
            [], [], [], [], [], [("sys/day/2", "ok", None, "8")],
            [("j/7/0", "failed", NA, None), ("j/8/0", "ok", None, "9")], [("j/9/0", "failed", EXH, None)]],
       name + ": T=1 o/1's dry run is EXHAUSTED at its third WORK (fatigue 0 -> 1 -> 2); T=4 o/2's stage 2 is "
       "EXHAUSTED (o/3 tired it in between); T=13 o/4 works after the recovery and o/5 is PACE before EXHAUSTED; "
       "T=14 o/6's CRAFT is EXHAUSTED before INSUFFICIENT; T=21 o/7's CRAFT off a centre is NOT_AVAILABLE first")
    fat = [tr["vital"]["n/0/0"][2] for tr in trace if tr["kind"] == "tick"]
    eq(fat, [0, 1, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 1, 2, 2],
       name + ": n/0/0's fatigue by tick: never above fatigueMax 2; day starts take fatigueRecovery 1")
    fin = golden["final"]
    eq(fin["exp"], {
        "n/0/0": [order_x("n/0/0", 1, 1, "wake", "e1", "failed", EXH, 0),
                  order_x("n/0/0", 2, 3, "notify", "e3", "completed", None, 1),
                  order_x("n/0/0", 3, 4, "wake", "e2", "failed", EXH, 2),
                  daily_x("n/0/0", 4, 10, "low", True, 0, 1),
                  order_x("n/0/0", 5, 13, "notify", "e4", "completed", None, 2),
                  order_x("n/0/0", 6, 13, "wake", "e5", "failed", PACE, 1),
                  order_x("n/0/0", 7, 14, "wake", "e6", "failed", EXH, 0),
                  daily_x("n/0/0", 8, 20, "low", True, 0, 1),
                  order_x("n/0/0", 9, 21, "wake", "e7", "failed", NA, 0),
                  order_x("n/0/0", 10, 21, "notify", "e8", "completed", None, 1),
                  order_x("n/0/0", 11, 22, "wake", "e9", "failed", EXH, 0)],
        "n/1/0": [daily_x("n/1/0", 1, 10, "low", True, 0), daily_x("n/1/0", 2, 20, "low", True, 0)]},
       name + ": EXHAUSTED and PACE in the order items (P3 S6)")
    eq(p3_receipts(fin, "pA"), {
        "e1": ("failed", EXH, "0", "1"), "e2": ("failed", EXH, "2", "1"), "e3": ("completed", None, "1", "3"),
        "e4": ("completed", None, "2", "11"), "e5": ("failed", PACE, "1", "12"), "e6": ("failed", EXH, "0", "14"),
        "e7": ("failed", NA, "0", "21"), "e8": ("completed", None, "1", "21"), "e9": ("failed", EXH, "0", "22")},
       name + ": the receipts carry EXHAUSTED and PACE (P3 S6); e3 eligible at readyTick 3")
    eq((fin["bodies"]["n/0/0"], world.state.get("body", "n/0/0")["readyTick"], fin["vital"]["n/0/0"],
        fin["balances"]["n/0/0"]),
       (["7", "5"], "22", {"fatigue": "2", "hunger": "0", "toolWear": "4"},
        {"coin": "10", "grain": "27", "ore": "0", "tools": "1", "wood": "0"}),
       name + ": four WORKs of 4 + 2 (tool), two meals: 5 + 24 - 2; o/6's MOVE never happened")
    eq(fin["sites"], {"7,5": {"stock": "26", "asOfDay": "2"}}, name + ": the field 7,5: 50 - 4 x 6")


def check_g2_routine_every():
    name = "g2-routine-every"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq(im.sites["8,4"]["stock"], "3", name + ": the field 8,4 holds fieldCap 6 div 2")
    eq([growing_enum(scn["params"], d - 1, d) for d in range(1, 7)], [0, 0, 1, 0, 0, 0],
       name + ": of days 1..6 only day 3 grows (season 3 of a 4-day year)")
    eq([s_["code"] for s_ in golden["steps"]], [INCARNATED, INCARNATED, ACC, ACC, ACC] + [TICKED] * 19, name + ": codes")
    ex = p3_exec(trace)
    eq(ex, [[("j/1/0", "ok", None, "3")], [("r/1/m/1/0", "ok", None, "4"), ("r/1/m/2/0", "ok", None, "5")],
            [("sys/day/1", "ok", None, "6")], [], [("r/4/m/1/0", "ok", None, "7")],
            [("sys/day/2", "ok", None, "8"), ("r/1/m/2/1", "ok", None, "9")], [("r/6/m/2/0", "ok", None, "10")],
            [("r/7/m/1/0", "failed", DEP, None)], [("sys/day/3", "ok", None, "11")], [],
            [("r/6/m/2/1", "ok", None, "12"), ("r/10/m/1/0", "ok", None, "13")], [("sys/day/4", "ok", None, "14")], [],
            [("r/13/m/1/0", "failed", DEP, None)], [("sys/day/5", "ok", None, "15")], [],
            [("r/16/m/1/0", "failed", DEP, None)], [("sys/day/6", "ok", None, "16")], []],
       name + ": m/1's runs are made at T=1, 4, 7, 10, 13, 16 (everyTicks 3) and run a tick later: ok, ok, DEPLETED, "
       "ok (day 3 grew 1), DEPLETED, DEPLETED; m/2's two-stage runs at T=1 and T=6 (its order outlasts everyTicks 2)")
    w84 = [{"after": "0", "ops": [{"kind": "WORK", "site": "8,4"}]}]
    rt = [tr["routines"]["m/1"] for tr in trace if tr["kind"] == "tick"]
    row = lambda runs, f, lr, lo: routine_row(w84, 10, 100, 99, 3, 2, runs, f, lr, lo)   # noqa: E731
    eq(rt[:17], [row(1, 0, 1, "r/1/m/1"), row(1, 0, 1, None), row(1, 0, 1, None), row(2, 0, 4, "r/4/m/1"),
                 row(2, 0, 4, None), row(2, 0, 4, None), row(3, 0, 7, "r/7/m/1"), row(3, 1, 7, None),
                 row(3, 1, 7, None), row(4, 1, 10, "r/10/m/1"), row(4, 0, 10, None), row(4, 0, 10, None),
                 row(5, 0, 13, "r/13/m/1"), row(5, 1, 13, None), row(5, 1, 13, None), row(6, 1, 16, "r/16/m/1"), None],
       name + ": m/1's routine row after each tick: lastOrder is settled in the next routine phase, failures 1 after "
       "the DEPLETED run of T=8, back to 0 after the success of T=11, FAILING at T=17 when it reaches 2")
    fin = golden["final"]
    R = True
    eq(fin["exp"]["m/1"], [
        born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 1, "notify", "x1", "completed", None, 1),
        order_x("m/1", 3, 2, "notify", None, "completed", None, 1, R), daily_x("m/1", 4, 3, "low", True, 0),
        order_x("m/1", 5, 5, "notify", None, "completed", None, 1, R), daily_x("m/1", 6, 6, "low", True, 0),
        order_x("m/1", 7, 8, "notify", None, "failed", DEP, 0, R), daily_x("m/1", 8, 9, "low", True, 0),
        order_x("m/1", 9, 11, "notify", None, "completed", None, 1, R), daily_x("m/1", 10, 12, "low", True, 0),
        order_x("m/1", 11, 14, "notify", None, "failed", DEP, 0, R), daily_x("m/1", 12, 15, "low", False, 1),
        order_x("m/1", 13, 17, "notify", None, "failed", DEP, 0, R), stopped_x("m/1", 14, 17, "wake", FAILING, 6),
        daily_x("m/1", 15, 18, "low", False, 2)],
       name + ": m/1's log: the failed routine runs are notify, not wake (orderFailed wake capped, P3 S6); only the "
       "FAILING stop wakes")
    eq(fin["exp"]["m/2"], [
        born("m/2", 1, 0, "s/1", 2, 5), daily_x("m/2", 2, 3, "low", False, 1), daily_x("m/2", 3, 6, "low", False, 2),
        order_x("m/2", 4, 6, "notify", None, "completed", None, 2, R), daily_x("m/2", 5, 9, "wake", False, 3),
        order_x("m/2", 6, 11, "notify", None, "completed", None, 2, R), stopped_x("m/2", 7, 11, "wake", MAXR, 2),
        daily_x("m/2", 8, 12, "wake", False, 4), daily_x("m/2", 9, 15, "wake", False, 5),
        daily_x("m/2", 10, 18, "wake", False, 6)], name + ": m/2's log")
    eq(fin["exp"]["n/1/0"], [
        heard_x("n/1/0", 1, 2, "notify", "m/2", 2, 5, PING_B), daily_x("n/1/0", 2, 3, "low", True, 0),
        daily_x("n/1/0", 3, 6, "low", True, 0), heard_x("n/1/0", 4, 6, "notify", "m/2", 2, 5, PING_B),
        heard_x("n/1/0", 5, 7, "notify", "m/2", 2, 5, PING_B), daily_x("n/1/0", 6, 9, "low", True, 0),
        heard_x("n/1/0", 7, 11, "notify", "m/2", 2, 5, PING_B), daily_x("n/1/0", 8, 12, "low", True, 0),
        daily_x("n/1/0", 9, 15, "low", True, 0), daily_x("n/1/0", 10, 18, "low", False, 1)], name + ": n/1/0's log")
    eq(fin["exp"]["n/0/0"], [daily_x("n/0/0", k + 1, 3 * (k + 1), "low", k < 5, 0 if k < 5 else 1) for k in range(6)],
       name + ": n/0/0 eats 5 days, then goes hungry")
    eq((fin["muses"]["m/1"]["routine"], fin["muses"]["m/2"]["routine"]), (None, None), name + ": both routines stopped")
    eq((fin["sites"], fin["balances"]["m/1"]["grain"], world.state.get("body", "m/1")["readyTick"]),
       ({"8,4": {"stock": "0", "asOfDay": "3"}}, "0", "12"), name + ": the field gave 2 + 1 + 1, m/1 ate 4")
    eq({k: (r["status"], r["pc"], r["reason"]) for k, r in fin["orders"].items()},
       {"o/1": ("completed", "1", None), "r/1/m/1": ("completed", "1", None), "r/4/m/1": ("completed", "1", None),
        "r/7/m/1": ("failed", "0", DEP), "r/10/m/1": ("completed", "1", None), "r/13/m/1": ("failed", "0", DEP),
        "r/16/m/1": ("failed", "0", DEP), "r/1/m/2": ("completed", "2", None), "r/6/m/2": ("completed", "2", None)},
       name + ": the orders")


def check_g2_routine_maxruns():
    name = "g2-routine-maxruns"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_world_facts(name, im)
    eq([s_["code"] for s_ in golden["steps"]], [INCARNATED] * 6 + [ACC] * 7 + [TICKED] * 5 + ["RULES_SWITCHED"]
       + [TICKED] * 2, name + ": codes (the switch at t=5 is quiescent: o/1 completed at T=5)")
    eq(p3_exec(trace), [
        [("j/1/0", "ok", None, "7")],
        [("r/1/m/1/0", "ok", None, "8"), ("r/1/m/2/0", "failed", INS, None), ("r/1/m/3/0", "ok", None, "9"),
         ("r/1/m/4/0", "ok", None, "10"), ("r/1/m/5/0", "ok", None, "11")],
        [("r/2/m/1/0", "ok", None, "12"), ("r/2/m/2/0", "failed", INS, None)],
        [("sys/day/1", "ok", None, "13")], [("j/1/1", "ok", None, "14")], [], []],
       name + ": the routine orders of T=1 run at T=2; m/1 and m/2 run again at T=3; m/5's stage 1 (due 6) is "
       "cancelled by the switch")
    jobs = {k: r["enqueueSeq"] for k, r in world.control.rows("job")}
    eq([jobs[k] for k in ("j/1/0", "j/1/1", "r/1/m/1/0", "r/1/m/2/0", "r/1/m/3/0", "r/1/m/4/0", "r/1/m/5/0",
                          "r/1/m/5/1", "r/2/m/1/0", "r/2/m/2/0")],
       ["1", "8", "9", "10", "11", "12", "13", "14", "15", "16"], name + ": enqueueSeq (c1 .. c6 took 2 .. 7)")
    eq(world.control.get("job", "r/1/m/5/1")["status"], "cancelled", name + ": the switch cancels m/5's pending job")
    fin = golden["final"]
    R = True
    eq(fin["exp"], {
        "m/1": [born("m/1", 1, 0, "s/0", 8, 5), order_x("m/1", 2, 2, "notify", None, "completed", None, 1, R),
                heard_x("m/1", 3, 2, "notify", "m/3", 8, 5, PING_B),
                order_x("m/1", 4, 3, "notify", None, "completed", None, 1, R), stopped_x("m/1", 5, 3, "wake", MAXR, 2),
                daily_x("m/1", 6, 4, "low", False, 1)],
        "m/2": [born("m/2", 1, 0, "s/0", 8, 5), heard_x("m/2", 2, 2, "notify", "m/1", 8, 5, PING_B),
                order_x("m/2", 3, 2, "notify", None, "failed", INS, 0, R),
                heard_x("m/2", 4, 2, "notify", "m/3", 8, 5, PING_B), heard_x("m/2", 5, 3, "notify", "m/1", 8, 5, PING_B),
                order_x("m/2", 6, 3, "notify", None, "failed", INS, 0, R), stopped_x("m/2", 7, 3, "wake", FAILING, 2),
                daily_x("m/2", 8, 4, "low", False, 1)],
        "m/3": [born("m/3", 1, 0, "s/0", 8, 5), heard_x("m/3", 2, 2, "notify", "m/1", 8, 5, PING_B),
                order_x("m/3", 3, 2, "notify", None, "completed", None, 1, R), stopped_x("m/3", 4, 2, "wake", MAXR, 1),
                heard_x("m/3", 5, 3, "notify", "m/1", 8, 5, PING_B), daily_x("m/3", 6, 4, "low", False, 1)],
        "m/4": [born("m/4", 1, 0, "s/1", 2, 5), heard_x("m/4", 2, 1, "notify", "m/6", 2, 5, HI_B),
                order_x("m/4", 3, 2, "notify", None, "completed", None, 1, R),
                heard_x("m/4", 4, 2, "notify", "m/5", 2, 5, PING_B), daily_x("m/4", 5, 4, "low", False, 1),
                stopped_x("m/4", 6, 4, "wake", "EXPIRED", 1), heard_x("m/4", 7, 5, "notify", "m/6", 2, 5, HI_B)],
        "m/5": [born("m/5", 1, 0, "s/1", 2, 5), heard_x("m/5", 2, 1, "notify", "m/6", 2, 5, HI_B),
                heard_x("m/5", 3, 2, "notify", "m/4", 2, 5, PING_B), daily_x("m/5", 4, 4, "low", False, 1),
                heard_x("m/5", 5, 5, "notify", "m/6", 2, 5, HI_B),
                order_x("m/5", 6, 5, "notify", None, "cancelled", "RULES_SWITCHED", 1, R),
                stopped_x("m/5", 7, 6, "wake", "NO_BODY", 1)],
        "m/6": [born("m/6", 1, 0, "s/1", 2, 5), heard_x("m/6", 2, 2, "notify", "m/4", 2, 5, PING_B),
                heard_x("m/6", 3, 2, "notify", "m/5", 2, 5, PING_B), daily_x("m/6", 4, 4, "low", False, 1),
                order_x("m/6", 5, 5, "notify", "u1", "completed", None, 2), stopped_x("m/6", 6, 5, "wake", "EXPIRED", 0)],
        "n/0/0": [heard_x("n/0/0", 1, 2, "notify", "m/1", 8, 5, PING_B), heard_x("n/0/0", 2, 2, "notify", "m/3", 8, 5, PING_B),
                  heard_x("n/0/0", 3, 3, "notify", "m/1", 8, 5, PING_B), daily_x("n/0/0", 4, 4, "low", True, 0)],
        "n/1/0": [heard_x("n/1/0", 1, 1, "notify", "m/6", 2, 5, HI_B), heard_x("n/1/0", 2, 2, "notify", "m/4", 2, 5, PING_B),
                  heard_x("n/1/0", 3, 2, "notify", "m/5", 2, 5, PING_B), daily_x("n/1/0", 4, 4, "low", True, 0),
                  heard_x("n/1/0", 5, 5, "notify", "m/6", 2, 5, HI_B)]},
       name + ": MAX_RUNS after the last run's order item (m/1); FAILING before MAX_RUNS (m/2); MAX_RUNS before "
       "EXPIRED (m/3); EXPIRED before HUNGRY (m/4); NO_BODY before FAILING, MAX_RUNS, EXPIRED and HUNGRY, the "
       "cancelled run counted as a failure (m/5); a routine waits for its owner's order and stops after it (m/6)")
    seq = [it["kind"] for it in fin["exp"]["m/1"]]
    check(seq.index("routineStopped") > max(i for i, k in enumerate(seq) if k == "order"),
          name + ": routineStopped is written after the last run's order item (P3 S5.2)")
    eq({a: r["routine"] for a, r in fin["muses"].items()}, {a: None for a in fin["muses"]}, name + ": every routine stopped")
    eq({a: world.state.get("body", a)["end"] for a in ("m/1", "m/6")}, {"m/1": "6", "m/6": "6"},
       name + ": the bodies end at 0 + lifespanTicks 6")
    eq(world.control.get("rules", "rules")["rules"], ALIAS14, name + ": the alias is in effect from t=5")


# ==========================================================================================
# Phase 2 M4 (phase2-rules-m4.md): the four scenarios of P4 S6, by hand
# ==========================================================================================
def p4_world_facts(name, im):
    """The P4_SEED map (independent derivation)."""
    eq(im.centres, [(8, 4), (7, 1)], name + ": s/0 (8,4), s/1 (7,1)")
    eq({k: r["kind"] for k, r in im.sites.items()},
       {"7,3": "field", "8,3": "field", "9,3": "field", "7,4": "field", "9,4": "field", "7,5": "field",
        "8,5": "mine", "9,5": "mine", "6,0": "woodlot", "7,0": "woodlot", "8,0": "field", "6,1": "woodlot",
        "8,1": "field", "6,2": "woodlot", "7,2": "field", "8,2": "field"}, name + ": every site of the two settlements")
    ok = lambda n: n in im.letter and im.letter[n] in "pfh"                 # noqa: E731
    d0 = bfs4((8, 4), ok)[0]
    eq((d0[6, 2], d0[7, 1], d0[8, 5], d0[9, 5], [im.letter[c] for c in ((7, 4), (6, 4), (6, 3))]),
       (4, 4, 1, 2, ["p", "p", "f"]), name + ": from s/0's centre: the woodlot (6,2) and s/1's centre 4 steps away")


def terms_at(log, T, a):
    return [d for T_, a_, d in log.thinks if T_ == T and a_ == a][0]["terms"]


def cand_u(log, T, a, key):
    return dict(cands_at(log, T, a)).get(key)


def check_g2_craftsell():
    name = "g2-craftsell"
    scn, golden, world, trace, im, log = run_mind(name)
    p4_world_facts(name, im)
    P, Q = "n/0/1", "n/0/2"
    eq([[trait_of(scn["seed"], a, n) for n in ("caution", "diligence", "thrift")] for a in (P, Q)],
       [[6, 2, 2], [0, 7, 8]], name + ": traits of P (lazy) and Q (hand-typed draw)")
    # Bids by hand: tools 30 x 900 div 1000 = 27, wood 3, ore 5.  T=1 after the jobs: s/0 holds 7 tools,
    # 173 coin: bidDepth tools = min(173 div 27 = 6, 8 - 7 = 1) = 1; s/1: min(200 div 27 = 7, 8 - 6) = 2.
    # P (2 tools, keep 1): mt = s/0 (both bid 27; "s/0" < "s/1"): 2 - 1 = 1 is not < 1: K closed, M = S = 0.
    #   Had mt been s/1 (bidDepth 2), 1 < 2 would have opened it.  P at (8,4): H 28, W/2 120, 10d 20: chop:6,2
    #   d4 = 120 + 20 - 60 = 80, mine:8,5 d1 = 120 + 20 - 15 - 60 = 65, sell:tools:s/0 q 1 = 150 + 13 + 20 = 183
    #   (at s/1, 4 steps: 123), rest 275: rest.
    # Q (1 tool): 0 < 1: open; M = 27 - 6 - 5 = 16, S = 320.  Q: H 18, W/2 265, 10d 70, c 0: mine:8,5 d1 =
    #   320 + 265 + 70 - 15 = 640 > mine:9,5 d2 = 625 > chop:6,2 d4 = 595.
    eq((terms_at(log, 1, P)["mt"], terms_at(log, 1, P)["K"], terms_at(log, 1, P)["S"], terms_at(log, 1, Q)["K"],
        terms_at(log, 1, Q)["M"], terms_at(log, 1, Q)["S"], terms_at(log, 1, Q)["spendable"]),
       ("s/0", False, 0, True, 16, 320, 0), name + " T=1: mt by byte order; K closed at equality for P, open for Q")
    eq((2 - 1 < 1, 2 - 1 < 2), (False, True), name + ": K at equality (mt s/0) and one less (s/1's bidDepth 2)")
    eq([cand_u(log, 1, P, k) for k in ("chop:6,2", "mine:8,5", "sell:tools:s/0", "sell:tools:s/1", "rest")],
       [80, 65, 183, 123, 275], name + " T=1: P's candidates without S, by hand")
    eq([cand_u(log, 1, Q, k) for k in ("mine:8,5", "mine:9,5", "chop:6,2")], [640, 625, 595],
       name + " T=1: Q's mine and chop with S")
    # t=1: n/0/0 buys its tool back: s/0 6 tools, 203 coin: bidDepth tools = min(7, 2) = 2.
    # T=3 Q at (8,5), ore 4 (2 + 2 with a tool): H 30, W/2 235: chop:6,2 d5 = 320 + 235 + 70 - 75 = 550;
    #   mine:8,5 (ore >= 1: no S) = 235 + 70 = 305; rest 150 + 150 = 300.
    # T=4 P: mt s/0 with bidDepth 2: 1 < 2: open, S 320: chop:6,2 = 320 + 120 + 20 - 60 = 400 > mine:8,5 = 385.
    # Q walks five steps (T=4..8), P four (T=5..8): both WORK the woodlot (6,2) at T=9, 5 wood each.
    # T=9 Q at (6,2), wood 5, ore 4, fatigue 2: H 40: craftsell:7,1 d2 = 200 + 320 - 30 = 490 > craftsell:8,4
    #   d4 = 460 > rest 150 + 300 = 450.  Q walks (7,2), (7,1) and crafts at s/1's centre at T=12.
    # T=9 P at (6,2), wood 5, fatigue 1: H 38, W/2 95: rest 275 + 150 = 425 > mine:8,5 d5 = 320 + 95 + 20 - 75 -
    #   60 = 300.
    # T=12 Q at (7,1) (tools 2: 2 - 1 = 1 < 2 still open), fatigue 3: craftsell:7,1 520 < rest 150 + 450 = 600.
    eq(thinks_of(log), [(1, P, "rest", 275), (1, Q, "mine:8,5", 640), (3, Q, "chop:6,2", 550), (4, P, "chop:6,2", 400),
                        (9, P, "rest", 425), (9, Q, "craftsell:7,1", 490), (12, P, "rest", 425), (12, Q, "rest", 600)],
       name + ": every think by hand")
    eq([cand_u(log, 3, Q, k) for k in ("chop:6,2", "mine:8,5", "rest")], [550, 305, 300], name + " T=3: S for the chop")
    eq((terms_at(log, 4, P)["K"], cand_u(log, 4, P, "chop:6,2"), cand_u(log, 4, P, "mine:8,5")), (True, 400, 385),
       name + " T=4: one less opens K")
    eq((cand_u(log, 9, Q, "craftsell:7,1"), cand_u(log, 9, Q, "craftsell:8,4"), cand_u(log, 9, Q, "rest")),
       (490, 460, 450), name + " T=9: craftsell at either centre, by hand")
    eq((cand_u(log, 9, P, "mine:8,5"), cand_u(log, 9, P, "rest")), (300, 425), name + " T=9: P rests")
    eq((cand_u(log, 12, Q, "craftsell:7,1"), cand_u(log, 12, Q, "rest")), (520, 600), name + " T=12: rest wins")
    crafts = [(d["tick"], d["cause"]["orderId"]) for d in world.deltas if {"kind": "CRAFT", "recipe": "tools"} in d["ops"]]
    eq(crafts, [("12", "m/9/n/0/2")], name + ": Q crafts to sell at T=12")
    fin = golden["final"]
    eq((fin["balances"][Q], fin["balances"][P]["wood"], fin["balances"][P]["tools"], fin["ledger"]["tools"]["sources"]["craft"]),
       ({"coin": "100", "grain": "8", "ore": "3", "tools": "2", "wood": "3"}, "5", "2", "1"),
       name + ": Q: wood 5 - 2, ore 4 - 1, tools 1 + 1; P chopped 5")
    eq(fin["sites"]["6,2"]["stock"], "50", name + ": the woodlot gave 5 + 5 of 60 in one tick")
    eq(fin["balances"]["s/0"]["tools"], "6", name + ": s/0's tools back at 6 after the buy-back")


def check_g2_buymat():
    name = "g2-buymat"
    scn, golden, world, trace, im, log = run_mind(name)
    p4_world_facts(name, im)
    B = "n/0/1"
    eq(sorted(r["stock"] for k, r in im.sites.items()), ["0"] * 16, name + ": every site holds 0")
    # Asks 4 (wood), 6 (ore); Ms(s/0) = 27 - 2 x 4 - 6 = 13: buymat U = 200 + min(600, 260) - 15 x travel.
    # K: 1 tool, keep 1: 0 < bidDepth tools 4.  T=1 coin 20 = keep.coin: spendable 0: no buymat.  T=3 coin 24:
    # wood q = min(10, 20, 4 div 4) = 1 = lack - 1, ore q = 4 div 6 = 0: none.  T=5 coin 28: wood q 2 = lack,
    # ore q 1 = lack: both at 460 at s/0 (400 at s/1, 4 steps): the draw orders the tie.
    eq([(T, terms_at(log, T, B)["spendable"]) for T in (1, 3, 5)], [(1, 0), (3, 4), (5, 8)],
       name + ": spendable = coin - keep.coin (0 at exactly keep.coin)")
    eq([[k for k, u in cands_at(log, T, B) if k.startswith("buymat")] for T in (1, 3)], [[], []],
       name + " T=1 (spendable 0) and T=3 (wood q = lack - 1, ore q 0): no buymat")
    tie = sorted(["buymat:wood:s/0", "buymat:ore:s/0"], key=lambda k: mind_draw_indep(scn["seed"], RULES14, B, 5, k))
    eq(cands_at(log, 5, B), [(tie[0], 460), (tie[1], 460)]
       + sorted([("buymat:wood:s/1", 400), ("buymat:ore:s/1", 400)],
                key=lambda ku: mind_draw_indep(scn["seed"], RULES14, B, 5, ku[0])) + [("rest", 275)],
       name + " T=5: both materials lack, both qualify at q = lack (wood 2, ore 1); equal U, the draw decides")
    first = tie[0].split(":")[1]
    eq(first, "wood", name + ": the r14 draw puts the wood first")
    # T=6 BUY wood 2 (8 coin): spendable 0: rest (ore lacks, q 0); t=6 +8: T=8 spendable 8: ore q = 8 div 6 = 1 =
    # lack: buymat:ore:s/0 460;
    # T=9 BUY ore 1; wood 2, ore 1, M 16: craftsell:8,4 = 520 (s/1's centre, 4 steps, is 60 less); CRAFT at
    # T=10; then rest 275 + 150 = 425.
    # ore first: T=6 BUY ore 1 (6 coin), spendable 2: rest; t=6 +8: T=8 spendable 10: wood q = 10 div 4 = 2: 460;
    # T=9 BUY wood 2 (8 coin).  (Wood first, as under r14: T=6 BUY wood 2, spendable 0; T=8 spendable 8: ore q 1.)
    second = "wood" if first == "ore" else "ore"
    eq(thinks_of(log), [(1, B, "rest", 275), (3, B, "rest", 275), (5, B, "buymat:%s:s/0" % first, 460), (6, B, "rest", 275),
                        (8, B, "buymat:%s:s/0" % second, 460), (9, B, "craftsell:8,4", 520), (10, B, "rest", 425),
                        (12, B, "rest", 425), (14, B, "rest", 425)], name + ": every think by hand")
    eq((world.control.get("order", "m/5/n/0/1")["plan"], world.control.get("order", "m/8/n/0/1")["plan"]),
       tuple([{"after": "0", "ops": [BUY_(r_, {"wood": 2, "ore": 1}[r_])]}] for r_ in (first, second)),
       name + ": BUY q = min(maxTradeQty, askDepth, spendable div ask): ore 8 div 6 = 1, wood 2 (10 or 8 div 4)")
    fin = golden["final"]
    eq(fin["balances"][B], {"coin": "22", "grain": "8", "ore": "0", "tools": "2", "wood": "0"},
       name + ": 20 + 4 + 4 + 8 - 6 - 8 = 22; materials crafted into a second tool")
    eq(sorted(x[2:] for x in BUYMAT_PAID if x[0].startswith(name)), [(6, 8), (8, 10)] if first == "ore" else [(6, 8), (8, 8)],
       name + ": each buymat BUY paid at most the spendable of its dry run (P4 S7)")


def check_g2_trade_spendable():
    name = "g2-trade-spendable"
    scn, golden, world, trace, im, log = run_mind(name)
    p4_world_facts(name, im)
    T_ = "n/0/2"
    # s/1's ore (0 of 10 after n/1/0's purchase): 6 -> 7 (T=2) -> 8 (T=4): bid 8 x 900 div 1000 = 7 > s/0's ask 6.
    # T=4: q = min(10, spendable (130 - 100) div 6 = 5, askDepth 10, bidDepth(s/1) = min(260 div 7, 20) = 20) = 5;
    #   U = 100 + 5 x 1 x 5 + 20 x 8 - 15 x (0 + 4) = 225 > rest 100 + 25 x 2 = 150.  With coin it would be 10.
    eq([(T, k, u) for T, a, k, u in thinks_of(log)][:5],
       [(1, "rest", 150), (2, "rest", 150), (3, "rest", 150), (4, "trade:ore:s/0:s/1", 225), (5, "sell:ore:s/1", 187)],
       name + ": the trade opens at T=4 (pi 1); at T=5 the carrier sells only at s/1 (bid 7: 150 + 35 div 2 + 80 - 60)")
    eq((terms_at(log, 4, T_)["spendable"], min(10, 130 // 6, 10, 20), min(10, 30 // 6, 10, 20)), (30, 10, 5),
       name + ": q bounded by spendable 30 (5), not by coin 130 (10)")
    eq(world.control.get("order", "m/4/n/0/2")["plan"], [{"after": "0", "ops": [BUY_("ore", 5)]}],
       name + ": BUY ore 5")
    eq(world.control.get("mind", T_)["intent"], None, name + ": the intent ended with the sale")
    sells = [(d["tick"], d["ops"][-1]) for d in world.deltas if d["cause"]["orderId"] == "m/5/n/0/2"
             and d["ops"][-1]["kind"] == "SELL"]
    eq(sells, [("10", SELL_("ore", 5))], name + ": the 5 ore sold at s/1 at T=10")
    eq(golden["final"]["balances"][T_]["coin"], "145", name + ": 130 - 30 + 5 x bid(11) 9 = 145")


def check_g2_head_tax_zero():
    name = "g2-head-tax-zero"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    A, B, C, D = "n/0/0", "n/0/1", "n/1/0", "n/1/1"
    # wealthPerMille 20, head 0: pay = c x 20 div 1000: 49 -> 0, 151 -> 3, 50 -> 1, 150 -> 3; then 49 -> 0,
    # 148 -> 2, 49 -> 0, 147 -> 2.
    at = {int(tr["head"]["tick"]): tr for tr in trace if tr["kind"] == "tick"}
    eq([{a: at[T]["bal"][a]["coin"] for a in (A, B, C, D, "s/0", "s/1")} for T in (1, 2, 4)],
       [{A: 49, B: 151, C: 50, D: 150, "s/0": 200, "s/1": 200}, {A: 49, B: 148, C: 49, D: 147, "s/0": 203, "s/1": 204},
        {A: 49, B: 146, C: 49, D: 145, "s/0": 205, "s/1": 206}],
       name + ": head tax 0; under 50 coin nobody pays; the tax goes to the home market")
    taxed = {a: [(int(it["tick"]), int(it["taxPaid"])) for it in golden["final"]["exp"][a] if it["kind"] == "daily"]
             for a in (A, B, C, D)}
    eq(taxed, {A: [(2, 0), (4, 0)], B: [(2, 3), (4, 2)], C: [(2, 1), (4, 0)], D: [(2, 3), (4, 2)]},
       name + ": the daily items carry taxPaid")


# ==========================================================================================
# Phase 3 M1 (phase3-rules-m1.md S9): contracts and delegation, expectations derived by hand
# ==========================================================================================
QA_, QB_, QC_, QD_ = "n/0/0", "n/0/1", "n/0/2", "n/0/3"


def cid_hand(pid, key):
    """C1 S3.1, typed out: "c/" + the first 24 hex digits of sha256(["contract-id",[p,key]])."""
    return "c/" + sha(b'["contract-id",["' + pid.encode() + b'","' + key.encode() + b'"]]')[:24]


def citems(golden, a):
    """a's contract items as (tick, contract, event, term, detail), in seq order."""
    return [(int(it["tick"]), it["contract"], it["event"], it["term"], it["detail"])
            for it in golden["final"]["exp"].get(a, []) if it["kind"] == "contract"]


def contract_row(cid, proposer, parties, accept_by, terms, **kw):
    row = {"contractId": cid, "proposer": proposer, "parties": parties, "terms": terms, "acceptBy": accept_by,
           "status": "offered", "reason": None, "accepted": [proposer], "activeTick": None, "endTick": None,
           "termState": ["open"] * len(terms), "lots": [], "fulfil": [], "withdraw": []}
    row.update(kw)
    return row


def lot(term, party, r, q):
    return {"term": term, "party": party, "resource": r, "qty": q}


def codes_of(trace):
    return [tr["code"] for tr in trace]


def bal_of(tr, actors, res=("coin", "grain")):
    return {a: tuple(tr["bal"].get(a, {}).get(r) for r in res) for a in actors}


def ticks_of(trace):
    return {int(tr["head"]["tick"]): tr for tr in trace if tr["kind"] == "tick"}


def p2_genesis_check(name, scn):
    """The P2_SEED world as the contract scenarios use it: the four persons of s/0 at (8,5), grain 5,
    coin 10, one tool each."""
    w0 = m.World(scn["seed"], scn["params"])
    eq({a: (r["x"], r["y"]) for a, r in w0.state.rows("body") if a.startswith("n/0/")},
       {a: ("8", "5") for a in (QA_, QB_, QC_, QD_)}, name + ": s/0's persons start at (8,5)")
    eq({a: {r: w0.state.get("balance", [a, r])["qty"] for r in ("coin", "grain", "tools")} for a in (QA_, QB_, QC_, QD_)},
       {a: {"coin": "10", "grain": "5", "tools": "1"} for a in (QA_, QB_, QC_, QD_)}, name + ": the holdings at genesis")


def check_g2_contract_exchange():
    name = "g2-contract-exchange"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_genesis_check(name, scn)
    x1 = cid_hand("pA", "x1")
    k1 = "k/" + x1[2:]
    terms = [{"kind": "deposit", "party": QA_, "resource": "grain", "qty": "3"},
             {"kind": "deposit", "party": QB_, "resource": "coin", "qty": "5"},
             {"kind": "pay", "to": QB_, "resource": "grain", "qty": "3", "after": "0", "onDelivery": None,
              "onBreach": None},
             {"kind": "pay", "to": QA_, "resource": "coin", "qty": "5", "after": "0", "onDelivery": None,
              "onBreach": None}]
    eq(codes_of(trace), [ACC, ACC, TICKED, TICKED], name + ": codes")
    eq(trace[0]["contracts"], {x1: contract_row(x1, QA_, [QA_, QB_], "6", terms)}, name + ": the offer's row")
    eq(trace[1]["contracts"][x1]["accepted"], [QA_, QB_], name + ": B's acceptance")
    eq(trace[1]["result"]["receipt"]["status"], "applied", name + ": the receipt is applied, like a config")
    at = ticks_of(trace)
    eq(at[1]["contracts"][x1], contract_row(
        x1, QA_, [QA_, QB_], "6", terms, status="completed", accepted=[QA_, QB_], activeTick="1", endTick="1",
        termState=["done", "done", "paid", "paid"], lots=[lot("0", QA_, "grain", "0"), lot("1", QB_, "coin", "0")]),
       name + ": activated, swapped and completed at T=1")
    eq(bal_of(at[1], (QA_, QB_, k1)), {QA_: (15, 2), QB_: (5, 8), k1: (0, 0)},
       name + ": A gave 3 grain for B's 5 coin; the escrow is empty")
    eq(at[1]["bal"][k1], dict.fromkeys(RES5, 0), name + ": the escrow has its five balance rows")
    cds = [d for d in world.deltas if d["cause"]["jobId"].startswith("sys/contract/")]
    eq([(d["tick"], d["cause"]["jobId"]) for d in cds], [("1", "sys/contract/" + x1)], name + ": one contract delta")
    eq(sorted((c["table"], jcs(c["key"]), None if c["before"] is None else c["before"].get("qty", c["before"].get("status")),
               c["after"].get("qty", c["after"].get("status"))) for c in cds[0]["changes"]),
       sorted([("actor", jcs(k1), None, "closed")] + [("balance", jcs([k1, r]), None, "0") for r in RES5]
              + [("balance", jcs([QA_, "coin"]), "10", "15"), ("balance", jcs([QA_, "grain"]), "5", "2"),
                 ("balance", jcs([QB_, "coin"]), "10", "5"), ("balance", jcs([QB_, "grain"]), "5", "8")]),
       name + ": the delta: the escrow made and closed, the four balances")
    text = {"proposer": QA_, "parties": [QA_, QB_], "acceptBy": "6", "terms": terms}
    tail = [(1, x1, "activated", None, None), (1, x1, "paid", "2", {"to": QB_, "resource": "grain", "qty": "3"}),
            (1, x1, "paid", "3", {"to": QA_, "resource": "coin", "qty": "5"}), (1, x1, "completed", None, None)]
    eq(citems(golden, QA_), [(0, x1, "accepted", None, QB_)] + tail, name + ": A's contract items")
    eq(citems(golden, QB_), [(0, x1, "offered", None, text), (0, x1, "accepted", None, QB_)] + tail,
       name + ": B's contract items (offered to the other party only)")
    eq({(it["event"] == "offered", it["attention"]) for a in (QA_, QB_) for it in golden["final"]["exp"][a]
        if it["kind"] == "contract"}, {(True, "wake"), (False, "notify")},
       name + ": attention.contract defaults to notify; offered one level up, wake (C1b S6)")


def check_g2_contract_unfunded():
    name = "g2-contract-unfunded"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    u1, u2, u3 = cid_hand("pA", "u1"), cid_hand("pC", "u2"), cid_hand("pA", "u3")
    eq(codes_of(trace), [ACC, ACC, ACC, ACC, ACC, TICKED, TICKED, NA, TICKED], name + ": codes")
    fin = trace[-1]["contracts"]
    eq({c: (r["status"], r["reason"], r["activeTick"], r["endTick"], r["accepted"], r["withdraw"], r["lots"])
        for c, r in fin.items()},
       {u1: ("failed", INS, None, "1", [QA_, QB_], [], []), u2: ("expired", None, None, "3", [QC_], [], []),
        u3: ("withdrawn", None, None, "1", [QA_], [QC_], [])},
       name + ": u1 unfunded at T=1, u3 withdrawn at T=1, u2 expired at T=3 (3 > acceptBy 2)")
    check(all(tr["bal"] == trace[0]["bal"] for tr in trace), name + ": nothing ever moves")
    eq([a for a in trace[-1]["bal"] if a.startswith("k/")], [], name + ": no escrow is made")
    eq(world.deltas, [], name + ": no delta at all")
    t1 = sorted([(u1, "failed", INS), (u3, "withdrawn", None)], key=lambda x: x[0].encode())
    eq(citems(golden, QA_), [(0, u1, "accepted", None, QB_)] + [(1, c, e, None, d) for c, e, d in t1],
       name + ": A's items (T=1 in contractId order)")
    eq([i[:3] for i in citems(golden, QB_)], [(0, u1, "offered"), (0, u1, "accepted"), (1, u1, "failed")],
       name + ": B's items")
    eq([i[:3] for i in citems(golden, QC_)], [(0, u3, "offered"), (1, u3, "withdrawn"), (3, u2, "expired")],
       name + ": C's items (the proposer of u2 is not told of its own offer)")
    eq([i[:3] for i in citems(golden, QD_)], [(0, u2, "offered"), (3, u2, "expired")], name + ": D's items")


def check_g2_contract_delivery():
    name = "g2-contract-delivery"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    l1, l2 = cid_hand("pA", "l1"), cid_hand("pC", "l2")
    e1, e2 = "k/" + l1[2:], "k/" + l2[2:]
    eq(codes_of(trace), [ACC, ACC, ACC, ACC, TICKED, ACC, ACC, TICKED, ACC, TICKED, ACC, TICKED, TICKED],
       name + ": codes")
    # C1 S12: a TRANSFER into an escrow is NOT_AVAILABLE, active (l2's, T=2) or closed (l1's, T=4); A and B hold
    # the coin (2 and 8), so only the receiver check refuses them
    eq({o: ticks_of(trace)[5]["orders"][o] for o in ("o/6", "o/8")}, {"o/6": ("failed", "0", NA), "o/8": ("failed", "0", NA)},
       name + ": the TRANSFERs into an escrow fail NOT_AVAILABLE")
    at = ticks_of(trace)
    coins = {T: {a: at[T]["bal"].get(a, {}).get("coin") for a in (QA_, QB_, QC_, QD_, e1, e2)} for T in (1, 2, 3, 4, 5)}
    eq(coins[1], {QA_: 2, QB_: 18, QC_: 2, QD_: 16, e1: 0, e2: 2}, name + ": T=1, both loans paid out")
    eq(coins[2], coins[1], name + ": T=2, D's fulfil of 20 with 16 moves nothing")
    eq(coins[3], {QA_: 12, QB_: 8, QC_: 2, QD_: 16, e1: 0, e2: 2}, name + ": T=3, B repays 10 and A is paid")
    eq(coins[4], {QA_: 12, QB_: 8, QC_: 4, QD_: 16, e1: 0, e2: 0}, name + ": T=4, breached: C gets the 2 left")
    eq(coins[5], coins[4], name + ": T=5, nothing more")
    eq(at[2]["contracts"][l2]["fulfil"], [], name + ": the fulfil list is emptied after a failed fulfil")
    eq(at[2]["contracts"][l2]["termState"], ["done", "paid", "open", "open"], name + ": the deliver stays open")
    r1, r2 = at[5]["contracts"][l1], at[5]["contracts"][l2]
    eq((r1["status"], r1["reason"], r1["activeTick"], r1["endTick"], r1["termState"], r1["lots"]),
       ("completed", None, "1", "3", ["done", "paid", "delivered", "paid"],
        [lot("0", QA_, "coin", "0"), lot("2", QB_, "coin", "0")]), name + ": l1 repaid on time")
    eq((r2["status"], r2["reason"], r2["activeTick"], r2["endTick"], r2["termState"], r2["lots"]),
       ("completed", "BREACHED", "1", "4", ["done", "paid", "breached", "void"], [lot("0", QC_, "coin", "0")]),
       name + ": l2 breached at activeTick + within = 4")
    eq([(d["tick"], d["cause"]["jobId"]) for d in world.deltas],
       sorted([("1", "sys/contract/" + l1), ("1", "sys/contract/" + l2)], key=lambda x: x[1].encode())
       + [("3", "sys/contract/" + l1), ("4", "sys/contract/" + l2)], name + ": the contract deltas")
    p8 = {"to": QB_, "resource": "coin", "qty": "8"}
    eq(citems(golden, QA_), [(0, l1, "accepted", None, QB_), (1, l1, "activated", None, None), (1, l1, "paid", "1", p8),
                             (3, l1, "delivered", "2", None),
                             (3, l1, "paid", "3", {"to": QA_, "resource": "coin", "qty": "10"}),
                             (3, l1, "completed", None, None)], name + ": A's items")
    eq([i[:4] for i in citems(golden, QB_)],
       [(0, l1, "offered", None), (0, l1, "accepted", None), (1, l1, "activated", None), (1, l1, "paid", "1"),
        (3, l1, "delivered", "2"), (3, l1, "paid", "3"), (3, l1, "completed", None)], name + ": B's items")
    p6 = {"to": QD_, "resource": "coin", "qty": "6"}
    eq(citems(golden, QC_), [(0, l2, "accepted", None, QD_), (1, l2, "activated", None, None), (1, l2, "paid", "1", p6),
                             (4, l2, "breached", "2", None), (4, l2, "void", "3", None),
                             (4, l2, "refunded", None, {"resource": "coin", "qty": "2"}),
                             (4, l2, "completed", None, "BREACHED")], name + ": C's items")
    eq(citems(golden, QD_)[2:], [(1, l2, "activated", None, None), (1, l2, "paid", "1", p6),
                                 (2, l2, "fulfilFailed", "2", None), (4, l2, "breached", "2", None),
                                 (4, l2, "void", "3", None), (4, l2, "completed", None, "BREACHED")],
       name + ": D's items: fulfilFailed to D alone, no refund to D")


def check_g2_contract_grant():
    name = "g2-contract-grant"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    p2_genesis_check(name, scn)
    g1, g2_, g3 = cid_hand("pA", "g1"), cid_hand("pC", "g2"), cid_hand("pB", "g3")
    # steps: 0-3 offers and acceptances, 4 T1, 5 b0, 6 d1, 7 d2, 8 x2, 9 T2, 10 cb, 11 b1, 12 b2 (TRANSFER),
    # 13 b3 (SELL), 14 b4 (BUY), 15 g3, 16 h3, 17 T3, 18 T4, 19 r1, 20 T5, 21 T6
    eq(codes_of(trace), [ACC, ACC, ACC, ACC, TICKED, NA, ACC, ACC, ACC, TICKED, NA, ACC, NA, NA, NA, ACC, ACC,
                         TICKED, TICKED, ACC, TICKED, TICKED], name + ": codes")
    eq([trace[k]["result"] for k in (12, 13, 14)], [{"code": NA}] * 3,
       name + ": with work only, a plan holding a TRANSFER, a SELL or a BUY is NOT_AVAILABLE at acceptance (C1b S2)")
    eq(trace[10]["result"], {"code": NA}, name + ": pB cannot configure A (not the owner, C1 S6)")
    at = ticks_of(trace)

    def grants_of(tr):
        return {k: r for k, r in tr["auth"].items() if r["grant"] is not None}

    gD = {"principalId": "pD", "actorId": QC_, "ops": ["cancel", "command"], "fromTick": "2", "untilTick": "4",
          "revision": "0", "grant": {"contract": g2_, "term": "0"}}
    gB = {"principalId": "pB", "actorId": QA_, "ops": ["cancel", "work"], "fromTick": "3", "untilTick": "11",
          "revision": "0", "grant": {"contract": g1, "term": "0"}}
    eq(grants_of(at[1]), {("pD", QC_): gD}, name + ": T=1: g2's grant at activation (after 0), from T + 1")
    eq(grants_of(at[2]), {("pD", QC_): gD, ("pB", QA_): gB}, name + ": T=2: g1's work grant at activeTick + 1")
    eq(grants_of(at[3]), grants_of(at[2]), name + ": T=3: unchanged (g3 fails)")
    eq(grants_of(at[4]), {("pB", QA_): gB}, name + ": T=4: g2 ended at until")
    eq((grants_of(trace[19]), trace[19]["contracts"][g1]["status"], trace[19]["contracts"][g1]["termState"]),
       ({}, "active", ["revoked"]), name + ": the revocation takes effect in its acceptance commit (C1b S4)")
    eq(grants_of(at[5]), {}, name + ": T=5: no grant")
    fin = at[6]["contracts"]
    eq({c: (r["status"], r["reason"], r["activeTick"], r["endTick"], r["termState"]) for c, r in fin.items()},
       {g1: ("completed", None, "1", "5", ["revoked"]), g2_: ("completed", None, "1", "4", ["ended"]),
        g3: ("failed", NA, None, "3", ["open"])}, name + ": the three contracts (g1 ends at the next tick, T=5)")
    check(all("revoke" not in r for r in fin.values()), name + ": the contract row has no revoke column (C1b S4)")
    eq({o: at[6]["orders"][o] for o in ("o/5", "o/6", "o/8")},
       {"o/5": ("failed", "1", NA), "o/6": ("cancelled", "1", "CANCELLED"), "o/8": ("failed", "2", NA)},
       name + ": d1 fails at untilTick; d2 cancelled by its issuer; b1's third stage fails at T=5, the tick after "
       "the revocation")
    # b1 under work only: MOVE (8,4) at T=3, WORK the field (8,4) at T=4: y = yieldField 4 + toolBonus 2 = 6 of
    # the field's 20 (fieldCap 40 div 2, M1 S3.4, S5): A's grain 5 -> 11
    eq([(d["tick"], d["cause"]["stage"], [op["kind"] for op in d["ops"]]) for d in world.deltas
        if d["cause"]["orderId"] == "o/8"], [("3", "0", ["MOVE"]), ("4", "1", ["WORK"])],
       name + ": the labour plan runs under the work grant until the revocation")
    eq([at[T]["bal"][QA_]["grain"] for T in (3, 4)], [5, 11], name + ": A harvests 6 grain for pB's plan")
    eq([at[T]["pos"][QA_] for T in (1, 2, 3, 4, 5, 6)], [(8, 5), (8, 5), (8, 4), (8, 4), (8, 4), (8, 4)],
       name + ": pB moved A once and worked it once")
    eq([at[T]["pos"][QC_] for T in (1, 2, 3, 4)], [(8, 5), (8, 6), (8, 6), (8, 6)], name + ": pD moved C once")
    # C1b S5: the order items, with actor; the delegate's own bodies get one with its key
    ex = golden["final"]["exp"]

    def orders_of(a):
        return [(int(it["tick"]), it["actor"], it["orderKey"], it["status"], it["reason"], it["pc"], it["attention"])
                for it in ex.get(a, []) if it["kind"] == "order"]
    eq(orders_of(QA_), [(5, QA_, None, "failed", NA, "2", "wake")], name + ": A's item for pB's order: orderKey null")
    eq(orders_of(QB_), [(5, QA_, "b1", "failed", NA, "2", "wake")],
       name + ": pB's body B is told of b1, with actor A and pB's key (C1b S5.2)")
    eq(orders_of(QC_), [(2, QC_, None, "cancelled", "CANCELLED", "1", "wake"), (4, QC_, None, "failed", NA, "1", "wake")],
       name + ": C's items for pD's orders")
    eq(orders_of(QD_), [(2, QC_, "d2", "cancelled", "CANCELLED", "1", "wake"), (4, QC_, "d1", "failed", NA, "1", "wake")],
       name + ": pD's body D is told of d2 and d1, with actor C")
    check(all(not it["routine"] for a in (QB_, QD_) for it in ex[a] if it["kind"] == "order"),
          name + ": the delegate's items have routine false")
    eq(citems(golden, QA_), [(0, g1, "accepted", None, QB_), (1, g1, "activated", None, None),
                             (2, g1, "granted", "0", None),
                             (2, g3, "offered", None, {"proposer": QB_, "parties": [QA_, QB_], "acceptBy": "9",
                                                       "terms": [{"kind": "grant", "from": QA_, "to": QB_,
                                                                  "ops": ["work"], "after": "0", "until": "5"}]}),
                             (2, g3, "accepted", None, QA_), (3, g3, "failed", None, NA),
                             (4, g1, "revoked", "0", None), (5, g1, "completed", None, None)], name + ": A's items")
    eq([i[:4] for i in citems(golden, QB_)],
       [(0, g1, "offered", None), (0, g1, "accepted", None), (1, g1, "activated", None), (2, g1, "granted", "0"),
        (2, g3, "accepted", None), (3, g3, "failed", None), (4, g1, "revoked", "0"), (5, g1, "completed", None)],
       name + ": B's items: revoked at the acceptance tick 4, completed at 5")
    eq([i[:4] for i in citems(golden, QC_)],
       [(0, g2_, "accepted", None), (1, g2_, "activated", None), (1, g2_, "granted", "0"), (4, g2_, "ended", "0"),
        (4, g2_, "completed", None)], name + ": C's items")
    # C1 S5.3 a.2.3: every activation makes the escrow (here holding nothing); g closes it; g3 failed: none
    order2 = sorted([g1, g2_], key=lambda x: x.encode())
    eq([(d["tick"], d["cause"]["jobId"], sorted((c["table"], c["before"] is None) for c in d["changes"]))
        for d in world.deltas if d["cause"]["jobId"].startswith("sys/contract/")],
       [("1", "sys/contract/" + c, [("actor", True)] + [("balance", True)] * 5) for c in order2]
       + [("4", "sys/contract/" + g2_, [("actor", False)]), ("5", "sys/contract/" + g1, [("actor", False)])],
       name + ": grants alone: the escrow is made at activation and closed at the end; the revocation makes no delta")


def check_g2_contract_collateral():
    name = "g2-contract-collateral"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    l1, l2 = cid_hand("pA", "l1"), cid_hand("pC", "l2")
    e1, e2 = "k/" + l1[2:], "k/" + l2[2:]
    eq(codes_of(trace), [ACC, ACC, ACC, ACC, TICKED, ACC] + [TICKED] * 5, name + ": codes")
    at = ticks_of(trace)
    # T=1: deposits (lender coin 6, borrower grain 3), the pay after 0 (coin 6 to the borrower); the pay on
    # breach waits (onBreach is not a dated pay).  T=2 (B's fulfil): coin 7 delivered, A paid 7 (FIFO: A's lot 0,
    # then B's 7), the pay on breach void, B's 3 grain refunded.  T=5 = 1 + within 4: D breached, the pay on
    # delivery void, the pay on breach takes D's 3 grain to C; nothing left to refund.
    eq(bal_of(at[1], (QA_, QB_, QC_, QD_, e1, e2)),
       {QA_: (4, 5), QB_: (16, 2), QC_: (4, 5), QD_: (16, 2), e1: (0, 3), e2: (0, 3)}, name + ": T=1, (coin, grain)")
    eq(bal_of(at[2], (QA_, QB_, e1)), {QA_: (11, 5), QB_: (9, 5), e1: (0, 0)}, name + ": T=2, repaid: the collateral back")
    eq(bal_of(at[4], (QC_, QD_, e2)), {QC_: (4, 5), QD_: (16, 2), e2: (0, 3)}, name + ": T=4, still within the term")
    eq(bal_of(at[5], (QC_, QD_, e2)), {QC_: (4, 8), QD_: (16, 2), e2: (0, 0)},
       name + ": T=5, breached: the collateral is forfeited to the lender")
    r1, r2 = at[6]["contracts"][l1], at[6]["contracts"][l2]
    eq((r1["status"], r1["reason"], r1["endTick"], r1["termState"]),
       ("completed", None, "2", ["done", "paid", "done", "delivered", "paid", "void"]), name + ": l1")
    eq((r2["status"], r2["reason"], r2["endTick"], r2["termState"]),
       ("completed", "BREACHED", "5", ["done", "paid", "done", "breached", "void", "paid"]), name + ": l2")
    eq(at[1]["contracts"][l1]["termState"], ["done", "paid", "done", "open", "open", "open"],
       name + ": T=1: the pay on breach is not paid at activation")
    p6 = {"to": QB_, "resource": "coin", "qty": "6"}
    eq(citems(golden, QA_), [(0, l1, "accepted", None, QB_), (1, l1, "activated", None, None), (1, l1, "paid", "1", p6),
                             (2, l1, "delivered", "3", None),
                             (2, l1, "paid", "4", {"to": QA_, "resource": "coin", "qty": "7"}),
                             (2, l1, "void", "5", None), (2, l1, "completed", None, None)], name + ": A's items")
    eq(citems(golden, QB_)[5:], [(2, l1, "paid", "4", {"to": QA_, "resource": "coin", "qty": "7"}),
                                 (2, l1, "void", "5", None),
                                 (2, l1, "refunded", None, {"resource": "grain", "qty": "3"}),
                                 (2, l1, "completed", None, None)], name + ": B's items: the collateral refunded")
    q6 = {"to": QD_, "resource": "coin", "qty": "6"}
    eq(citems(golden, QC_), [(0, l2, "accepted", None, QD_), (1, l2, "activated", None, None), (1, l2, "paid", "1", q6),
                             (5, l2, "breached", "3", None), (5, l2, "void", "4", None),
                             (5, l2, "paid", "5", {"to": QC_, "resource": "grain", "qty": "3"}),
                             (5, l2, "completed", None, "BREACHED")], name + ": C's items: the collateral paid on breach")
    eq([i[:4] for i in citems(golden, QD_)],
       [(0, l2, "offered", None), (0, l2, "accepted", None), (1, l2, "activated", None), (1, l2, "paid", "1"),
        (5, l2, "breached", "3"), (5, l2, "void", "4"), (5, l2, "paid", "5"), (5, l2, "completed", None)],
       name + ": D's items: no refund")


def check_g2_contract_offer_attention():
    name = "g2-contract-offer-attention"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    o1 = cid_hand("pA", "o1")
    eq(codes_of(trace), [ACC, ACC, ACC, ACC, TICKED, TICKED], name + ": codes")
    lv = {a: [(it["event"], int(it["tick"]), it["attention"]) for it in golden["final"]["exp"].get(a, [])
              if it["kind"] == "contract"] for a in (QA_, QB_, QC_, QD_)}
    # attention.contract: A notify, B low, C wake, D notify.  offered one level up (C1b S6); the rest as set
    eq(lv, {QA_: [("accepted", 0, "notify"), ("expired", 2, "notify")],
            QB_: [("offered", 0, "notify"), ("accepted", 0, "low"), ("expired", 2, "low")],
            QC_: [("offered", 0, "wake"), ("accepted", 0, "wake"), ("expired", 2, "wake")],
            QD_: [("offered", 0, "wake"), ("accepted", 0, "notify"), ("expired", 2, "notify")]},
       name + ": offered low -> notify, notify -> wake, wake -> wake; accepted and expired at attention.contract")
    eq(at_status(trace, o1), "expired", name + ": o1 expires at T=2 > acceptBy 1")


def at_status(trace, cid):
    return trace[-1]["contracts"][cid]["status"]


def check_g2_contract_cancel():
    name = "g2-contract-cancel"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    k1 = cid_hand("pA", "k1")
    e1 = "k/" + k1[2:]
    eq(codes_of(trace), [ACC, ACC, TICKED, ACC, ACC, TICKED, ACC, ACC, TICKED, TICKED], name + ": codes")
    eq(trace[7]["contracts"][k1]["fulfil"], ["2"], name + ": B's fulfil of the delivery of 2 is pending at the cancel")
    at = ticks_of(trace)
    eq([bal_of(at[T], (QA_, QB_, e1)) for T in (1, 2, 3, 4)],
       [{QA_: (12, 1), QB_: (7, 8), e1: (1, 1)}, {QA_: (12, 1), QB_: (7, 7), e1: (1, 2)},
        {QA_: (12, 2), QB_: (8, 8), e1: (0, 0)}, {QA_: (12, 2), QB_: (8, 8), e1: (0, 0)}],
       name + ": (coin, grain) after T=1 .. 4")
    eq(at[1]["contracts"][k1]["lots"], [lot("0", QA_, "grain", "1"), lot("5", QA_, "coin", "0"), lot("6", QB_, "coin", "1")],
       name + ": FIFO: grain 3 of A's 4; coin 4 = A's 2, then 2 of B's 3")
    eq(at[2]["contracts"][k1]["lots"][3:], [lot("1", QB_, "grain", "1")], name + ": B's delivery is the last lot")
    eq((at[2]["contracts"][k1]["termState"], at[2]["contracts"][k1]["withdraw"]),
       (["done", "delivered", "open", "paid", "void", "done", "done", "paid"], [QA_]),
       name + ": the pay of 4 on that delivery finds 2 and is void; A's withdrawal alone changes nothing")
    r = at[3]["contracts"][k1]
    eq((r["status"], r["reason"], r["endTick"], r["termState"], [x["qty"] for x in r["lots"]], r["withdraw"],
        r["fulfil"], "revoke" in r),
       ("cancelled", None, "3", ["done", "delivered", "void", "paid", "void", "done", "done", "paid"],
        ["0", "0", "0", "0"], [QA_, QB_], [], False),
       name + ": the mutual cancel at T=3: the pending delivery is void, not delivered; fulfil cleared (C1 S12)")
    eq(citems(golden, QA_)[4:], [(2, k1, "delivered", "1", None), (2, k1, "void", "4", None),
                                 (3, k1, "void", "2", None),
                                 (3, k1, "refunded", None, {"resource": "grain", "qty": "1"}),
                                 (3, k1, "cancelled", None, None)], name + ": A's items from T=2")
    eq(citems(golden, QB_)[5:], [(2, k1, "delivered", "1", None), (2, k1, "void", "4", None),
                                 (3, k1, "void", "2", None),
                                 (3, k1, "refunded", None, {"resource": "coin", "qty": "1"}),
                                 (3, k1, "refunded", None, {"resource": "grain", "qty": "1"}),
                                 (3, k1, "cancelled", None, None)], name + ": B's items: one refund per resource, lot order")
    eq([i[2:4] for i in citems(golden, QA_)[:4]], [("accepted", None), ("activated", None), ("paid", "3"), ("paid", "7")],
       name + ": A's items at t=0 and T=1")


def check_g2_contract_limits():
    name = "g2-contract-limits"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    k1, k2, k3, k4 = cid_hand("pA", "k1"), cid_hand("pA", "k2"), cid_hand("pA", "k3"), cid_hand("pC", "k4")
    kb1, kb2 = cid_hand("pB", "kb1"), cid_hand("pB", "kb2")
    # C1 S12 live count.  t=0: pA's k1, k2 (accepted by A) make 2: k3 BUSY; pB's acceptance of k1 is allowed
    # (named only: 0).  t=1 (k1 completed): pA k2 + k3 = 2; pB kb1 + kb2 = 2: a4 BUSY; pC is named in k2 and kb1
    # but counts 0: k4 accepted; pA (named in kb2, not counted) is at 2: a5 BUSY.
    # 25 structural refusals: e1 .. e20, then C1b: onDelivery and onBreach both set, onBreach with after 1,
    # onBreach naming a deposit, ops [work, command] out of byte order, a pay without onBreach (C1b S9)
    eq(codes_of(trace), [INV] * 25 + [NA, NA, ACC, ACC, BUSY, NA, NA, ACC, DUP, REUSED, NA, NA, TICKED,
                                      ACC, NA, ACC, ACC, BUSY, ACC, BUSY, TICKED, TICKED, TICKED], name + ": codes")
    eq([trace[i]["result"]["retryAfterTick"] for i in (29, 42, 44)], ["1", "2", "2"],
       name + ": BUSY retries at E (an offer, then two acceptances)")
    fin = trace[-1]["contracts"]
    eq({c: (r["status"], r["endTick"], r["accepted"]) for c, r in fin.items()},
       {k1: ("completed", "1", [QA_, QB_]), k2: ("expired", "3", [QA_]), k3: ("offered", None, [QA_]),
        kb1: ("offered", None, [QB_]), kb2: ("offered", None, [QB_]), k4: ("offered", None, [QC_])},
       name + ": the six contracts")
    eq({p: world.live_contracts(p) for p in ("pA", "pB", "pC")}, {"pA": 1, "pB": 2, "pC": 1},
       name + ": live counts at the end (k2 expired): pA k3; pB kb1, kb2; pC k4 (C1 S12)")
    eq(bal_of(trace[-1], (QA_, QB_), ("grain",)), {QA_: (4,), QB_: (6,)}, name + ": k1 moved one grain")


# ==========================================================================================
# Phase 3 M2 (phase3-rules-m2.md S10): organisations, expectations derived by hand
# ==========================================================================================
def oid_hand(pid, key):
    """C2 S4.1, typed out: "g/" + the first 24 hex digits of sha256(["org-id",[p,key]])."""
    return "g/" + sha(b'["org-id",["' + pid.encode() + b'","' + key.encode() + b'"]]')[:24]


def qid_hand(pid, key):
    return "q/" + sha(b'["proposal-id",["' + pid.encode() + b'","' + key.encode() + b'"]]')[:24]


def oitems(golden, a):
    """a's org items as (tick, event, proposal, detail, attention), in seq order."""
    return [(int(it["tick"]), it["event"], it["proposal"], it["detail"], it["attention"])
            for it in golden["final"]["exp"].get(a, []) if it["kind"] == "org"]


def b64_of(text):
    import base64
    return base64.b64encode(text.encode()).decode()


def org_row(oid, name, founder, charter, head, members, **kw):
    row = {"orgId": oid, "nameB64": b64_of(name), "founder": founder, "status": "active",
           "charter": {"decision": charter[0], "votingTicks": charter[1]}, "head": head,
           "members": [{"actor": a, "joinedTick": t} for a, t in members], "invited": [], "wages": [],
           "wageSeq": "0", "createdTick": "1", "endTick": None}
    row.update(kw)
    return row


def check_g2_org_found():
    name = "g2-org-found"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    G = oid_hand("pA", "f1")
    p1, p2, p3 = qid_hand("pA", "p1"), qid_hand("pA", "p2"), qid_hand("pA", "p3")
    M1 = "m/1"
    F2 = oid_hand("pC", "f2")
    # steps: 0 f1, 1 f2 (C), 2 C leaves f2, 3 incarnate, 4 T1, 5-7 p1..p3, 8 T2, 9 j1, 10 j2, 11 d1, 12 T3, 13 l1,
    # 14-17 T4..T7
    eq(codes_of(trace), [ACC, ACC, ACC, INCARNATED, TICKED, ACC, ACC, ACC, TICKED, ACC, ACC, ACC, TICKED, ACC] + [TICKED] * 4,
       name + ": codes")
    eq((trace[2]["orgs"][F2]["members"], trace[2]["orgs"][F2]["head"], trace[2]["orgs"][F2]["status"]), ([], None, "founding"),
       name + ": C left its founding org: no member, no head")
    eq((trace[4]["orgs"][F2]["status"], trace[4]["orgs"][F2]["endTick"], trace[4]["orgs"][F2]["createdTick"],
        world.state.get("actor", F2), trace[4]["bal"].get(F2)), ("dissolved", "1", None, None, None),
       name + ": T=1: its founder is no longer a member: dissolved, no actor, no treasury (C2 S12)")
    eq(trace[0]["orgs"][G], org_row(G, "Guild", QA_, ("head", "5"), QA_, [(QA_, "1")], status="founding",
                                    createdTick=None), name + ": t=0: founding, founder and head A, joinedTick E")
    eq(trace[4]["orgs"][G], org_row(G, "Guild", QA_, ("head", "5"), QA_, [(QA_, "1")]), name + ": T=1: active")
    eq(trace[4]["bal"][G], dict.fromkeys(RES5, 0), name + ": T=1: the treasury's five balance rows at 0")
    eq(world.state.get("actor", G), {"actorId": G, "capabilities": [], "kind": "org", "status": "active"},
       name + ": the organisation actor (C2 S4.2)")
    eq([(d["tick"], sorted((c["table"], c["before"] is None) for c in d["changes"])) for d in world.deltas
        if d["cause"]["jobId"].startswith("sys/org/")],
       [("1", [("actor", True)] + [("balance", True)] * 5)], name + ": the founding delta is the only org delta")
    eq({q: (r["status"], r["passedTick"], r["openedTick"], r["closeTick"], r["votes"]) for q, r in trace[7]["props"].items()},
       {q: ("passed", "2", "2", "7", {QA_: "yes"}) for q in (p1, p2, p3)},
       name + ": the head's own proposals pass at acceptance (passedTick E)")
    eq({q: r["status"] for q, r in trace[8]["props"].items()}, {q: "executed" for q in (p1, p2, p3)},
       name + ": T=2: executed")
    eq(trace[8]["orgs"][G]["invited"], sorted([QB_, M1, QC_], key=lambda x: x.encode()), name + ": invited, byte order")
    eq(trace[11]["orgs"][G], org_row(G, "Guild", QA_, ("head", "5"), QA_, [(QA_, "1"), (QB_, "3"), (M1, "3")]),
       name + ": B and m/1 joined (joinedTick E 3); C declined")
    eq(trace[13]["orgs"][G], org_row(G, "Guild", QA_, ("head", "5"), QB_, [(QB_, "3"), (M1, "3")]),
       name + ": A left: the head passes to the first remaining member, B")
    eq([trace[k]["orgs"][G]["members"] for k in (15, 16)], [[{"actor": QB_, "joinedTick": "3"}, {"actor": M1, "joinedTick": "3"}],
                                                          [{"actor": QB_, "joinedTick": "3"}]],
       name + ": T=5 m/1 still there; T=6 (its body's end 6) gone")
    eq(trace[-1]["orgs"][G], org_row(G, "Guild", QA_, ("head", "5"), QB_, [(QB_, "3")]), name + ": the final row")
    order = sorted([p1, p2, p3], key=lambda x: x.encode())
    ad = {p1: {"kind": "admit", "actor": QB_}, p2: {"kind": "admit", "actor": M1}, p3: {"kind": "admit", "actor": QC_}}
    inv = (2, "invited", None, {"nameB64": b64_of("Guild"), "charter": {"decision": "head", "votingTicks": "5"},
                                "members": [QA_]}, "wake")
    eq(oitems(golden, QA_), [(0, "founded", None, None, "notify")]
       + [x for p in (p1, p2, p3) for x in ((1, "proposed", p, ad[p], "notify"), (1, "passed", p, None, "notify"))]
       + [(2, "executed", p, None, "notify") for p in order]
       + [(2, "joined", None, {"actor": QB_}, "notify"), (2, "joined", None, {"actor": M1}, "notify"),
          (2, "declined", None, {"actor": QC_}, "notify"), (3, "left", None, {"actor": QA_, "reason": "LEFT"}, "notify")],
       name + ": A's items (head charter: proposed at attention.org)")
    eq(oitems(golden, QB_), [inv, (2, "joined", None, {"actor": QB_}, "notify"),
                             (2, "joined", None, {"actor": M1}, "notify"), (2, "declined", None, {"actor": QC_}, "notify"),
                             (3, "left", None, {"actor": QA_, "reason": "LEFT"}, "notify"),
                             (6, "left", None, {"actor": M1, "reason": "NO_BODY"}, "notify")],
       name + ": B's items (invited one level up)")
    eq(oitems(golden, M1), [inv, (2, "joined", None, {"actor": M1}, "notify"), (2, "declined", None, {"actor": QC_}, "notify"),
                            (3, "left", None, {"actor": QA_, "reason": "LEFT"}, "notify"),
                            (6, "left", None, {"actor": M1, "reason": "NO_BODY"}, "notify")],
       name + ": m/1's items: told of its own NO_BODY departure")
    eq(oitems(golden, QC_), [(0, "founded", None, None, "notify"), (0, "left", None, {"actor": QC_, "reason": "LEFT"}, "notify"),
                             inv], name + ": C: its own org (founded, left), then invited to Guild")


def check_g2_org_vote():
    name = "g2-org-vote"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    G = oid_hand("pA", "v")
    b1, c1, c2, b2 = qid_hand("pB", "b1"), qid_hand("pC", "c1"), qid_hand("pC", "c2"), qid_hand("pB", "b2")
    a1, d1 = qid_hand("pA", "a1"), qid_hand("pD", "d1")
    eq(codes_of(trace), [ACC, TICKED, ACC, ACC, ACC, TICKED, ACC, ACC, ACC, TICKED] + [ACC] * 7 + [TICKED] + [ACC] * 6
       + [TICKED] * 2 + [ACC] * 4 + [TICKED] * 2, name + ": codes")

    def ps(k, q):
        r = trace[k]["props"][q]
        return (r["status"], r["reason"], r["passedTick"], r["votes"])
    # head charter (t=3): the head decides
    eq([ps(10, b1), ps(11, b1)], [("open", None, None, {QB_: "yes"}), ("passed", None, "4", {QA_: "yes", QB_: "yes"})],
       name + ": b1 waits for the head; A's yes passes it at acceptance (passedTick E 4)")
    eq([ps(12, c1), ps(13, c1)], [("open", None, None, {QC_: "yes"}), ("rejected", "VOTED_DOWN", None, {QA_: "no", QC_: "yes"})],
       name + ": c1: the head's no rejects it (VOTED_DOWN)")
    eq(ps(15, c2), ("passed", None, "4", {QA_: "yes", QC_: "yes"}), name + ": c2 passes by the head's yes")
    eq((ps(16, b2), trace[16]["props"][b2]["closeTick"]), (("open", None, None, {QB_: "yes"}), "8"),
       name + ": b2 open (closeTick 4 + 4)")
    eq((trace[17]["orgs"][G]["charter"], ps(17, b2)[0], trace[17]["orgs"][G]["invited"],
        trace[17]["props"][b1]["status"], trace[17]["props"][c2]["status"]),
       ({"decision": "majority", "votingTicks": "3"}, "open", ["n/1/0"], "executed", "executed"),
       name + ": T=4: b1 and c2 executed; b2, judged under head before the change, still open")
    # majority from T=4: n = 4
    eq([ps(18, b2), ps(19, b2)], [("open", None, None, {QB_: "yes", QC_: "yes"}),
                                  ("passed", None, "5", {QB_: "yes", QC_: "yes", QD_: "yes"})],
       name + ": b2 under the new charter: 2 x 2 > 4 no; 2 x 3 > 4 passed (without the old head)")
    eq([ps(20, a1), ps(21, a1), ps(22, a1)],
       [("open", None, None, {QA_: "yes"}), ("open", None, None, {QA_: "yes", QB_: "no"}),
        ("rejected", "VOTED_DOWN", None, {QA_: "yes", QB_: "no", QC_: "no"})],
       name + ": a1: 2 x 1 >= 4 no; 2 x 2 >= 4: rejected before its closeTick")
    eq((ps(23, d1), trace[23]["props"][d1]["closeTick"]), (("open", None, None, {QD_: "yes"}), "8"),
       name + ": d1 open, closeTick 5 + 3 (the new votingTicks)")
    eq((trace[24]["orgs"][G]["head"], trace[24]["props"][b2]["status"]), (QB_, "executed"), name + ": T=5: head := B")
    eq((trace[29]["orgs"][G]["members"], trace[29]["orgs"][G]["head"]), ([], None), name + ": t=6: everyone left")
    eq([trace[k]["props"][d1]["status"] for k in (25, 30, 31)], ["open", "open", "rejected"],
       name + ": d1: at T=7 with n = 0 nothing is rejected by votes (C2 S12); at T=8 >= closeTick")
    eq(trace[31]["props"][d1]["reason"], "EXPIRED", name + ": EXPIRED")
    eq(trace[-1]["orgs"][G], org_row(G, "Council", QA_, ("majority", "3"), None, [], invited=["n/1/0"]),
       name + ": the final row: no member, no head; still active (C2 S6.2)")
    acts = {b1: {"kind": "admit", "actor": "n/1/0"}, c1: {"kind": "charter", "decision": "majority", "votingTicks": "3"},
            c2: {"kind": "charter", "decision": "majority", "votingTicks": "3"}, b2: {"kind": "head", "actor": QB_},
            a1: {"kind": "charter", "decision": "head", "votingTicks": "4"}, d1: {"kind": "admit", "actor": "n/1/1"}}
    t4 = sorted([b1, c2], key=lambda x: x.encode())
    N = "notify"
    eq([x for x in oitems(golden, QD_) if x[0] >= 2],
       [(2, "invited", None, {"nameB64": b64_of("Council"), "charter": {"decision": "head", "votingTicks": "4"},
                              "members": [QA_]}, "wake"), (2, "joined", None, {"actor": QD_}, N),
        (3, "proposed", b1, acts[b1], N), (3, "voted", b1, {"actor": QA_, "vote": "yes"}, N), (3, "passed", b1, None, N),
        (3, "proposed", c1, acts[c1], N), (3, "voted", c1, {"actor": QA_, "vote": "no"}, N),
        (3, "rejected", c1, "VOTED_DOWN", N),
        (3, "proposed", c2, acts[c2], N), (3, "voted", c2, {"actor": QA_, "vote": "yes"}, N), (3, "passed", c2, None, N),
        (3, "proposed", b2, acts[b2], N)]
       + [(4, "executed", p, None, N) for p in t4]
       + [(4, "voted", b2, {"actor": QC_, "vote": "yes"}, N), (4, "voted", b2, {"actor": QD_, "vote": "yes"}, N),
          (4, "passed", b2, None, N), (4, "proposed", a1, acts[a1], "wake"),
          (4, "voted", a1, {"actor": QB_, "vote": "no"}, N), (4, "voted", a1, {"actor": QC_, "vote": "no"}, N),
          (4, "rejected", a1, "VOTED_DOWN", N), (4, "proposed", d1, acts[d1], N),
          (5, "executed", b2, None, N)]
       + [(6, "left", None, {"actor": x, "reason": "LEFT"}, N) for x in (QA_, QB_, QC_, QD_)],
       name + ": D's items from t=2 (proposed one level up under majority, but not its own d1); nobody is left to "
       "be told of d1's expiry")
    eq([(x[1], x[2], x[4]) for x in oitems(golden, QA_) if x[1] == "proposed" and x[0] == 4],
       [("proposed", a1, N), ("proposed", d1, "wake")], name + ": A: its own a1 at notify, D's d1 at wake")
    ch_ = {"decision": "head", "votingTicks": "4"} if t4[0] == b1 else {"decision": "majority", "votingTicks": "3"}
    eq([x for x in oitems(golden, "n/1/0")], [(4, "invited", None, {"nameB64": b64_of("Council"), "charter": ch_,
                                                                     "members": [QA_, QB_, QC_, QD_]}, "wake")],
       name + ": n/1/0 invited (T=4) with the charter in force at b1's execution ((passedTick, proposalId) order)")


def check_g2_org_treasury():
    name = "g2-org-treasury"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    G = oid_hand("pA", "t")
    y1, y2, y3 = qid_hand("pA", "y1"), qid_hand("pA", "y2"), qid_hand("pA", "y3")
    w1, z1 = qid_hand("pB", "w1"), qid_hand("pA", "z1")
    y4, y5, y6 = qid_hand("pA", "y4"), qid_hand("pA", "y5"), qid_hand("pA", "y6")
    eq(codes_of(trace), [ACC, TICKED, ACC, ACC, TICKED] + [ACC] * 5 + [TICKED] + [ACC] * 3 + [TICKED] * 3
       + [ACC, TICKED, ACC, TICKED, ACC, TICKED, TICKED] + [ACC, ACC, TICKED, TICKED], name + ": codes")
    at = ticks_of(trace)
    eq([(T, at[T]["bal"][G]["coin"], at[T]["bal"][G]["grain"]) for T in range(3, 12)],
       [(3, 13, 2), (4, 9, 2), (5, 9, 2), (6, 4, 2), (7, 4, 2), (8, 4, 2), (9, 4, 2), (10, 4, 2), (11, 0, 0)],
       name + ": the treasury: TRANSFERs in (7 + 6 coin, 2 grain from the non-member D), pay 4, wage 5 once, shared out")
    eq({q: (at[4]["props"][q]["status"], at[4]["props"][q]["reason"]) for q in (y1, y2, y3)},
       {y1: ("executed", None), y2: ("failed", INS), y3: ("executed", None)}, name + ": T=4: pay, INSUFFICIENT, wage")
    wage = {"wageId": "0", "to": QD_, "resource": "coin", "qty": "5", "everyTicks": "2", "nextTick": "6", "untilTick": "9"}
    w1_ = {"wageId": "1", "to": QD_, "resource": "coin", "qty": "1", "everyTicks": "10", "nextTick": "17", "untilTick": "20"}
    w2_ = {"wageId": "2", "to": QB_, "resource": "coin", "qty": "1", "everyTicks": "10", "nextTick": "19", "untilTick": "30"}
    eq([(at[T]["orgs"][G]["wages"], at[T]["orgs"][G]["wageSeq"]) for T in (4, 6, 7, 8, 9, 10)],
       [([wage], "1"), ([dict(wage, nextTick="8")], "1"), ([dict(wage, nextTick="8"), w1_], "2"),
        ([dict(wage, nextTick="10")], "2"), ([dict(wage, nextTick="10"), w2_], "3"), ([w2_], "3")],
       name + ": wageId 0, nextTick T + 2; paid at 6, unpaid at 8, ended at 10; wage 1 stopped at 8; the next wage "
       "is wageId 2, not 1 (wageSeq, C2 S12)")
    eq({q: at[9]["props"][q]["status"] for q in (y4, y5, y6)}, {q: "executed" for q in (y4, y5, y6)},
       name + ": the wage, its stop and the next wage executed")
    eq((at[11]["props"][w1]["status"], at[11]["props"][w1]["reason"], at[11]["props"][z1]["status"]),
       ("rejected", "DISSOLVED", "executed"), name + ": T=11: dissolved; the open proposal rejected")
    eq((at[11]["orgs"][G]["status"], at[11]["orgs"][G]["endTick"], world.state.get("actor", G)["status"]),
       ("dissolved", "11", "dissolved"), name + ": the row and the actor dissolved")
    eq(bal_of(at[11], (QA_, QB_, QC_, QD_)), {QA_: (5, 6), QB_: (5, 6), QC_: (15, 5), QD_: (15, 3)},
       name + ": A 10 - 7 + 2, grain 5 + 1; B 10 - 6 + 1, grain + 1; C 10 + 4 + 1; D 10 + 5, grain 5 - 2")
    wd = {"wageId": "0", "to": QD_, "resource": "coin", "qty": "5"}
    for a in (QA_, QB_, QC_, QD_):
        eq([x[:4] for x in oitems(golden, a) if x[1].startswith("wage")],
           [(6, "wagePaid", None, wd), (8, "wageUnpaid", None, wd), (10, "wageEnded", None, wd)],
           name + ": %s told of the wage (members and the recipient)" % a)
    eq([x[:4] for x in oitems(golden, QA_) if x[0] == 11],
       [(11, "dissolved", None, {"coin": "2", "grain": "1"}), (11, "rejected", w1, "DISSOLVED"), (11, "executed", z1, None)],
       name + ": A at T=11: coin 4 div 3 = 1 + the remainder 1, grain 0 + 1")
    eq([[x[3] for x in oitems(golden, a) if x[1] == "dissolved"] for a in (QB_, QC_)],
       [[{"coin": "1", "grain": "1"}], [{"coin": "1"}]], name + ": B coin 1, grain 1 (the second remainder); C coin 1")
    eq([(d["tick"], d["cause"]["jobId"]) for d in world.deltas if d["cause"]["jobId"].startswith("sys/org/")],
       [(T, "sys/org/" + G) for T in ("1", "4", "6", "11")], name + ": org deltas at T=1, 4, 6, 11 (unpaid and ended move nothing)")
    d11 = [d for d in world.deltas if d["cause"]["jobId"] == "sys/org/" + G and d["tick"] == "11"][0]
    eq(sorted((c["table"], jcs(c["key"]), c["after"].get("qty", c["after"].get("status"))) for c in d11["changes"]),
       sorted([("actor", jcs(G), "dissolved"), ("balance", jcs([G, "coin"]), "0"), ("balance", jcs([G, "grain"]), "0"),
               ("balance", jcs([QA_, "coin"]), "5"), ("balance", jcs([QA_, "grain"]), "6"), ("balance", jcs([QB_, "coin"]), "5"),
               ("balance", jcs([QB_, "grain"]), "6"), ("balance", jcs([QC_, "coin"]), "15")]),
       name + ": the dissolution delta")


def check_g2_org_contract():
    name = "g2-org-contract"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    G = oid_hand("pA", "k")
    o1, f1, o2, w2, a3 = (qid_hand("pA", k) for k in ("o1", "f1", "o2", "w2", "a3"))
    O1 = "c/" + sha(b'["contract-id",' + jcs([G, o1]) + b']')[:24]
    O2 = "c/" + sha(b'["contract-id",' + jcs([G, o2]) + b']')[:24]
    KD = cid_hand("pD", "kd")
    o3 = qid_hand("pB", "o3")
    # steps: 0 found, 1 T1, 2 i1, 3 ta, 4 T2, 5 jb, 6 o3 (B), 7 o1, 8 T3, 9 ac, 10 A's yes on o3, 11 T4, 12 f1,
    # 13 o2, 14 pay to the escrow, 15 pay to s/0, 16 T5, 17 kd, 18 w2, 19 a3, 20-22 T6..T8
    eq(codes_of(trace), [ACC, TICKED, ACC, ACC, TICKED, ACC, ACC, ACC, TICKED, ACC, ACC, TICKED, ACC, ACC, NA, NA, TICKED,
                         ACC, ACC, ACC] + [TICKED] * 3,
       name + ": codes: a pay to an escrow or to a settlement is NOT_AVAILABLE at proposal (C2 S12)")
    r3 = at_props = ticks_of(trace)[4]["props"][o3]
    eq((r3["status"], r3["reason"], r3["passedTick"], r3["votes"]), ("failed", NA, "4", {QA_: "yes", QB_: "yes"}),
       name + ": o3 (acceptBy 3) passed at t=3, executed at T=4 > acceptBy: failed (C2 S12)")
    check(all(c_["proposer"] != G or c_["contractId"] in (O1, O2) for c_ in ticks_of(trace)[8]["contracts"].values()),
          name + ": no contract from o3")
    at = ticks_of(trace)
    eq([(T, at[T]["bal"][G]["coin"], at[T]["bal"][G]["grain"]) for T in range(2, 9)],
       [(2, 6, 0), (3, 6, 0), (4, 2, 3), (5, 2, 3), (6, 0, 3), (7, 1, 3), (8, 1, 3)],
       name + ": the treasury deposits 4 and receives 3 grain (T=4), delivers 2 (T=6), receives kd's 1 coin (T=7)")
    eq([bal_of(at[T], (QC_, QD_)) for T in (4, 6, 7)],
       [{QC_: (14, 2), QD_: (10, 5)}, {QC_: (16, 2), QD_: (10, 5)}, {QC_: (16, 2), QD_: (9, 5)}], name + ": C and D")
    t1 = [{"kind": "deposit", "party": G, "resource": "coin", "qty": "4"},
          {"kind": "deposit", "party": QC_, "resource": "grain", "qty": "3"},
          {"kind": "pay", "to": QC_, "resource": "coin", "qty": "4", "after": "0", "onDelivery": None, "onBreach": None},
          {"kind": "pay", "to": G, "resource": "grain", "qty": "3", "after": "0", "onDelivery": None, "onBreach": None},
          {"kind": "deliver", "party": G, "resource": "coin", "qty": "2", "within": "6"},
          {"kind": "pay", "to": QC_, "resource": "coin", "qty": "2", "after": "0", "onDelivery": "4", "onBreach": None}]
    eq(at[3]["contracts"][O1], contract_row(O1, G, [G, QC_], "9", t1), name + ": T=3: offered by the org (C2 S8.1)")
    eq(trace[9]["contracts"][O1]["accepted"], [G, QC_], name + ": C accepts")
    r = at[4]["contracts"][O1]
    eq((r["status"], r["activeTick"], r["termState"], r["lots"]),
       ("active", "4", ["done", "done", "paid", "paid", "open", "open"], [lot("0", G, "coin", "0"), lot("1", QC_, "grain", "0")]),
       name + ": T=4: active; the treasury's coin 4 paid to C, C's grain 3 to the treasury")
    eq(at[5]["contracts"][O1]["fulfil"], ["4"], name + ": T=5: the org's fulfil")
    r = at[6]["contracts"][O1]
    eq((r["status"], r["endTick"], r["termState"]), ("completed", "6", ["done", "done", "paid", "paid", "delivered", "paid"]),
       name + ": T=6: delivered from the treasury, C paid 2, completed")
    eq([(at[T]["contracts"][O2]["status"], at[T]["contracts"][O2]["withdraw"]) for T in (5, 6, 7)],
       [("offered", []), ("offered", [G]), ("withdrawn", [G])], name + ": o2: offered, withdrawn by the org")
    eq([(tr["contracts"][KD]["status"], tr["contracts"][KD]["accepted"]) for tr in (trace[17], at[6], at[7])],
       [("offered", [QD_]), ("offered", [G, QD_]), ("completed", [G, QD_])], name + ": kd: accepted by the org, completed")
    eq({q: at[8]["props"][q]["status"] for q in (o1, f1, o2, w2, a3)}, {q: "executed" for q in (o1, f1, o2, w2, a3)},
       name + ": the five acts executed")
    t7 = sorted([O2, KD], key=lambda x: x.encode())
    n7 = {O2: [(7, O2, "withdrawn", None, None)],
          KD: [(7, KD, "activated", None, None), (7, KD, "paid", "1", {"to": G, "resource": "coin", "qty": "1"}),
               (7, KD, "completed", None, None)]}
    mine = [(3, O1, "accepted", None, QC_), (4, O1, "activated", None, None),
            (4, O1, "paid", "2", {"to": QC_, "resource": "coin", "qty": "4"}),
            (4, O1, "paid", "3", {"to": G, "resource": "grain", "qty": "3"}),
            (5, KD, "offered", None, {"proposer": QD_, "parties": [QD_, G], "acceptBy": "12",
                                      "terms": [{"kind": "deposit", "party": QD_, "resource": "coin", "qty": "1"},
                                                {"kind": "pay", "to": G, "resource": "coin", "qty": "1", "after": "0",
                                                 "onDelivery": None, "onBreach": None}]}),
            (6, O1, "delivered", "4", None), (6, O1, "paid", "5", {"to": QC_, "resource": "coin", "qty": "2"}),
            (6, O1, "completed", None, None), (6, KD, "accepted", None, G)] + [x for c in t7 for x in n7[c]]
    eq(citems(golden, QA_), mine, name + ": A gets the org's contract items (orgId in the party fields)")
    eq(citems(golden, QB_), mine, name + ": so does B, the other member")
    eq([it["attention"] for it in golden["final"]["exp"][QA_] if it["kind"] == "contract" and it["event"] == "offered"],
       ["wake"], name + ": offered one level up for a member too")
    eq([i[:3] for i in citems(golden, QC_)],
       [(3, O1, "offered"), (3, O1, "accepted"), (4, O1, "activated"), (4, O1, "paid"), (4, O1, "paid"),
        (6, O1, "delivered"), (6, O1, "paid"), (6, O1, "completed")], name + ": C's items")
    eq([i[:3] for i in citems(golden, QD_)], [(5, O2, "offered"), (6, KD, "accepted")]
       + [x[:3] for c in t7 for x in n7[c]], name + ": D's items")


def check_g2_org_limits():
    name = "g2-org-limits"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    F = [oid_hand("pA", "f%d" % k) for k in range(1, 5)]
    GB = oid_hand("pB", "gB")
    eq(codes_of(trace), [INV] * 13 + [ACC] * 4 + [BUSY, ACC, TICKED, ACC, ACC, ACC, NA, TICKED, ACC, ACC, BUSY, NA, NA,
                                                   TICKED] + [ACC] * 16 + [BUSY, NA, ACC, TICKED, ACC, ACC, TICKED, TICKED],
       name + ": codes: 13 structural refusals; the fifth founding BUSY (orgMaxPerPrincipal 4); a non-member's "
       "proposal NA; A's join BUSY; a decline without invitation NA; a grant to an org NA; the 17th proposal BUSY "
       "(orgMaxOpenProposals 16); a non-member's vote NA")
    eq([trace[k]["result"]["retryAfterTick"] for k in (17, 27, 47)], ["1", "3", "4"], name + ": BUSY retries at E")
    fin = trace[-1]
    eq((fin["orgs"][GB]["members"], fin["orgs"][GB]["invited"]),
       ([{"actor": QB_, "joinedTick": "1"}, {"actor": QC_, "joinedTick": "3"}, {"actor": QD_, "joinedTick": "3"},
         {"actor": QA_, "joinedTick": "5"}], []), name + ": A joins once f1 is dissolved (3 memberships)")
    eq(sorted(r["status"] for q, r in fin["props"].items() if r["org"] == GB and r["action"]["kind"] == "charter"),
       ["open"] * 16, name + ": the sixteen proposals still open (2 x 1 > 4 no)")
    eq((fin["orgs"][F[0]]["status"], fin["orgs"][F[0]]["endTick"], world.state.get("actor", F[0])["status"]),
       ("dissolved", "4", "dissolved"), name + ": f1 dissolved at T=4")
    tx = [r for k, r in world.control.rows("order") if r["issuer"] == ["pB", "tx"]][0]
    eq((tx["status"], tx["reason"], tx["resultTick"]), ("failed", NA, "5"),
       name + ": a TRANSFER into the dissolved organisation is NOT_AVAILABLE (C2 S4.2)")
    eq(world.live_memberships("pA"), 4, name + ": pA: f2, f3, f4, gB")


def adhoc_checks_c2():
    """C2 on direct calls: wageIds, orgMaxWages, stopWage, expel, a head-to-be who left, a pay into an escrow."""
    base = load_scenario(scenario_path("g2-org-treasury"))
    p_ = json.loads(json.dumps(base["params"]))
    p_["limits"]["maxAdmissionsPerPrincipalPerTick"] = "40"
    w = m.World(base["seed"], p_)
    G = oid_hand("pA", "g")

    def prop(key, action, who="pA", actor=QA_):
        return w.accept(who, {"schema": "org-propose-v1", "key": key, "actor": actor, "org": G, "action": action})["code"]
    eq(w.accept("pA", {"schema": "org-found-v1", "key": "g", "actor": QA_, "nameB64": b64_of("Ad"),
                       "charter": {"decision": "head", "votingTicks": "9"}})["code"], ACC, "C2 ad hoc: founded")
    w.tick()
    wage = {"kind": "wage", "to": QB_, "resource": "coin", "qty": "1", "everyTicks": "5", "untilTick": "30"}
    eq([prop("w%d" % k, wage) for k in range(16)] + [prop("w16", wage)], [ACC] * 16 + [BUSY],
       "C2 ad hoc: sixteen passed wage proposals fill orgMaxOpenProposals (open and passed count)")
    w.tick()
    org = w.control.get("org", G)
    eq([x["wageId"] for x in org["wages"]], [str(k) for k in range(16)], "C2 ad hoc: wageIds 0 .. 15")
    eq(prop("w16", wage), ACC, "C2 ad hoc: room again")
    eq(prop("s3", {"kind": "stopWage", "wageId": "3"}), ACC, "C2 ad hoc: stop wage 3")
    w.tick()
    q16 = w.control.get("proposal", qid_hand("pA", "w16"))
    org = w.control.get("org", G)
    eq((q16["status"], q16["reason"], len(org["wages"]), "3" in [x["wageId"] for x in org["wages"]]),
       ("failed", NA, 15, False) if qid_hand("pA", "w16").encode() < qid_hand("pA", "s3").encode()
       else ("executed", None, 16, False), "C2 ad hoc: the 17th wage fails at orgMaxWages unless the stop came first")
    eq(prop("w17", wage), ACC, "C2 ad hoc: one more wage")
    w.tick()
    ids = [int(x["wageId"]) for x in w.control.get("org", G)["wages"]]
    eq((max(ids), len(ids), 3 in ids, w.control.get("org", G)["wageSeq"]), (16, 16, False, "17"),
       "C2 ad hoc: the next wageId is the highest present + 1 (16 either way: w16 or w17 takes it)")
    # expel and a head who has gone
    eq(prop("ib", {"kind": "admit", "actor": QB_}), ACC, "C2 ad hoc: admit B")
    w.tick()
    eq(w.accept("pB", {"schema": "org-join-v1", "key": "j", "actor": QB_, "org": G})["code"], ACC, "C2 ad hoc: B joins")
    eq(prop("hb", {"kind": "head", "actor": QB_}), ACC, "C2 ad hoc: head := B, passed")
    eq(w.accept("pB", {"schema": "org-leave-v1", "key": "l", "actor": QB_, "org": G})["code"], ACC, "C2 ad hoc: B leaves")
    eq(prop("hc", {"kind": "head", "actor": QC_}), NA, "C2 ad hoc: head := a non-member is NOT_AVAILABLE at once")
    w.tick()
    q = w.control.get("proposal", qid_hand("pA", "hb"))
    eq((q["status"], q["reason"], w.control.get("org", G)["head"]), ("failed", NA, QA_),
       "C2 ad hoc: the head-to-be left before the execution: failed NOT_AVAILABLE (C2 S6.4)")
    eq(prop("ic", {"kind": "admit", "actor": QC_}), ACC, "C2 ad hoc: admit C")
    w.tick()
    w.accept("pC", {"schema": "org-join-v1", "key": "j", "actor": QC_, "org": G})
    eq(prop("xc", {"kind": "expel", "actor": QC_}), ACC, "C2 ad hoc: expel C")
    w.tick()
    eq(([x["actor"] for x in w.control.get("org", G)["members"]],
        [it["detail"] for (a_, s_), it in w.control.rows("exp") if a_ == QC_ and it["kind"] == "org"
         and it["event"] == "left"]), ([QA_], [{"actor": QC_, "reason": "EXPELLED"}]),
       "C2 ad hoc: expelled, and told so")
    # the founder's live memberships: a founding org counts (C2 S5.9)
    eq(w.live_memberships("pA"), 1, "C2 ad hoc: pA in one organisation")


def adhoc_checks_c1():
    """C1 S4.2 structure and C1 S2 limits on hand-made inputs, beside the scenarios."""
    lim = {"maxParties": 4, "maxTerms": 16, "maxTicks": 10, "maxLivePerPrincipal": 8}

    def ok(payload, E=5):
        try:
            return m.check_contract_envelope(payload, payload["schema"], lim, E)
        except m.DeclError:
            return None

    def con(terms, parties=("a", "b"), accept_by="7", actor="a"):
        return {"schema": "contract-v1", "key": "k", "actor": actor, "parties": list(parties), "acceptBy": accept_by,
                "terms": terms}

    dep = {"kind": "deposit", "party": "a", "resource": "coin", "qty": "2"}
    eq(ok(con([dep])), "contract", "a deposit alone is a contract")
    eq([ok(con([dep], accept_by=v)) for v in ("4", "5", "15", "16")], [None, "contract", "contract", None],
       "E <= acceptBy <= E + maxTicks")
    pay = {"kind": "pay", "to": "b", "resource": "coin", "qty": "2", "after": "10", "onDelivery": None, "onBreach": None}
    eq([ok(con([dep, dict(pay, after=v)])) for v in ("0", "10", "11")], ["contract", "contract", None], "0 <= after <= maxTicks")
    dl = {"kind": "deliver", "party": "b", "resource": "ore", "qty": "3", "within": "10"}
    po = {"kind": "pay", "to": "a", "resource": "ore", "qty": "3", "after": "0", "onDelivery": "0", "onBreach": None}
    eq(ok(con([dl, po])), "contract", "a pay on delivery uses the delivered resource")
    eq(ok(con([dl, dict(po, qty="4")])), None, "on delivery, no more than deposited + delivered")
    eq(ok(con([dl, dict(po, onDelivery="1")])), None, "onDelivery must name a deliver (not itself)")
    eq(ok(con([dl, dict(po, onDelivery="2")])), None, "onDelivery must be a term index")
    eq(ok(con([dl, dict(po, onDelivery="00")])), None, "onDelivery is an IntString (canonical)")
    gr = {"kind": "grant", "from": "a", "to": "b", "ops": ["cancel"], "after": "0", "until": "10"}
    eq([ok(con([dict(gr, ops=o)])) for o in (["cancel"], ["command"], ["cancel", "command"], ["cancel", "cancel"])],
       ["contract", "contract", "contract", None], "ops: a byte-ordered subset without duplicates")
    eq(ok(con([dict(gr, until="11")])), None, "until <= maxTicks")
    eq(ok(con([dict(gr, **{"from": "c"})])), None, "from is a party")
    eq(ok(con([dict(dep, extra="1")])), None, "a term has exactly its fields")
    eq(ok(con([dep], parties=("a", "b", "c", "d"))), "contract", "maxParties parties")
    eq(ok(con([dep], parties=("a", "b", "c", "d", "e"))), None, "beyond maxParties")
    eq(ok(con([dep] * 16)), "contract", "maxTerms terms")
    eq(ok({"schema": "accept-v1", "key": "k", "actor": "a", "contract": "c/x"}), "accept", "accept-v1")
    eq(ok({"schema": "fulfil-v1", "key": "k", "actor": "a", "contract": "c/x", "term": "-1"}), None, "term >= 0")
    eq(ok({"schema": "withdraw-v1", "key": "k", "actor": "a", "contract": "c/x", "term": "0"}), None, "no term field")
    # the contract id (C1 S3.1)
    eq(m.World.contract_id("pA", "x1"), cid_hand("pA", "x1"), "the contract id from hand-typed bytes")
    eq(len(cid_hand("pA", "x1")), 26, "c/ + 24 hex digits")
    # Parameters (C1 S2)
    base = load_scenario(scenario_path("g2-contract-exchange"))["params"]
    for field, v, good in (("maxParties", "1", False), ("maxParties", "16", True), ("maxParties", "17", False),
                           ("maxTerms", "0", False), ("maxTerms", "64", True), ("maxTerms", "65", False),
                           ("maxTicks", "0", False), ("maxLivePerPrincipal", "0", False)):
        p_ = json.loads(json.dumps(base))
        p_["contract"][field] = v
        try:
            m.World(ZERO, p_)
            got = True
        except m.GenesisError:
            got = False
        eq(got, good, "contract.%s = %s (C1 S2)" % (field, v))
    p_ = json.loads(json.dumps(base))
    del p_["contract"]
    try:
        m.World(ZERO, p_)
        check(False, "g2-params-v9 requires the contract block")
    except m.GenesisError:
        pass
    # C1 S5.3 a.2.1: a party whose body has ended by the activation tick: failed / NOT_AVAILABLE.  An incarnated
    # body (lifespanTicks 3, born at t=0: end 3) offers at t=0 (E 1 < 3); n/0/0 accepts at t=2 (E 3): at T=3
    # the proposer's T < end fails.  The same body cannot accept anything at t=2 (E 3 < end 3 fails, C1 S4.1).
    exch = load_scenario(scenario_path("g2-contract-exchange"))
    p_ = json.loads(json.dumps(exch["params"]))
    p_["population"]["start"] = "5"
    p_["muse"]["lifespanTicks"] = "3"
    w = m.World(exch["seed"], p_)
    eq(w.incarnate("pE", "s/0")["code"], INCARNATED, "C1 ad hoc: pE incarnates m/1 (end 3)")
    eq(w.state.get("body", "m/1")["end"], "3", "C1 ad hoc: m/1's body ends at 3")
    off = {"schema": "contract-v1", "key": "o1", "actor": "m/1", "parties": ["m/1", "n/0/0"], "acceptBy": "5",
           "terms": [{"kind": "deposit", "party": "n/0/0", "resource": "grain", "qty": "1"}]}
    eq(w.accept("pE", off)["code"], ACC, "C1 ad hoc: m/1 offers at t=0")
    w.tick()
    w.tick()
    c_ = cid_hand("pE", "o1")
    eq(w.accept("pE", {"schema": "withdraw-v1", "key": "w1", "actor": "m/1", "contract": c_})["code"], NA,
       "C1 ad hoc: at t=2 (E 3 = end) m/1 can no longer act (C1 S4.1 step 3)")
    eq(w.accept("pA", {"schema": "accept-v1", "key": "a1", "actor": "n/0/0", "contract": c_})["code"], ACC,
       "C1 ad hoc: n/0/0 accepts at t=2")
    w.tick()
    row = w.control.get("contract", c_)
    eq((row["status"], row["reason"], row["endTick"], w.state.get("actor", "k/" + c_[2:]),
        w.state.get("balance", ["n/0/0", "grain"])["qty"]), ("failed", NA, "3", None, "5"),
       "C1 ad hoc: activation at T=3 fails NOT_AVAILABLE (the proposer's body ended); nothing moves, no escrow")
    # C1 S12 (b): an active contract counts for every party's owner.  maxLivePerPrincipal 1: o1 (A, B) stays active
    # (a delivery within 9); at t=1 pB's own offer and pA's are BUSY, pC (named in nothing live) may offer.
    p_ = json.loads(json.dumps(exch["params"]))
    p_["contract"]["maxLivePerPrincipal"] = "1"
    w = m.World(exch["seed"], p_)
    o1 = {"schema": "contract-v1", "key": "o1", "actor": "n/0/0", "parties": ["n/0/0", "n/0/1"], "acceptBy": "5",
          "terms": [{"kind": "deposit", "party": "n/0/0", "resource": "coin", "qty": "1"},
                    {"kind": "deliver", "party": "n/0/1", "resource": "coin", "qty": "1", "within": "9"},
                    {"kind": "pay", "to": "n/0/0", "resource": "coin", "qty": "1", "after": "0", "onDelivery": "1",
                     "onBreach": None}]}
    eq([w.accept("pA", o1)["code"], w.accept("pB", {"schema": "accept-v1", "key": "a", "actor": "n/0/1",
                                                     "contract": cid_hand("pA", "o1")})["code"]], [ACC, ACC],
       "C1 ad hoc: B may accept while named only")
    w.tick()
    eq(w.control.get("contract", cid_hand("pA", "o1"))["status"], "active", "C1 ad hoc: o1 active")

    def small(key, actor, other):
        return {"schema": "contract-v1", "key": key, "actor": actor, "parties": [actor, other], "acceptBy": "5",
                "terms": [{"kind": "deposit", "party": actor, "resource": "coin", "qty": "1"}]}
    eq([w.accept("pB", small("o2", "n/0/1", "n/0/2"))["code"], w.accept("pA", small("o3", "n/0/0", "n/0/2"))["code"],
        w.accept("pC", small("o4", "n/0/2", "n/0/1"))["code"]], [BUSY, BUSY, ACC],
       "C1 ad hoc: o1 active counts for pA and pB (BUSY at 1); pC counts 0")
    # C1b S4: the revocation takes effect in its acceptance commit (the row goes, revoked, items at t); the mutual
    # cancel that follows finds the grant revoked
    w = m.World(exch["seed"], exch["params"])
    g_ = {"schema": "contract-v1", "key": "g", "actor": "n/0/0", "parties": ["n/0/0", "n/0/1"], "acceptBy": "5",
          "terms": [{"kind": "grant", "from": "n/0/0", "to": "n/0/1", "ops": ["command"], "after": "0", "until": "9"}]}
    gc = cid_hand("pA", "g")
    eq([w.accept("pA", g_)["code"], w.accept("pB", {"schema": "accept-v1", "key": "a", "actor": "n/0/1",
                                                     "contract": gc})["code"]], [ACC, ACC], "C1 ad hoc: a grant")
    w.tick()
    check(w.control.get("authority", ["pB", "n/0/0"]) is not None, "C1 ad hoc: granted at T=1")
    eq([w.accept("pA", {"schema": "revoke-v1", "key": "r", "actor": "n/0/0", "contract": gc, "term": "0"})["code"],
        w.accept("pA", {"schema": "withdraw-v1", "key": "w", "actor": "n/0/0", "contract": gc})["code"],
        w.accept("pB", {"schema": "withdraw-v1", "key": "w", "actor": "n/0/1", "contract": gc})["code"]],
       [ACC, ACC, ACC], "C1 ad hoc: a revoke and both withdrawals in one tick")
    eq((w.control.get("contract", gc)["termState"], w.control.get("authority", ["pB", "n/0/0"])), (["revoked"], None),
       "C1b ad hoc: revoked, and the authority row gone, at acceptance")
    w.tick()
    row = w.control.get("contract", gc)
    eq((row["status"], row["termState"], "revoke" in row, w.control.get("authority", ["pB", "n/0/0"])),
       ("cancelled", ["revoked"], False, None), "C1b ad hoc: then the mutual cancel; the grant stays revoked")
    # C1b S4: an open grant revoked before its after is never granted
    w = m.World(exch["seed"], exch["params"])
    go = dict(g_, key="go", terms=[dict(g_["terms"][0], after="3")])
    gco = cid_hand("pA", "go")
    eq([w.accept("pA", go)["code"], w.accept("pB", {"schema": "accept-v1", "key": "a", "actor": "n/0/1",
                                                     "contract": gco})["code"]], [ACC, ACC], "C1b ad hoc: a later grant")
    w.tick()
    eq(w.accept("pA", {"schema": "revoke-v1", "key": "r", "actor": "n/0/0", "contract": gco, "term": "0"})["code"],
       ACC, "C1b ad hoc: revoked while open")
    eq(w.accept("pA", {"schema": "revoke-v1", "key": "r2", "actor": "n/0/0", "contract": gco, "term": "0"})["code"],
       NA, "C1b ad hoc: a second revoke finds the term revoked: NOT_AVAILABLE")
    for _ in range(4):
        w.tick()
    row = w.control.get("contract", gco)
    eq((row["termState"], row["status"], w.control.get("authority", ["pB", "n/0/0"])), (["revoked"], "completed", None),
       "C1b ad hoc: never granted at activeTick + after; the contract ends at the next tick")
    # C1b S2: the labour plan and command_ok, typed against the text
    mv = {"kind": "MOVE", "toX": "1", "toY": "1"}
    lab = [{"after": "0", "ops": [mv, {"kind": "SAY", "textB64": "aGk="}]}, {"after": "1", "ops": [{"kind": "WORK", "site": "1,1"}]},
           {"after": "1", "ops": [{"kind": "CRAFT", "recipe": "tools"}]}]
    eq([m.is_labour_plan(lab)] + [m.is_labour_plan(lab + [{"after": "1", "ops": [op]}]) for op in (
        {"kind": "TRANSFER", "to": "x", "resource": "coin", "qty": "1"}, {"kind": "SELL", "resource": "ore", "qty": "1"},
        {"kind": "BUY", "resource": "ore", "qty": "1"})], [True, False, False, False],
       "C1b S2.1: MOVE, WORK, CRAFT, SAY only")
    row_ = {"ops": ["work"], "fromTick": "2", "untilTick": "5"}
    eq([m.command_ok(row_, lab, 1), m.command_ok(row_, lab, 2), m.command_ok(row_, lab, 5),
        m.command_ok(dict(row_, ops=["command", "work"]), lab + [{"after": "1", "ops": [
            {"kind": "SELL", "resource": "ore", "qty": "1"}]}], 3),
        m.command_ok(dict(row_, ops=["cancel"]), lab, 3)], [False, True, False, True, False],
       "C1b S2.2: work with a labour plan in [fromTick, untilTick); command and work acts as command; cancel alone no")
    # C1b S3.1 structure on hand-made terms
    dl_ = {"kind": "deliver", "party": "b", "resource": "ore", "qty": "3", "within": "10"}
    pb = {"kind": "pay", "to": "a", "resource": "ore", "qty": "3", "after": "0", "onDelivery": None, "onBreach": "0"}
    eq([ok(con([dl_, pb])), ok(con([dl_, dict(pb, onDelivery="0")])), ok(con([dl_, dict(pb, after="1")])),
        ok(con([dl_, {k: v for k, v in pb.items() if k != "onBreach"}])),
        ok(con([dict(dep, resource="ore", qty="3"), dict(pb, onBreach=None, to="b")])),
        ok(con([dict(dep, resource="ore", qty="2"), dl_, dict(pb, onBreach=None, to="b")]))],
       ["contract", None, None, None, "contract", None],
       "C1b S3.1: onBreach names a deliver, alone, with after 0; required; unconditional pays <= deposits")
    # C1 S12: TRANSFER into an escrow, typed against the op itself (an active and a closed escrow)
    work = w.state.copy()
    eq(w._apply_op(work, "n/0/0", {"kind": "TRANSFER", "to": "k/" + gc[2:], "resource": "coin", "qty": "1"}, 3), NA,
       "C1 ad hoc: TRANSFER to a (closed) escrow is NOT_AVAILABLE")
    eq(w._apply_op(work, "n/0/0", {"kind": "TRANSFER", "to": "n/0/1", "resource": "coin", "qty": "1"}, 3), None,
       "C1 ad hoc: the same TRANSFER to a person succeeds")
    # g1 does not know the envelopes (r2: unknown schema)
    g1w = m.World(ZERO, m.strict_parse(G1_PARAMS_CANON))
    eq(g1w.accept("pA", {"schema": "accept-v1", "key": "k", "actor": "A", "contract": "c/x"})["code"], INV,
       "g1 / r2: accept-v1 is an unknown schema")


def adhoc_checks_p4():
    """P4 S3 terms on hand-made views: the engine's calibration_terms against the text, typed out."""
    cs = load_scenario(scenario_path("g2-craftsell"))
    w = m.World(cs["seed"], cs["params"])
    keep = {r: int(v) for r, v in cs["params"]["keep"].items()}         # tools 1, coin 100

    def row(prices, depth):
        return {"prices": {r: str(v) for r, v in prices.items()}, "bidDepth": {r: str(v) for r, v in depth.items()},
                "askDepth": {r: "5" for r in TRADE4}, "x": "0", "y": "0", "seenAt": "0"}

    def own(tools=1, coin=100, wood=0, ore=0):
        return {"tools": tools, "coin": coin, "wood": wood, "ore": ore, "grain": 8}

    P0_ = {"grain": 2, "ore": 6, "tools": 30, "wood": 4}
    D1 = {"grain": 1, "ore": 1, "tools": 1, "wood": 1}

    def both(beliefs, o, label, want):
        got = w.calibration_terms({"beliefs": beliefs, "own": o})
        ind = terms_indep(cs["params"], beliefs, o, keep)
        eq({k: got[k] for k in want}, want, "P4 S3 (engine): " + label)
        eq({k: ind[k] for k in want}, want, "P4 S3 (text): " + label)

    # mt by settlementId bytes: "s/10" < "s/2" (numerically 2 < 10); both bid 27; bidDepth 1 at s/10
    b = {"s/2": row(P0_, dict(D1, tools=2)), "s/10": row(P0_, D1)}
    both(b, own(tools=2), "mt is s/10 by bytes; 2 - 1 = 1 is not < 1: K closed",
         {"mt": "s/10", "K": False, "M": 0, "S": 0})
    both(b, own(tools=1), "1 - 1 = 0 < 1: open; M = 27 - 6 - 5 = 16, S 320", {"K": True, "M": 16, "S": 320})
    both(b, own(tools=0), "no tool: closed", {"K": False, "M": 0, "S": 0})
    # signed: keep.tools above the holding
    w.keep = dict(w.keep, tools=3)
    k3 = dict(keep, tools=3)
    got = w.calibration_terms({"beliefs": b, "own": own(tools=1)})
    eq((got["K"], terms_indep(cs["params"], b, own(tools=1), k3)["K"]), (True, True),
       "P4 S3: tools - keep is signed (1 - 3 = -2 < 1)")
    w.keep = dict(w.keep, tools=1)
    # a market without depth does not count for bestBid or mt
    b = {"s/0": row(dict(P0_, tools=100), dict(D1, tools=0)), "s/1": row(P0_, D1)}
    both(b, own(), "bestBid skips bidDepth 0 (bid 90 at s/0); mt s/1",
         {"bestBid": {"wood": 3, "ore": 5, "tools": 27}, "mt": "s/1", "K": True, "M": 16})
    b = {"s/0": row(P0_, {"grain": 1, "ore": 0, "tools": 0, "wood": 0})}
    both(b, own(), "no tools depth anywhere: no mt, bestBid 0", {"bestBid": {"wood": 0, "ore": 0, "tools": 0},
                                                                   "mt": None, "K": False, "M": 0, "S": 0})
    # S = min(600, 20 M): M 889 -> 600; M 1 -> 20; M <= 0 -> 0 (K open)
    both({"s/0": row(dict(P0_, tools=1000), D1)}, own(), "S capped at 600", {"M": 889, "S": 600})
    both({"s/0": row(dict(P0_, tools=14), D1)}, own(), "M 12 - 6 - 5 = 1: S 20", {"M": 1, "S": 20})
    both({"s/0": row(dict(P0_, tools=13), D1)}, own(), "M 11 - 6 - 5 = 0: S 0 although K is open",
         {"K": True, "M": 0, "S": 0})
    # spendable = max(0, coin - keep.coin)
    both({}, own(coin=99), "spendable 0 under keep.coin", {"spendable": 0})
    both({}, own(coin=100), "spendable 0 at keep.coin", {"spendable": 0})
    both({}, own(coin=150), "spendable 50", {"spendable": 50})


def adhoc_checks_g2():
    base = load_scenario(scenario_path("g2-work"))

    def fresh(b=base):
        return m.World(b["seed"], b["params"])

    def run1(w, principal, actor, ops, key="q"):
        code = w.accept(principal, one_cmd(key, actor, ops))["code"]
        if code != ACC:
            return code
        return w.tick()["executed"][-1]

    MV82 = {"kind": "MOVE", "toX": "8", "toY": "2"}
    w = fresh()
    w.state.put("balance", ["n/0/0", "grain"],
                {"actorId": "n/0/0", "resource": "grain", "qty": str(m.INT64_MAX)})
    w.state.put("body", "n/0/0", dict(w.state.get("body", "n/0/0"), x="8", y="2"))       # stands on the field
    e = run1(w, "pA", "n/0/0", [{"kind": "WORK", "site": "8,2"}])
    eq((e["outcome"], e["reason"]), ("failed", NA), "WORK whose receiver addition overflows: NOT_AVAILABLE")
    w = fresh()
    for res, q in (("wood", "2"), ("ore", "1"), ("tools", str(m.INT64_MAX))):
        w.state.put("balance", ["n/0/0", res], {"actorId": "n/0/0", "resource": res, "qty": q})
    e = run1(w, "pA", "n/0/0", [{"kind": "CRAFT", "recipe": "tools"}])
    eq((e["outcome"], e["reason"]), ("failed", NA), "CRAFT whose tools addition overflows: NOT_AVAILABLE")
    g1 = m.World(ZERO, m.strict_parse(G1_PARAMS_CANON))
    for op in ({"kind": "WORK", "site": "0,0"}, {"kind": "SELL", "resource": "grain", "qty": "1"}):
        eq(g1.accept("pA", {"schema": "command-v1", "key": "w" + op["kind"], "actor": "A", "expiresTick": "9",
                            "plan": [{"after": "0", "ops": [op]}]})["code"],
           INV, op["kind"] + " is an unknown op under r2")
    eq(g1.switch_rules(RULES14)["code"], "UNSUPPORTED_VERSION", "a g1 world does not register r14")
    w = fresh()
    eq([w.switch_rules(d)["code"] for d in (RULES, RULES3, RULES4, ALIAS4, RULES5, ALIAS5, RULES6, ALIAS6, RULES7,
                                            ALIAS7, RULES8, ALIAS8, RULES9, ALIAS9, RULES10, ALIAS10, RULES11,
                                            ALIAS11, RULES12, ALIAS12, RULES13, ALIAS13, ALIAS14, RULES14)],
       ["UNSUPPORTED_VERSION"] * 22 + ["RULES_SWITCHED"] * 2,
       "a g2 v10 world registers the r14 family only (r3 .. r13 are gone)")
    w = fresh()
    eq(run1(w, "pA", "n/0/0", [{"kind": "TRANSFER", "to": "s/0", "resource": r, "qty": "1"}
                               for r in ("coin", "grain", "tools")])["outcome"], "ok",
       "TRANSFER coin, grain and tools to the org")
    eq(run1(w, "pA", "n/0/0", [{"kind": "TRANSFER", "to": "s/0", "resource": "gold", "qty": "1"}], "q2")["reason"],
       INS, "TRANSFER of a resource nobody holds: INSUFFICIENT (no row)")
    # M3 S5 order of the checks and the overflow rule, in the g2-market-basic world (A at the centre)
    mkt = load_scenario(scenario_path("g2-market-basic"))
    SELLg = {"kind": "SELL", "resource": "grain", "qty": "1"}
    BUYt = {"kind": "BUY", "resource": "tools", "qty": "1"}
    w = fresh(mkt)
    w.state.put("balance", ["n/0/0", "coin"], {"actorId": "n/0/0", "resource": "coin", "qty": str(m.INT64_MAX)})
    e = run1(w, "pA", "n/0/0", [SELLg])
    eq((e["outcome"], e["reason"]), ("failed", NA), "SELL whose coin addition overflows: NOT_AVAILABLE")
    w = fresh(mkt)
    w.state.put("balance", ["s/0", "grain"], {"actorId": "s/0", "resource": "grain", "qty": str(m.INT64_MAX)})
    e = run1(w, "pA", "n/0/0", [SELLg])
    eq((e["outcome"], e["reason"]), ("failed", MEMPTY),
       "SELL into a market far above twice its target: MARKET_EMPTY (M5 S4), before the overflow check")
    # M5 S4: the buy ceiling comes after the coin check; qty <= room passes, qty > room fails
    for stock, qty, want in ((79, 1, None), (79, 2, MEMPTY), (80, 1, MEMPTY), (85, 1, MEMPTY)):
        w = fresh(mkt)
        w.state.put("balance", ["s/0", "grain"], {"actorId": "s/0", "resource": "grain", "qty": str(stock)})
        e = run1(w, "pA", "n/0/0", [dict(SELLg, qty=str(qty))])
        eq(e["reason"], want, "SELL %d grain at stock %d (target 40, ceiling 80): %s" % (qty, stock, want))
    w = fresh(mkt)
    w.state.put("balance", ["s/0", "grain"], {"actorId": "s/0", "resource": "grain", "qty": "79"})
    w.state.put("balance", ["s/0", "coin"], {"actorId": "s/0", "resource": "coin", "qty": "1"})
    e = run1(w, "pA", "n/0/0", [dict(SELLg, qty="2")])
    eq(e["reason"], MEMPTY, "coin 1 < 2 x bid and qty 2 > room 1: one reason, MARKET_EMPTY")
    w = fresh(mkt)
    w.state.put("balance", ["n/0/0", "tools"], {"actorId": "n/0/0", "resource": "tools", "qty": str(m.INT64_MAX)})
    e = run1(w, "pA", "n/0/0", [BUYt])
    eq((e["outcome"], e["reason"]), ("failed", NA), "BUY whose tools addition overflows: NOT_AVAILABLE")
    w = fresh(mkt)
    w.state.put("balance", ["n/0/0", "coin"], {"actorId": "n/0/0", "resource": "coin", "qty": str(m.INT64_MAX)})
    w.state.put("balance", ["s/0", "tools"], {"actorId": "s/0", "resource": "tools", "qty": "0"})
    e = run1(w, "pA", "n/0/0", [BUYt])
    eq((e["outcome"], e["reason"]), ("failed", MEMPTY), "MARKET_EMPTY comes before the overflow check")
    w = fresh(mkt)
    w.state.put("balance", ["n/0/0", "grain"], {"actorId": "n/0/0", "resource": "grain", "qty": "0"})
    e = run1(w, "pA", "n/0/0", [MV82, SELLg])
    eq((e["outcome"], e["reason"]), ("failed", NA), "away from a centre: NOT_AVAILABLE before INSUFFICIENT")
    w = fresh(mkt)
    w.state.put("actor", "n/0/0", dict(w.state.get("actor", "n/0/0"), capabilities=["move", "transfer"]))
    e = run1(w, "pA", "n/0/0", [SELLg])
    eq((e["outcome"], e["reason"]), ("failed", NA), "an actor without trade: NOT_AVAILABLE")
    w = fresh(mkt)
    w.state.put("market", "s/0", {"settlementId": "s/0", "prices": {"grain": "2", "ore": "6", "tools": "11",
                                                                     "wood": "4"}})
    e = run1(w, "pA", "n/0/0", [BUYt, BUYt])
    eq((e["outcome"], w.state.get("balance", ["n/0/0", "coin"])["qty"]), ("ok", "28"),
       "BUY pays the market row's price at execution, the same for both ops of a stage (50 - 2 x 11)")
    # profile S6 / M2 S11: sys/ principal ids are reserved: INVALID_PARAMS, and NOT_AVAILABLE on
    # acceptance even with a (planted) authority row, in either generator
    mb = load_scenario(scenario_path("g2-mind-basic"))
    p = json.loads(json.dumps(mb["params"]))
    p["principals"] = {"sys/mind": ["n/0/0"]}
    try:
        m.World(mb["seed"], p)
        check(False, "a sys/ principal must be rejected")
    except m.GenesisError as e:
        eq(e.stage, "params", "a sys/ principal in g2 Parameters: INVALID_PARAMS stage params")
    w = m.World(mb["seed"], mb["params"])
    w.control.put("authority", ["sys/mind", "n/0/0"], {"principalId": "sys/mind", "actorId": "n/0/0",
                                                       "ops": ["cancel", "command"], "fromTick": "0",
                                                       "untilTick": None, "revision": "0"})
    eq(w.accept("sys/mind", one_cmd("q", "n/0/0", [MV82]))["code"], NA, "g2: acceptance from sys/mind")
    eq(w.accept("sys/mind", one_cmd("q", "n/0/0", [MV82, {"kind": "WORK", "site": "8"}]))["code"], INV,
       "g2: the structure check still comes first")
    g1w = m.World(ZERO, m.strict_parse(G1_PARAMS_CANON))
    g1w.control.put("authority", ["sys/x", "A"], {"principalId": "sys/x", "actorId": "A",
                                                  "ops": ["cancel", "command"], "fromTick": "0",
                                                  "untilTick": None, "revision": "0"})
    eq(g1w.accept("sys/x", {"schema": "command-v1", "key": "k", "actor": "A", "expiresTick": "9",
                            "plan": [{"after": "0", "ops": [{"kind": "TRANSFER", "to": "B", "resource": "grain",
                                                              "qty": "1"}]}]})["code"], NA,
       "g1: acceptance from sys/x is NOT_AVAILABLE")
    # M2 S6.7: truncation keeps every mind order inside the limits; rootBudget alone can cut too
    p = json.loads(json.dumps(mb["params"]))
    p["limits"]["rootBudget"] = "6"          # a two-stage plan has rootCost 7 + 2 = 9
    w = m.World(mb["seed"], p)
    w.tick()
    eq(w.control.get("order", "m/1/n/0/1")["plan"], [{"after": "0", "ops": [{"kind": "MOVE", "toX": "3", "toY": "2"}]}],
       "rootBudget 6: the plan [MOVE, WORK] (rootCost 9) is cut to [MOVE] (rootCost 4)")
    p = json.loads(json.dumps(mb["params"]))
    p["limits"]["mindBudget"] = "6"          # P2 S12: cost(0) <= min(tickBudget 128, mindBudget 6)
    w = m.World(mb["seed"], p)
    w.tick()
    eq(w.control.get("order", "m/1/n/0/1")["plan"], [{"after": "0", "ops": [{"kind": "MOVE", "toX": "3", "toY": "2"}]}],
       "mindBudget 6: [MOVE, WORK] (cost(0) 7) is cut to [MOVE] (4), so it never waits for ever (P2 S12)")
    w.tick()
    eq(w.control.get("order", "m/1/n/0/1")["status"], "completed", "mindBudget 6: the cut order runs at T=2")
    # M2 S11: a switch with only mind orders live succeeds and cancels them
    w = m.World(mb["seed"], mb["params"])
    w.tick()
    eq((w.switch_rules(ALIAS14)["code"], w.control.get("order", "m/1/n/0/1")["status"],
        w.control.get("job", "m/1/n/0/1/0")["status"], w.control.get("mind", "n/0/1")["thinkAt"]),
       ("RULES_SWITCHED", "cancelled", "cancelled", "2"), "switch: mind order and job cancelled, thinkAt 2")
    w.accept("pA", one_cmd("q", "n/0/0", [MV82]))
    eq(w.switch_rules(RULES14)["code"], "NOT_QUIESCENT", "a principal's live order still blocks the switch")
    # M3 S7.5 with M2 S11: a switch cancels the mind order that carries the cargo plan but leaves
    # the intent alone (only a think changes it)
    arb = load_scenario(scenario_path("g2-arbitrage"))
    w = m.World(arb["seed"], arb["params"])
    for st_ in expand(arb["steps"])[:14]:          # the accept and T=1..13
        if st_["op"] == "accept":
            w.accept(st_["as"], st_["payload"])
        else:
            w.tick()
    intent = {"resource": "wood", "from": "s/0", "to": "s/1", "untilTick": "25"}
    eq((w.control.get("mind", "n/0/1")["intent"], w.control.get("order", "m/13/n/0/1")["status"]),
       (intent, "pending"), "arbitrage T=13: the trade choice set the intent (13 + 2 + (1 + 1) x (1 + 4))")
    eq((w.switch_rules(ALIAS14)["code"], w.control.get("order", "m/13/n/0/1")["status"],
        w.control.get("mind", "n/0/1")), ("RULES_SWITCHED", "cancelled",
                                          {"actorId": "n/0/1", "thinkAt": "14", "intent": intent,
                                           "lastOrder": "m/13/n/0/1"}),
       "a switch cancels the order, sets thinkAt = tick + 1 and keeps the intent")
    # M3 S7.2: an NPC that does not think does not update its beliefs, even with the centre in view
    w = m.World(mb["seed"], mb["params"])
    w.tick()                                   # T=1: n/0/1 thinks (belief seenAt 1)
    w.tick()                                   # T=2: its order is live: no think
    eq(w.control.get("belief", ["n/0/1", "s/0"])["seenAt"], "1", "no think, no belief update (T=2)")
    # M4 S7 / S11: boards are control rows written by the daily job only; a world whose rumour
    # pairs are all unreachable or off-interval never has one; a board is never read by an NPC
    # whose window holds no centre of its host
    rum = load_scenario(scenario_path("g2-rumour"))
    w = m.World(rum["seed"], rum["params"])
    eq((w.centre_distance("s/0", "s/1", w.state), w.centre_distance("s/1", "s/0", w.state),
        w.centre_distance("s/0", "s/2", w.state), w.centre_distance("s/2", "s/1", w.state)),
       (7, 7, None, None), "centre distances (whole-map BFS): 7 both ways; s/2 unreachable")
    for _ in range(7):
        w.tick()
    eq(len(w.control.t["board"]), 0, "rumour world: no board before day 2 (iv = 2)")
    w.tick()
    eq(sorted(k for k, _ in w.control.rows("board")), [["s/0", "s/1"], ["s/1", "s/0"]],
       "rumour world T=8: the two boards of the reachable pair")
    # M4 S8: planted boards in the rumour world at genesis.  n/0/1 stands at s/0's centre,
    # sightRadius 1: only s/0's centre (5,8) is in its window; s/1 (3,3) and s/2 (9,4) are not.
    def board(h, u, seen, v):
        x, y = {"s/0": ("5", "8"), "s/1": ("3", "3"), "s/2": ("9", "4")}[u]
        return {"host": h, "about": u, "x": x, "y": y, "prices": {r: v for r in TRADE4},
                "bidDepth": {r: "1" for r in TRADE4}, "askDepth": {r: "2" for r in TRADE4}, "seenAt": seen}

    def learnt(boards, own=None):
        w_ = m.World(rum["seed"], rum["params"])
        bel = w_.own_beliefs(w_.control, "n/0/1")
        bel.update(own or {})
        d = w_.think(w_.state, "n/0/1", 1, RULES14, bel, None, None, boards)
        return {u: (r["prices"]["grain"], r["seenAt"]) for u, r in d["beliefs"].items() if u != "s/0"}

    far, near = board("s/1", "s/2", "0", "9"), board("s/0", "s/2", "0", "8")
    eq(learnt({("s/1", "s/2"): far}), {}, "a board whose host's centre is outside the window is not read (M4 S8.1)")
    eq(learnt({("s/0", "s/2"): near, ("s/1", "s/2"): far}), {"s/2": ("8", "0")},
       "a board of the market in the window teaches a far market, its whole row (M4 S8.2)")
    old = dict(near, prices={r: "5" for r in TRADE4}, actorId="n/0/1", settlementId="s/2")
    del old["host"], old["about"]
    eq(learnt({("s/0", "s/2"): near}, {"s/2": old}), {"s/2": ("5", "0")},
       "a board as old as the belief does not replace it (seenAt must be newer)")
    eq(learnt({("s/0", "s/2"): dict(near, seenAt="1")}, {"s/2": old}), {"s/2": ("8", "1")},
       "a newer board replaces the belief")
    eq(learnt({("s/0", "s/1"): board("s/0", "s/1", "0", "7"), ("s/0", "s/2"): near}),
       {"s/1": ("7", "0"), "s/2": ("8", "0")}, "every board of an in-window host is read, in about order")
    # M5 S4a: fields are taken in key C1-byte order, not numeric order ("10,7" < "4,6"): in the
    # g2-pop-work world, s/0 (want 3) keeps only 4,6 (2) and a planted field "10,7" (2): byte order
    # takes 2 from "10,7" and 1 from "4,6" (numeric order would leave "10,7" with 1)
    pw = load_scenario(scenario_path("g2-pop-work"))
    w = m.World(pw["seed"], pw["params"])
    f46 = w.state.get("site", "4,6")
    w.state.put("site", "10,7", dict(f46, x="10", y="7"))
    for k_ in ("5,7", "5,8"):
        w.state.put("site", k_, dict(w.state.get("site", k_), stock="0"))
    for _ in range(3):                                   # ticksPerDay 3: day 1 at T=3
        w.tick()
    eq((w.state.get("site", "10,7")["stock"], w.state.get("site", "4,6")["stock"]), ("0", "1"),
       "the population takes its fields in key byte order: 10,7 before 4,6 (M5 S4a)")
    # M4 S5: tax 0 moves nothing; a person whose home is planted elsewhere pays that org
    tx = load_scenario(scenario_path("g2-tax"))
    p0 = json.loads(json.dumps(tx["params"]))
    p0["tax"] = {"head": "0", "wealthPerMille": "0"}
    w0, w1 = m.World(tx["seed"], p0), m.World(tx["seed"], tx["params"])
    for _ in range(4):
        w0.tick()
        w1.tick()
    eq((w0.state.get("balance", ["s/0", "coin"])["qty"], w1.state.get("balance", ["s/0", "coin"])["qty"]),
       ("200", "203"), "tax 0: no coin moves; tax 1: three persons with 2 coin pay on day 1")


def adhoc_checks_p2():
    """Phase 2 M1 edge cases on planted rows (P2 S5-S8), by hand."""
    rt = load_scenario(scenario_path("g2-routine"))
    rtp = json.loads(json.dumps(rt["params"]))
    rtp["limits"]["maxLiveOrdersPerPrincipal"] = "16"

    def fresh():
        w_ = m.World(rt["seed"], rtp)
        eq((w_.incarnate("pX", "s/0")["code"], w_.incarnate("pY", "s/0")["code"]), (INCARNATED, INCARNATED),
           "aside world: m/1 and m/2 at (8,5)")
        return w_

    def exp_of(w_, a):
        return [r for (aa, sq), r in sorted(w_.control.rows("exp"), key=lambda kr: int(kr[0][1])) if aa == a]

    TRg = lambda to: {"kind": "TRANSFER", "to": to, "resource": "grain", "qty": "1"}    # noqa: E731
    HI_ = SAY_("aGk=")
    # a SAY whose stage fails after it (real execution of stage 1) is not heard: the stage is atomic
    w = fresh()
    w.state.put("balance", ["m/1", "grain"], {"actorId": "m/1", "resource": "grain", "qty": "1"})
    eq(w.accept("pX", {"schema": "command-v1", "key": "a", "actor": "m/1", "expiresTick": "60",
                       "plan": [{"after": "0", "ops": [MV_(8, 4)]}, {"after": "2", "ops": [HI_, TRg("m/2")]}]})["code"],
       ACC, "aside: a two-stage order whose dry run passes")
    w.tick()                                             # T=1: stage 0 (dry run: SAY, TRANSFER of 1 grain ok)
    eq(w.accept("pX", one_cmd("b", "m/1", [TRg("s/0")]))["code"], ACC, "aside: the grain leaves before stage 1")
    w.tick()                                             # T=2
    w.tick()                                             # T=3: stage 1: SAY, then TRANSFER fails
    eq(w.control.get("order", "o/1")["reason"], INS, "aside: stage 1 fails INSUFFICIENT after its SAY")
    eq([r["kind"] for r in exp_of(w, "m/2")], ["born"],
       "a SAY in a stage that fails is not heard (reading: items only from a successful stage)")
    eq([(r["kind"], r.get("status"), r.get("pc")) for r in exp_of(w, "m/1")],
       [("born", None, None), ("order", "completed", "1"), ("order", "failed", "1")],
       "aside: m/1 has the items of its two orders (b completed at T=2, a failed at T=3 with pc 1)")
    # hearers must be active and have a body; a planted inactive m/2 hears nothing
    w = fresh()
    w.state.put("actor", "m/2", dict(w.state.get("actor", "m/2"), status="retired"))
    w.accept("pX", one_cmd("a", "m/1", [HI_]))
    w.tick()
    eq([r["kind"] for r in exp_of(w, "m/2")], ["born"], "an inactive actor does not hear (P2 S6)")
    # routine stops NO_BODY and NO_AUTHORITY (planted), and the tick-time authority of a routine order
    w = fresh()
    plan = [{"after": "0", "ops": [HI_]}]
    for a, pid in (("m/1", "pX"), ("m/2", "pY")):
        eq(w.accept(pid, {"schema": "config-v1", "key": "c", "actor": a, "routine": {
            "plan": plan, "maxRuns": "5", "untilTick": "50", "stopIfHungerAtLeast": "9", "everyTicks": "1",
        "stopAfterFailures": "5"}})["code"], ACC,
           "aside: routine for " + a)
    w.state.put("body", "m/1", dict(w.state.get("body", "m/1"), end="1"))
    auth = w.control.get("authority", ["pY", "m/2"])
    w.control.put("authority", ["pY", "m/2"], dict(auth, untilTick="2"))
    w.tick()                                             # T=1: m/1 T >= end 1: NO_BODY; m/2: command at 2? no
    eq([(r["kind"], r.get("reason")) for r in exp_of(w, "m/1")][-1:], [("routineStopped", "NO_BODY")],
       "routine stop NO_BODY: T >= body.end (P2 S8)")
    eq([(r["kind"], r.get("reason")) for r in exp_of(w, "m/2")][-1:], [("routineStopped", "NO_AUTHORITY")],
       "routine stop NO_AUTHORITY: command not valid at T + 1 (untilTick 2)")
    w = fresh()
    w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "routine": {
        "plan": plan, "maxRuns": "5", "untilTick": "50", "stopIfHungerAtLeast": "9", "everyTicks": "1",
        "stopAfterFailures": "5"}})
    w.tick()                                             # T=1: r/1/m/1 made, due 2
    auth = w.control.get("authority", ["pX", "m/1"])
    w.control.put("authority", ["pX", "m/1"], dict(auth, untilTick="2"))
    w.tick()                                             # T=2: the job's authority check fails (T < untilTick? no)
    eq((w.control.get("order", "r/1/m/1")["status"], w.control.get("order", "r/1/m/1")["reason"]),
       ("failed", NA), "a routine job needs the owner's command at T (P2 S8): NOT_AVAILABLE")
    eq([(r["kind"], r.get("reason")) for r in exp_of(w, "m/1")][-2:],
       [("order", NA), ("routineStopped", "NO_AUTHORITY")], "then the routine stops NO_AUTHORITY")
    # P3 S5.2 step 3 order on planted rows: a failing run (SELL without grain, stopAfterFailures 1) at
    # T=2; NO_AUTHORITY (command not valid at T + 1 = 3) comes before FAILING, and NO_BODY before both
    sell1 = [{"after": "0", "ops": [{"kind": "SELL", "resource": "grain", "qty": "1"}]}]
    for end_, want_, why_ in ((None, "NO_AUTHORITY", INS), ("2", "NO_BODY", NA), (None, "FAILING", INS)):
        w = fresh()
        w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "routine": {
            "plan": sell1, "maxRuns": "5", "untilTick": "50", "stopIfHungerAtLeast": "9", "everyTicks": "1",
            "stopAfterFailures": "1"}})
        w.tick()                                         # T=1: r/1/m/1, due 2
        if want_ != "FAILING":
            auth = w.control.get("authority", ["pX", "m/1"])
            w.control.put("authority", ["pX", "m/1"], dict(auth, untilTick="3"))
        if end_ is not None:
            w.state.put("body", "m/1", dict(w.state.get("body", "m/1"), end=end_))
        w.tick()                                         # T=2: the run fails INSUFFICIENT; failures 1
        eq((w.control.get("order", "r/1/m/1")["reason"], [(r["kind"], r.get("reason"), r.get("runs"))
                                                          for r in exp_of(w, "m/1")][-1:]),
           (why_, [("routineStopped", want_, "1")]),
           "P3 S5.2: with failures 1 >= stopAfterFailures 1, the stop reason is " + want_ +
           " (a body past its end fails the run itself NOT_AVAILABLE, v2 S7 step 3)")
    # P3 S5.2 step 4: everyTicks near 2^63 - 1: lastRunTick + everyTicks is compared as an integer
    w = fresh()
    w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "routine": {
        "plan": plan, "maxRuns": "5", "untilTick": "50", "stopIfHungerAtLeast": "9",
        "everyTicks": str(m.INT64_MAX), "stopAfterFailures": "5"}})
    for _ in range(4):
        w.tick()
    eq(sorted(k for k, _ in w.control.rows("order")), ["r/1/m/1"],
       "everyTicks 2^63 - 1: one run, then the routine waits (no overflow)")
    # P3 S10: readyTick = min(T + ticksPerStep, 2^63 - 1): ticksPerStep 2^63 - 1 (a valid IntString law)
    big_step = json.loads(json.dumps(rtp))
    big_step["laws"]["ticksPerStep"] = str(m.INT64_MAX)
    w = m.World(rt["seed"], big_step)
    w.incarnate("pX", "s/0")
    eq(w.accept("pX", {"schema": "command-v1", "key": "mv", "actor": "m/1", "expiresTick": "9",
                       "plan": [{"after": "0", "ops": [{"kind": "MOVE", "toX": "8", "toY": "4"}]}]})["code"], ACC,
       "aside: a MOVE under ticksPerStep 2^63 - 1")
    w.tick()
    eq((w.control.get("order", "o/1")["status"], w.state.get("body", "m/1")["readyTick"]),
       ("completed", str(m.INT64_MAX)), "P3 S10: readyTick after a MOVE is capped at 2^63 - 1 (1 + ticksPerStep)")
    eq(w.accept("pX", {"schema": "command-v1", "key": "s", "actor": "m/1", "expiresTick": "9",
                       "plan": [{"after": "0", "ops": [{"kind": "SAY", "textB64": "aGk="}]}]})["code"], INV,
       "P3 S10: a command whose first stage would wait for readyTick 2^63 - 1 is unreachable")
    # a config needs the owner's command at E: a planted cancel-only authority is NOT_AVAILABLE
    w = fresh()
    w.control.put("authority", ["pX", "m/1"], dict(w.control.get("authority", ["pX", "m/1"]), ops=["cancel"]))
    eq(w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "attention": ATT_DEFAULT})["code"], NA,
       "config: owner without command: NOT_AVAILABLE (P2 S7 step 3)")
    # P2 S12: a live routine order does not block a switch (issuer sys/), which cancels it like a mind
    # order; the routine stays and the routine phase makes the next order at T + 1
    w = fresh()
    w.accept("pX", {"schema": "config-v1", "key": "c", "actor": "m/1", "routine": {
        "plan": plan, "maxRuns": "5", "untilTick": "50", "stopIfHungerAtLeast": "9", "everyTicks": "1",
        "stopAfterFailures": "5"}})
    w.tick()
    eq((w.switch_rules(ALIAS14)["code"], w.control.get("order", "r/1/m/1")["status"],
        w.control.get("order", "r/1/m/1")["reason"], w.control.get("muse", "m/1")["routine"]["runs"]),
       ("RULES_SWITCHED", "cancelled", "RULES_SWITCHED", "1"),
       "a switch cancels a live routine order and keeps the routine (P2 S12)")
    w.tick()
    eq((w.control.get("order", "r/2/m/1")["status"], w.control.get("muse", "m/1")["routine"]["runs"]), ("pending", "2"),
       "the routine phase makes the next order at the next tick (P2 S12)")
    # incarnate refuses a g1 world (an admin op of g2); a rejection leaves every row as it was
    w = fresh()
    before = (w.state_root(), w.control_root(), w.log_head, len(w.commits))
    for args in (("pX", "s/1"), ("sys/x", "s/0"), ("pZ", "s/5"), ("pZ", "s/0")):
        w.incarnate(*args)
    eq((w.state_root(), w.control_root(), w.log_head, len(w.commits)), before, "refused incarnations record nothing")
    eq([w.incarnate(*a_)["code"] for a_ in (("pX", "s/1"), ("sys/x", "s/0"), ("pZ", "s/5"), ("pZ", "s/0"),
                                            ("pZ", "s/1"))],
       ["ALREADY_INCARNATE", INV, NA, "NO_POPULATION", INCARNATED], "the answers (s/0's 2 people are taken)")
    g1w = m.World(ZERO, m.strict_parse(G1_PARAMS_CANON))
    before = (g1w.log_head, len(g1w.commits))
    eq((g1w.incarnate("pX", "s/0"), (g1w.log_head, len(g1w.commits))), ({"code": NA}, before),
       "incarnate in a g1 world: NOT_AVAILABLE, nothing recorded (P2 S12)")
    # P2 S12: end = min(t + lifespanTicks, 2^63 - 1)
    big = json.loads(json.dumps(rtp))
    big["muse"]["lifespanTicks"] = str(m.INT64_MAX)
    w = m.World(rt["seed"], big)
    w.tick()
    w.tick()
    eq((w.incarnate("pX", "s/0")["code"], w.state.get("body", "m/1")["born"], w.state.get("body", "m/1")["end"]),
       (INCARNATED, "2", str(m.INT64_MAX)), "lifespan 2^63 - 1 at t = 2: end is clamped to 2^63 - 1 (P2 S12)")
    w = fresh()
    eq(w.state.get("body", "m/1")["end"], str(5184000), "t = 0: end = 0 + lifespanTicks")


# ==========================================================================================
# Phase 3 M3 (phase3-rules-m3.md S14): laws and inventions, every expectation derived by hand
# ==========================================================================================
R_SEED_ = "0" * 62 + "70"
RA_, RB_, RC_, RD_ = "n/0/0", "n/0/1", "n/0/2", "n/0/3"
UP_ = {"low": "notify", "notify": "wake", "wake": "wake"}
# The laws of the research world (lawPerMille 750, lawLossPerMille 500, maxLawQty 12) the scenarios read, typed out
# (inputs, outputs, minGrade); r_world_facts compares them with the second derivation and walks heat,centre by hand.
R_LAWS = {"heat,centre": ({"grain": "7"}, {"ore": "2"}, "0"),
          "grind,centre": ({"grain": "1", "ore": "3"}, {"tools": "1"}, "0"),
          "soak,centre": ({"grain": "2", "wood": "1"}, {"ore": "1"}, "0"),
          "grind,field": ({"ore": "1"}, {"wood": "1"}, "3"),
          "heat,field": ({"ore": "1", "wood": "1"}, {"grain": "1"}, "8"),
          "soak,field": ({"grain": "3", "ore": "1"}, {"wood": "2"}, "7")}
R_NO_LAW = ["grind,woodlot", "press,centre", "press,field", "soak,mine"]


def fid_hand(m_, k_, X, outs):
    """C3 S7.1: hex24(H("finding", [m, k, X, outputs])) from typed bytes."""
    return sha(b'["finding",' + jcs([m_, k_, X, outs]) + b']')[:24]


def did_hand(pid, key):
    """C3 S7.5: "d/" + hex24(H("invention-id", [p, key]))."""
    return "d/" + sha(b'["invention-id",' + jcs([pid, key]) + b']')[:24]


def iid_hand(pid, key):
    return "i/" + did_hand(pid, key)[2:]


def ritems(golden, a, events=None):
    """a's research items as (tick, event, invention, def, detail, attention), in seq order."""
    return [(int(it["tick"]), it["event"], it["invention"], it["def"], it["detail"], it["attention"])
            for it in golden["final"]["exp"].get(a, []) if it["kind"] == "research"
            and (events is None or it["event"] in events)]


def oitems_(golden, a):
    """a's order items as (tick, orderKey, status, reason, pc, attention)."""
    return [(int(it["tick"]), it["orderKey"], it["status"], it["reason"], it["pc"], it["attention"])
            for it in golden["final"]["exp"].get(a, []) if it["kind"] == "order"]


def led_research(golden):
    """{resource: (sources.transform, sinks.experiment, sinks.transform)} of the final ledger, non-zero only."""
    out = {}
    for r, row in golden["final"]["ledger"].items():
        v = (int(row["sources"]["transform"]), int(row["sinks"]["experiment"]), int(row["sinks"]["transform"]))
        if any(v):
            out[r] = v
    return out


def r_world_facts(name, scn, im):
    """The research world R_SEED (independent derivation), its grades and the laws the scenarios read."""
    eq(scn["seed"], R_SEED_, name + ": the research world")
    eq(im.centres, [(7, 4), (1, 4)], name + ": s/0 (7,4), s/1 (1,4)")
    eq({k: (r["kind"], r["grade"]) for k, r in im.sites.items() if r["settlement"] == "s/0"},
       {"6,3": ("field", "2"), "7,3": ("field", "6"), "8,3": ("mine", "2"), "6,4": ("field", "2"),
        "8,4": ("mine", "5"), "6,5": ("field", "0"), "7,5": ("woodlot", "3"), "8,5": ("mine", "3")},
       name + ": s/0's ring with its grades (C3 S4.1)")
    eq([d64g2(R_SEED_, "grade", c) % 10 for c in ("7,3", "6,3", "8,4", "7,5")], [6, 2, 5, 3],
       name + ": grade = draw64(\"grade\", \"x,y\") mod 10 from typed bytes")
    eq((im.letter[7, 2], "7,2" in im.sites), ("p", False), name + ": (7,2) is plains outside every ring: no place")
    laws = laws_of(R_SEED_, 750, 500, 12)
    eq(sorted(set(m_ + "," + k_ for m_ in ("grind", "heat", "press", "soak")
                  for k_ in ("centre", "field", "mine", "woodlot")) - set(laws)), R_NO_LAW,
       name + ": four pairs without a reaction")
    eq({k: (laws[k]["inputs"], laws[k]["outputs"], laws[k]["minGrade"]) for k in R_LAWS}, R_LAWS,
       name + ": the laws the scenario reads")
    # heat,centre by hand (C3 S4.2): draw("law") mod 1000 < 750; the output sorts first; oq, loss, c; W
    e = "heat,centre"
    d = lambda st_, en: d64g2(R_SEED_, st_, en)          # noqa: E731
    o = sorted(["grain", "ore", "tools", "wood"], key=lambda r: (d("law-out", e + "," + r), r))[0]
    oq, loss, c_ = 1 + d("law-oq", e) % 2, d("law-loss", e) % 501, 1 + d("law-n", e) % 2
    cand = sorted([r for r in ("grain", "ore", "wood") if r != o], key=lambda r: (d("law-in", e + "," + r), r))
    W = -(-3 * oq * (1000 + loss) // 1000)
    eq((d("law", e) % 1000 < 750, o, oq, c_, cand[0], W, -(-W // 1)), (True, "ore", 2, 1, "grain", 7, 7),
       name + ": heat,centre walked through S4.2: ore x 2 needs W = ceil(6 x (1000 + loss) / 1000) = 7 grain")
    check(0 < loss <= 166, name + ": heat,centre's loss (%d) puts W at 7: 6 < 6 (1000 + loss) / 1000 <= 7" % loss)


def r_order(golden, a, key):
    return golden["final"]["orders"]["o/%d" % key] if isinstance(key, int) else None


def check_g2_law_genesis():
    # G2 on seed ..3 (lawPerMille 500)
    name = "g2-law-genesis"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    eq((scn["params"], scn["seed"]), (m.strict_parse(G2_PARAMS_CANON), "0" * 63 + "3"), name + ": G2 on seed ..3")
    laws = golden["genesis"]["laws"]
    eq(sorted(laws), ["grind,field", "grind,woodlot", "heat,field", "heat,woodlot", "press,centre", "press,field",
                      "press,mine", "press,woodlot", "soak,field", "soak,mine", "soak,woodlot"],
       name + ": eleven of sixteen pairs react (the second derivation agrees: g2_generic_checks)")
    eq(sorted(golden["genesis"]["grades"]), sorted(im.sites), name + ": a grade for every site, nothing else")
    check(all(0 <= int(g_) <= 9 for g_ in golden["genesis"]["grades"].values()), name + ": grades 0 .. 9")
    for k, r in laws.items():
        eq((r["method"] + "," + r["place"], sorted(r)), (k, ["inputs", "method", "minGrade", "outputs", "place"]),
           name + ": law row " + k + " (C3 S4.2: key [m, k])")
    # -a: lawPerMille 1000, no loss, maxLawQty 16: every pair reacts and W = worth(o) x oq exactly
    W_ = {"grain": 1, "ore": 3, "tools": 7, "wood": 2}
    name = "g2-law-genesis-a"
    scn, golden, world, trace = run_g2(name)
    g2_generic_checks(name, scn, golden, world, trace, IndepMap(scn["seed"], scn["params"]))
    laws = golden["genesis"]["laws"]
    eq(len(laws), 16, name + ": lawPerMille 1000: all sixteen pairs react")
    for k, r in laws.items():
        (o, oq), = r["outputs"].items()
        ins = r["inputs"]
        W = W_[o] * int(oq)
        win = sum(W_[x] * int(q) for x, q in ins.items())
        if len(ins) == 1:
            (x, q), = ins.items()
            eq(int(q), -(-W // W_[x]), name + ": " + k + ": one input, q = ceil(W / worth) with no loss")
        check(W <= win, name + ": " + k + ": worth kept or lost (C3 S4.2)")
    eq(laws["press,centre"], {"method": "press", "place": "centre", "inputs": {"grain": "7"}, "outputs": {"tools": "1"},
                              "minGrade": "0"}, name + ": press,centre makes 1 tool of 7 grain (worth 7 = 7)")
    # -b: lawPerMille 1000, lawLossPerMille 1000, maxLawQty 3: grind,field and soak,centre lower oq, grind,centre and
    # press,centre lose their reaction (C3 S4.2 steps 6.4 and 7), walked through by hand
    name = "g2-law-genesis-b"
    scn, golden, world, trace = run_g2(name)
    g2_generic_checks(name, scn, golden, world, trace, IndepMap(scn["seed"], scn["params"]))
    laws = golden["genesis"]["laws"]
    s1 = "0" * 63 + "1"
    d = lambda st_, en: d64g2(s1, st_, en)          # noqa: E731

    def first(e, among):
        return sorted(among, key=lambda r: (d("law-out" if len(among) == 4 else "law-in", e + "," + r), r))
    e = "grind,field"
    o = first(e, ["grain", "ore", "tools", "wood"])[0]
    cand = first(e, [r for r in ("grain", "ore", "wood") if r != o])
    eq((o, 1 + d("law-oq", e) % 2, d("law-loss", e) % 1001, 1 + d("law-n", e) % 2, cand, 1 + d("law-split", e) % 3),
       ("ore", 2, 510, 2, ["grain", "wood"], 1), name + ": grind,field draws: ore x 2, loss 510, two inputs, split 1")
    # oq 2: W = ceil(6 x 1510 / 1000) = 10, share = ceil(10 x 1 / 4) = 3: grain 3, rem 7: wood ceil(7/2) = 4 > 3;
    # oq 1: W = ceil(3 x 1.51) = 5, share 2: grain 2, rem 3: wood 2
    eq(laws[e], {"method": "grind", "place": "field", "inputs": {"grain": "2", "wood": "2"}, "outputs": {"ore": "1"},
                 "minGrade": str(d("law-grade", e) % 10)}, name + ": grind,field lowered to ore 1 (wood 4 > 3 at oq 2)")
    e = "soak,centre"
    o = first(e, ["grain", "ore", "tools", "wood"])[0]
    eq((o, 1 + d("law-oq", e) % 2, d("law-loss", e) % 1001, 1 + d("law-n", e) % 2,
        first(e, [r for r in ("grain", "ore", "wood") if r != o])[0]), ("wood", 2, 25, 1, "grain"),
       name + ": soak,centre draws: wood x 2, loss 25, one input (grain)")
    # oq 2: W = ceil(4 x 1.025) = 5 grain > 3; oq 1: W = ceil(2.05) = 3 grain
    eq(laws[e], {"method": "soak", "place": "centre", "inputs": {"grain": "3"}, "outputs": {"wood": "1"},
                 "minGrade": "0"}, name + ": soak,centre lowered to wood 1 for grain 3")
    e = "grind,centre"
    eq((first(e, ["grain", "ore", "tools", "wood"])[0], 1 + d("law-oq", e) % 2, d("law-loss", e) % 1001,
        1 + d("law-n", e) % 2), ("ore", 2, 857, 1), name + ": grind,centre draws: ore x 2, loss 857, one input")
    # oq 2: W = ceil(6 x 1.857) = 12 grain; oq 1: W = ceil(5.571) = 6 grain > 3 at oq 1: no reaction (step 7)
    e = "press,centre"
    eq((first(e, ["grain", "ore", "tools", "wood"])[0], 1 + d("law-oq", e) % 2, d("law-loss", e) % 1001,
        1 + d("law-n", e) % 2), ("tools", 1, 377, 1), name + ": press,centre draws: tools x 1, loss 377")
    # W = ceil(7 x 1.377) = 10 grain (or ore 4, wood 5) > 3 at oq 1: no reaction
    eq(sorted(set(m_ + "," + k_ for m_ in ("grind", "heat", "press", "soak")
                  for k_ in ("centre", "field", "mine", "woodlot")) - set(laws)), ["grind,centre", "press,centre"],
       name + ": the two lost reactions, and only they")
    check(all(int(q) <= 3 for r in laws.values() for q in r["inputs"].values()), name + ": every input <= maxLawQty 3")
    # -c: lawPerMille 0: no law
    name = "g2-law-genesis-c"
    scn, golden, world, trace = run_g2(name)
    g2_generic_checks(name, scn, golden, world, trace, IndepMap(scn["seed"], scn["params"]))
    eq((golden["genesis"]["laws"], len(world.state.t["law"])), ({}, 0), name + ": lawPerMille 0: no law row")


def check_g2_assay():
    name = "g2-assay"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B, C, D = RA_, RB_, RC_, RD_
    eq(codes_of(trace), [ACC] * 5 + [INV, INV, TICKED, TICKED, ACC, ACC, ACC, TICKED, ACC, TICKED, ACC, ACC, TICKED,
                                     TICKED], name + ": codes (an ASSAY with a field, two body ops in a stage: INVALID)")
    ex = {int(tr["head"]["tick"]): tr["executed"] for tr in trace if tr["kind"] == "tick"}
    eq(ex, {1: [ok2("j/1/0", 1), ok2("j/2/0", 2), ok2("j/3/0", 3), failed("j/4/0", NA)],
            2: [ok2("j/1/1", 4), ok2("j/2/1", 5), ok2("j/3/1", 6)],
            3: [failed("j/6/0", NA), ok2("j/7/0", 7), failed("j/8/0", "PACE")],
            4: [ok2("j/9/0", 8)], 5: [failed("j/10/0", "EXHAUSTED"), ok2("j/11/0", 9)], 6: [ok2("j/11/1", 10)]},
       name + ": T=1 D's ASSAY at the centre NA; T=3 D's dry run at (7,2) NA, A's second ASSAY PACE (readyTick 4); "
       "T=5 EXHAUSTED (fatigue 3 = fatigueMax)")
    asy = lambda x, y, k, g_: {"x": str(x), "y": str(y), "kind": k, "grade": str(g_)}       # noqa: E731
    eq(ritems(golden, A), [(2, "assayed", None, None, asy(7, 3, "field", 6), "notify"),
                           (3, "assayed", None, None, asy(7, 3, "field", 6), "notify"),
                           (4, "assayed", None, None, asy(7, 3, "field", 6), "notify")],
       name + ": A's assayed items (field (7,3), grade 6), at attention.research notify")
    eq(ritems(golden, B), [(2, "assayed", None, None, asy(8, 4, "mine", 5), "wake"),
                           (6, "assayed", None, None, asy(8, 3, "mine", 2), "wake")],
       name + ": B's mines (8,4) grade 5 and (8,3) grade 2, at wake (its config)")
    eq(ritems(golden, C), [(2, "assayed", None, None, asy(7, 5, "woodlot", 3), "notify")], name + ": C's woodlot")
    eq((ritems(golden, D), [i[2:4] for i in oitems_(golden, D)]), ([], [("failed", NA), ("failed", NA)]),
       name + ": D: the centre and (7,2) have no field, mine or woodlot: nothing assayed")
    eq([i[1:4] for i in oitems_(golden, A)], [("a1", "completed", None), ("a2", "completed", None), ("a3", "failed", "PACE"),
                                              ("a4", "completed", None), ("a5", "failed", "EXHAUSTED")],
       name + ": A's orders")
    fin = golden["final"]
    eq({a: (fin["vital"][a]["fatigue"], fin["bodies"][a]) for a in (A, B, C, D)},
       {A: ("3", ["7", "3"]), B: ("2", ["8", "3"]), C: ("1", ["7", "5"]), D: ("0", ["7", "4"])},
       name + ": every ASSAY tires by 1 (C3 S6); D never moved (its plan failed in the dry run)")
    eq([world.state.get("body", a)["readyTick"] for a in (A, B, C, D)], ["5", "7", "3", "0"],
       name + ": readyTick T + 1 after an ASSAY (C3 S6)")
    eq((led_research(golden), fin["findings"]), ({}, {}), name + ": an ASSAY moves nothing and finds nothing")


def check_g2_experiment():
    name = "g2-experiment"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B = RA_, RB_
    eq(codes_of(trace), [ACC, ACC, TICKED, ACC, INV, INV, INV, TICKED, ACC, INV, TICKED, ACC, TICKED, ACC, TICKED, ACC,
                         ACC, TICKED, ACC, ACC, TICKED, ACC, ACC, TICKED, TICKED, TICKED, ACC, TICKED, TICKED, ACC,
                         TICKED, ACC, TICKED, TICKED],
       name + ": codes (no such method, coin, 17 > maxExperimentQty, an empty bag: INVALID)")
    F14 = sha(b'["finding",["heat","centre",{"grain":"14"},{"ore":"4"}]]')[:24]
    F7W = fid_hand("heat", "centre", {"grain": "7", "wood": "1"}, {"ore": "2"})
    FF = fid_hand("grind", "field", {"ore": "1"}, {"wood": "1"})
    F7 = fid_hand("heat", "centre", {"grain": "7"}, {"ore": "2"})

    def obs(m_, k_, x, y, X, oc, took=(), short=(), n=0, outs=None, f=None):
        return {"method": m_, "place": k_, "x": str(x), "y": str(y), "inputs": X, "outcome": oc, "took": list(took),
                "short": list(short), "times": str(n), "outputs": outs or {}, "finding": f}
    eq([(T, dt) for T, ev, i_, d_, dt, lv in ritems(golden, A)], [
        (1, obs("press", "centre", 7, 4, {"grain": "1"}, "none")),
        (2, obs("heat", "centre", 7, 4, {"ore": "1"}, "none")),
        (3, obs("grind", "centre", 7, 4, {"grain": "1", "ore": "2"}, "partial", ["grain", "ore"], ["ore"])),
        (4, obs("grind", "centre", 7, 4, {"ore": "3"}, "partial", ["ore"], [])),
        (5, obs("heat", "centre", 7, 4, {"grain": "14"}, "complete", n=2, outs={"ore": "4"}, f=F14)),
        (6, obs("heat", "centre", 7, 4, {"grain": "14"}, "complete", n=2, outs={"ore": "4"}, f=F14)),
        (7, obs("heat", "centre", 7, 4, {"grain": "7", "wood": "1"}, "complete", n=1, outs={"ore": "2"}, f=F7W)),
        (12, obs("grind", "field", 7, 3, {"ore": "1"}, "complete", n=1, outs={"wood": "1"}, f=FF)),
        (13, obs("press", "field", 7, 3, {"ore": "1"}, "none")),
        (15, obs("grind", "field", 6, 3, {"ore": "1"}, "faint"))],
       name + ": T=1 no law press,centre; T=2 heat,centre takes grain only (active empty); T=3 grind,centre needs ore 3 "
       "(short ore); T=4 no grain put in (short empty); T=5, 6 complete x 2 (one finding); T=7 wood takes no part; "
       "T=12 grind,field at grade 6 >= 3; T=13 no law press,field; T=15 grade 2 < 3: faint (C3 S6.2, S9)")
    eq({(T, ev, lv) for T, ev, i_, d_, dt, lv in ritems(golden, A)}, {(T, "observed", "notify") for T in
                                                                       (1, 2, 3, 4, 5, 6, 7, 12, 13, 15)},
       name + ": observed items at attention.research")
    eq(ritems(golden, B), [(6, "observed", None, None, obs("heat", "centre", 7, 4, {"grain": "14"}, "complete", n=2,
                                                           outs={"ore": "4"}, f=F14), "notify")],
       name + ": B's identical experiment gives B's own finding of the same id")
    fr = lambda f, m_, k_, X, outs, x, y, T: {"actorId": A, "findingId": f, "method": m_, "place": k_,  # noqa: E731
                                              "inputs": X, "outputs": outs, "x": str(x), "y": str(y), "tick": str(T)}
    fin = golden["final"]
    eq(fin["findings"], {A: {F14: fr(F14, "heat", "centre", {"grain": "14"}, {"ore": "4"}, 7, 4, 5),
                             F7W: fr(F7W, "heat", "centre", {"grain": "7", "wood": "1"}, {"ore": "2"}, 7, 4, 7),
                             FF: fr(FF, "grind", "field", {"ore": "1"}, {"wood": "1"}, 7, 3, 12)},
                         B: {F14: dict(fr(F14, "heat", "centre", {"grain": "14"}, {"ore": "4"}, 7, 4, 6), actorId=B)}},
       name + ": the finding rows: F14 written at its first observation (T=5) and not rewritten at T=6 (C3 S7.1)")
    check(F7 not in fin["findings"][A], name + ": the stage that failed after its EXPERIMENT left no finding")
    eq(fin["orders"]["o/11"], {"status": "failed", "pc": "1", "reason": INS},
       name + ": T=10 x10's stage 1: the EXPERIMENT ran, the TRANSFER of 60 found 49 coin: the stage failed")
    eq([e for e in [tr for tr in trace if tr["kind"] == "tick"][9]["executed"]], [failed("j/11/1", INS)],
       name + ": T=10: the failed stage")
    eq(fin["orders"]["o/10"], {"status": "failed", "pc": "0", "reason": INS},
       name + ": x9 ore 16 with 4: INSUFFICIENT (in its dry run)")
    # grain 1 + 1 + 14 + 14 + 7 (A) + 14 (B) = 51; ore 1 + 2 + 3 + 1 + 1 + 1 = 9; wood 1 (C3 S4.4)
    eq(led_research(golden), {"grain": (0, 51, 0), "ore": (0, 9, 0), "wood": (0, 1, 0)},
       name + ": every input consumed into sinks.experiment, nothing given (C3 S6.2)")
    eq((fin["balances"][A], fin["balances"][B]["coin"], fin["balances"][B]["grain"], fin["balances"]["s/0"]["coin"]),
       ({"coin": "49", "grain": "23", "ore": "1", "tools": "1", "wood": "9"}, "251", "46", "300"),
       name + ": A: coin 200 - 100 - 1 - 50, grain 60 - 37, ore 10 - 9, wood 10 - 1")
    eq((fin["vital"][A]["fatigue"], fin["vital"][B]["fatigue"]), ("10", "1"),
       name + ": ten experiments of A succeeded (each tires by 1)")


def check_g2_invent():
    name = "g2-invent"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B, C = RA_, RB_, RC_
    codes = codes_of(trace)
    eq(codes[:38], [INCARNATED, ACC, ACC, ACC, ACC, INV, INV, INV, INV, TICKED, ACC, ACC, ACC, ACC, ACC, ACC, TICKED,
                    BUSY, TICKED, TICKED, TICKED, ACC, ACC, ACC, ACC, TICKED, ACC, TICKED, TICKED, TICKED,
                    ACC, ACC, ACC, ACC, TICKED, TICKED, TICKED, TICKED],
       name + ": codes (an empty name, no step, times 10, an unknown place: INVALID; A's fifth: BUSY)")
    eq(trace[17]["result"]["retryAfterTick"], "3", name + ": BUSY retries at E")
    eq((codes[38:].count(ACC), codes[38:].count(TICKED), len(codes)), (64, 51, 153),
       name + ": B's 63 compositions and its 65th, in rounds of four")
    inv = golden["final"]["inventions"]
    dI1, dI7, dI8, dI9, dC1, dB0 = (did_hand("pA", "i1"), did_hand("pA", "i7"), did_hand("pA", "i8"),
                                    did_hand("pA", "i9"), did_hand("pC", "c1"), did_hand("pB", "b0"))
    st = lambda k: (inv[iid_hand("pA", k)]["openedTick"], inv[iid_hand("pA", k)]["decideTick"],          # noqa: E731
                    inv[iid_hand("pA", k)]["status"], inv[iid_hand("pA", k)]["reasons"], inv[iid_hand("pA", k)]["def"])
    R = lambda code, step=None, detail=None: {"code": code, "step": step, "detail": detail}            # noqa: E731
    # decideTick = E + reviewTicks 2 + reviewPerStep 1 x (method steps) (C3 S8.1)
    eq([st(k) for k in ("i1", "i2", "i3", "i4")],
       [("2", "5", "accepted", [], dI1), ("2", "5", "rejected", [R("NO_EVIDENCE", "0")], None),
        ("2", "5", "rejected", [R("FLOW_SHORT", "0", {"resource": "grain", "need": "7", "have": "5"})], None),
        ("2", "5", "rejected", [R("FLOW_END", None, {"left": {"grain": "1", "ore": "2"}})], None)],
       name + ": T=5: heat7 accepted on A's finding; {grain 14} -> {ore 4} has none; 5 < 7 grain; 8 - 7 + 2 ore != {ore 2}")
    eq([st(k) for k in ("i6", "i7", "i8", "i9")],
       [("6", "9", "rejected", [R("DUPLICATE", None, {"def": dI1})], None), ("6", "8", "accepted", [], dI7),
        ("6", "9", "accepted", [], dI8), ("6", "8", "accepted", [], dI9)],
       name + ": a use step adds no review time (T=8); i6 repeats i1 (DUPLICATE); i8's evidence came at T=7, in review")
    eq([st(k) for k in ("i10", "i11", "i12", "i13")],
       [("10", "12", "rejected", [R("UNKNOWN_DEF", "0")], None), ("10", "12", "rejected", [R("PLACE", "0")], None),
        ("10", "13", "rejected", [R("NO_EVIDENCE", "0"), R("UNKNOWN_DEF", "1")], None),
        ("10", "12", "rejected", [R("TOO_COMPLEX")], None)],
       name + ": C's definition is unknown to A; a centre definition in a field invention; both step reasons; 8 x 9 = "
       "72 > maxFlatSteps")
    check(iid_hand("pA", "i5") not in inv, name + ": the BUSY proposal made no row")
    m1 = [r for k, r in inv.items() if r["actor"] == "m/1"][0]
    eq((m1["openedTick"], m1["decideTick"], m1["status"], m1["reasons"], m1["def"]), ("1", "7", "abandoned", [], None),
       name + ": m/1 (body.end 6) proposed four method steps: decideTick 1 + 2 + 4 = 7: abandoned (C3 S8.2)")
    eq(ritems(golden, "m/1"), [(0, "submitted", m1["inventionId"], None, {"decideTick": "7"}, "notify")],
       name + ": m/1's submitted item, nothing at the abandonment")
    defs = golden["final"]["defs"]
    eq({d_: (r["inventor"], r["methods"], r["flatSteps"], r["createdTick"], r["invention"]) for d_, r in defs.items()
        if r["inventor"] in (A, C)},
       {dI1: (A, ["heat"], "1", "5", iid_hand("pA", "i1")), dI7: (A, ["heat"], "2", "8", iid_hand("pA", "i7")),
        dI8: (A, ["soak"], "1", "9", iid_hand("pA", "i8")), dI9: (A, ["heat"], "9", "8", iid_hand("pA", "i9")),
        dC1: (C, ["heat"], "1", "5", iid_hand("pC", "c1"))},
       name + ": definitions: methods (a use inherits heat), flatSteps (times x 1), createdTick")
    eq(golden["final"]["knows"][A], {d_: {"actorId": A, "defId": d_, "tick": t_, "via": "invented", "contract": None}
                                     for d_, t_ in ((dI1, "5"), (dI7, "8"), (dI8, "9"), (dI9, "8"))},
       name + ": A knows its four definitions")
    eq((len(golden["final"]["knows"][B]), len(golden["final"]["knows"][C])), (64, 1), name + ": B knows 64, C 1")
    last = inv[iid_hand("pB", "u-last")]
    eq((last["status"], last["reasons"]), ("rejected", [R("LIMIT")]),
       name + ": B's 65th: LIMIT (64 known = maxKnown)")
    eq(sorted({r["status"] for r in inv.values() if r["actor"] == B and r["inventionId"] != last["inventionId"]}),
       ["accepted"], name + ": B's first 64 accepted (byte-distinct compositions, no DUPLICATE)")
    # items: submitted at the acceptance tick; accepted / rejected one level above attention.research (C3 S9)
    a_items = ritems(golden, A)
    decided = [("i1", 5, "accepted"), ("i2", 5, "rejected"), ("i3", 5, "rejected"), ("i4", 5, "rejected"),
               ("i6", 9, "rejected"), ("i7", 8, "accepted"), ("i8", 9, "accepted"), ("i9", 8, "accepted"),
               ("i10", 12, "rejected"), ("i11", 12, "rejected"), ("i12", 13, "rejected"), ("i13", 12, "rejected")]
    eq([(T, ev, i_, lv) for T, ev, i_, d_, dt, lv in a_items if ev in ("accepted", "rejected")],
       [(T, ev_, iid_hand("pA", k_), "wake") for k_, T, ev_ in
        sorted(decided, key=lambda x: (x[1], iid_hand("pA", x[0]).encode()))],
       name + ": accepted / rejected at decideTick in (decideTick, inventionId) order, at wake (notify one up)")
    eq([(T, dt, lv) for T, ev, i_, d_, dt, lv in a_items if ev == "submitted"],
       [(1, {"decideTick": "5"}, "notify")] * 4 + [(5, {"decideTick": "9"}, "notify"), (5, {"decideTick": "8"}, "notify"),
                                                   (5, {"decideTick": "9"}, "notify"), (5, {"decideTick": "8"}, "notify"),
                                                   (9, {"decideTick": "12"}, "notify"),
                                                   (9, {"decideTick": "12"}, "notify"),
                                                   (9, {"decideTick": "13"}, "notify"),
                                                   (9, {"decideTick": "12"}, "notify")],
       name + ": submitted items carry decideTick")
    rej = [dt for T, ev, i_, d_, dt, lv in a_items if ev == "rejected" and i_ == iid_hand("pA", "i12")]
    eq(rej, [[R("NO_EVIDENCE", "0"), R("UNKNOWN_DEF", "1")]], name + ": a rejected item's detail is the reasons")
    secrecy_checks(name, scn)


def secrecy_checks(name, scn):
    """C3 S8.3 / S15: the engine's review of A's inventions at T=5 and at T=12, 13 is unchanged on a copy whose other
    bodies' findings, inventions and knows, definitions A does not know, law rows and grades all differ (A's own rows
    kept)."""
    import copy
    snaps = {}

    def obs(i, kind, res, world):
        if world.tick_now in (4, 11, 12) and kind in ("tick", "accept"):
            snaps[world.tick_now] = copy.deepcopy(world)
    run_scenario(load_scenario(scenario_path(name)), obs)
    for T in (5, 12, 13):
        base = snaps[T - 1]
        w1, w2 = copy.deepcopy(base), copy.deepcopy(base)
        # perturb w2: other bodies' findings (one that would be A's missing evidence), inventions and knows; a
        # definition A does not know with the content of A's DUPLICATE; every law row and every grade
        for (a, f_), r in list(w2.control.rows("finding")):
            if a != RA_:
                w2.control.delete("finding", [a, f_])
        fake = {"actorId": RB_, "findingId": "f" * 24, "method": "heat", "place": "centre", "inputs": {"grain": "14"},
                "outputs": {"ore": "4"}, "x": "7", "y": "4", "tick": "1"}
        w2.control.put("finding", [RB_, "f" * 24], fake)
        for k, r in list(w2.control.rows("invention")):
            if r["actor"] != RA_:
                w2.control.put("invention", k, dict(r, status="rejected", reasons=[{"code": "LIMIT", "step": None,
                                                                                      "detail": None}]))
        for (a, d_), r in list(w2.control.rows("know")):
            if a != RA_:
                w2.control.delete("know", [a, d_])
        w2.control.put("know", [RC_, "d/" + "e" * 24], {"actorId": RC_, "defId": "d/" + "e" * 24, "tick": "1",
                                                        "via": "invented", "contract": None})
        w2.control.put("def", "d/" + "e" * 24, {
            "defId": "d/" + "e" * 24, "inventor": RC_, "nameB64": "eA==", "place": "centre", "inputs": {"grain": "7"},
            "outputs": {"ore": "2"}, "steps": [{"kind": "method", "method": "heat", "inputs": {"grain": "7"},
                                                 "outputs": {"ore": "2"}}], "methods": ["heat"], "flatSteps": "1",
            "createdTick": "1", "invention": "i/" + "e" * 24})
        for k, r in list(w2.state.rows("law")):
            w2.state.delete("law", k)
        for k, r in list(w2.state.rows("site")):
            w2.state.put("site", k, dict(r, grade="9"))
        w1._research_phase(T)
        w2._research_phase(T)
        mine1 = {k: r for k, r in w1.control.rows("invention") if r["actor"] == RA_ and r["decideTick"] == str(T)}
        mine2 = {k: r for k, r in w2.control.rows("invention") if r["actor"] == RA_ and r["decideTick"] == str(T)}
        check(len(mine1) >= 1, "%s T=%d: A has decisions to compare" % (name, T))
        eq(mine2, mine1, "%s T=%d: A's review is unchanged when other bodies' rows, unknown definitions, laws and "
           "grades differ (C3 S8.3, S15)" % (name, T))
        eq({tuple(k): r for k, r in w2.control.rows("know") if k[0] == RA_},
           {tuple(k): r for k, r in w1.control.rows("know") if k[0] == RA_},
           "%s T=%d: A's know rows alike" % (name, T))


def check_g2_apply():
    name = "g2-apply"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B, C = RA_, RB_, RC_
    eq(codes_of(trace), [ACC, ACC, ACC, TICKED, ACC, ACC, ACC, TICKED, TICKED, ACC, NA, ACC, TICKED, TICKED, ACC, ACC,
                         INV, TICKED, TICKED, ACC, TICKED, ACC, TICKED, ACC, TICKED, ACC, ACC, TICKED, ACC, TICKED,
                         TICKED, TICKED, ACC, ACC, ACC, TICKED],
       name + ": codes (pB's APPLY on A under a work-only grant: NOT_AVAILABLE at acceptance, C3 S6; its SAY "
       "accepted; a malformed DefId INVALID)")
    k1 = cid_hand("pA", "k1")
    eq(world.control.get("contract", k1)["termState"], ["granted"], name + ": the work grant holds")
    o = golden["final"]["orders"]
    eq({k: (o[k]["status"], o[k]["reason"]) for k in ("o/8", "o/9", "o/10", "o/11", "o/13", "o/15", "o/16", "o/17",
                                                       "o/18", "o/19")},
       {"o/8": ("completed", None), "o/9": ("failed", NA), "o/10": ("failed", NA), "o/11": ("completed", None),
        "o/13": ("failed", "NO_REACTION"), "o/15": ("failed", INS), "o/16": ("completed", None),
        "o/17": ("completed", None), "o/18": ("failed", NA), "o/19": ("failed", NA)},
       name + ": pB's SAY on A; dA at the field (7,3): NA (place); an unknown id NA; dF at (7,3) (grade 6 >= 3); "
       "dF at (6,3) (grade 2 < grind,field's 3): NO_REACTION; with no ore INSUFFICIENT first; dA and dS at the "
       "centre; dF at the centre NA; C's dA NA (C does not know it)")
    dA, dS, dF = did_hand("pA", "dA"), did_hand("pA", "dS"), did_hand("pA", "dF")
    defs = golden["final"]["defs"]
    eq({d_: (defs[d_]["place"], defs[d_]["inputs"], defs[d_]["outputs"], defs[d_]["methods"]) for d_ in (dA, dS, dF)},
       {dA: ("centre", {"grain": "7"}, {"ore": "2"}, ["heat"]),
        dS: ("centre", {"grain": "9"}, {"grain": "2", "ore": "2"}, ["heat"]),
        dF: ("field", {"ore": "1"}, {"wood": "1"}, ["grind"])}, name + ": the three definitions")
    # ledger (C3 S6.1): APPLY gross: grain sinks.transform 7 (dA) + 9 (dS), sources.transform 2 (dS); ore sinks 1 (dF),
    # sources 2 + 2; wood sources 1 (dF).  Experiments: grain 7, ore 1.
    eq(led_research(golden), {"grain": (2, 7, 16), "ore": (4, 1, 1), "wood": (1, 0, 0)},
       name + ": the transform ledger is gross: dS's grain is taken (9) and given (2), not netted")
    eq(golden["final"]["balances"][A], {"coin": "140", "grain": "39", "ore": "4", "tools": "1", "wood": "1"},
       name + ": A: grain 60 - 7 - 7 - 9 + 2, ore 10 - 1 - 1 - 8 + 2 + 2, wood 1")
    d15 = [d for d in world.deltas if d["cause"]["orderId"] == "o/17"][0]
    eq(sorted((c["key"], c["before"]["qty"], c["after"]["qty"]) for c in d15["changes"] if c["table"] == "balance"),
       [([A, "grain"], "46", "39"), ([A, "ore"], "2", "4")], name + ": dS's delta: grain 46 - 9 + 2 = 39, ore + 2")
    ticks = {int(tr["head"]["tick"]): tr["executed"] for tr in trace if tr["kind"] == "tick"}
    eq((ticks[10], ticks[11]), ([failed("j/13/0", "NO_REACTION")], [ok2("j/14/0", 8), failed("j/15/0", INS)]),
       name + ": T=10 NO_REACTION with ore held; T=11 the ore given away first, then INSUFFICIENT (before the reaction)")
    w1 = [tr for tr in trace if tr["kind"] != "tick"][7]
    eq((w1["code"], w1["result"]), (NA, {"code": NA}), name + ": the work-only APPLY: nothing but the code")


def check_g2_forget():
    name = "g2-forget"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B = RA_, RB_
    codes = codes_of(trace)
    eq(codes[:21], [ACC, ACC, TICKED, ACC, ACC, NA, NA, INV, INV, INV, TICKED, TICKED, TICKED, TICKED, ACC, TICKED,
                    ACC, ACC, ACC, NA, TICKED],
       name + ": codes: B's definition is no know row of A, no such finding: NOT_AVAILABLE; both, neither, 23 digits: "
       "INVALID; the second forget of the finding: NOT_AVAILABLE")
    eq(codes[-9:], [ACC, TICKED, TICKED, TICKED, ACC, ACC, TICKED, TICKED, TICKED], name + ": the tail")
    dA = did_hand("pA", "dA")
    o = golden["final"]["orders"]
    eq((o["o/5"]["status"], o["o/7"]["status"], o["o/7"]["reason"]), ("completed", "failed", NA),
       name + ": dA applied at T=6; after the forget at t=6 its APPLY at T=7 is NOT_AVAILABLE")
    eq((dA in golden["final"]["defs"], golden["final"]["knows"].get(A), golden["final"]["findings"].get(A)),
       (True, None, None), name + ": the def row stays; A's know and finding rows are gone (C3 S8.4)")
    inv = golden["final"]["inventions"]
    x65, x65b = inv[iid_hand("pB", "x65")], inv[iid_hand("pB", "x65b")]
    R = {"code": "LIMIT", "step": None, "detail": None}
    eq(((x65["status"], x65["reasons"], x65["decideTick"]), (x65b["status"], x65b["reasons"], x65b["decideTick"])),
       (("rejected", [R], "58"), ("accepted", [], "61")),
       name + ": the 65th LIMIT at T=58; after forgetting one composition the same proposal is accepted at T=61")
    eq((len(golden["final"]["knows"][B]), did_hand("pB", "u0") in golden["final"]["knows"][B],
        did_hand("pB", "u0") in golden["final"]["defs"]), (64, False, True),
       name + ": B knows 64 again; u0 forgotten, its def row kept")
    eq(ritems(golden, A, ("accepted", "rejected")), [(5, "accepted", iid_hand("pA", "dA"), dA, None, "wake")],
       name + ": a forget writes no item")


def check_g2_teach():
    name = "g2-teach"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    r_world_facts(name, scn, im)
    A, B, C, D = RA_, RB_, RC_, RD_
    eq(codes_of(trace), [ACC, TICKED, ACC, TICKED, TICKED, TICKED, TICKED] + [ACC] * 6 + [INV] * 5 + [TICKED] +
       [ACC] * 6 + [TICKED, ACC, ACC, TICKED, TICKED, TICKED],
       name + ": codes: from == to, from no party, a malformed def, a spec with an unknown place or coin: INVALID")
    dA = did_hand("pA", "dA")
    k = {n: cid_hand(p_, n) for p_, n in (("pA", "k1"), ("pC", "k2"), ("pA", "k3"), ("pA", "k4"), ("pA", "k5"),
                                          ("pA", "k6"))}
    cs = golden["final"]["contracts"]
    eq({n: (cs[c]["status"], cs[c]["reason"], cs[c]["termState"], cs[c]["activeTick"], cs[c]["endTick"])
        for n, c in k.items()},
       {"k1": ("completed", None, ["done", "paid", "taught"], "6", "6"),
        "k2": ("failed", NA, ["open"], None, "6"), "k3": ("failed", NA, ["open"], None, "6"),
        "k4": ("completed", None, ["taught"], "7", "7"), "k5": ("cancelled", None, ["void"], "7", "8"),
        "k6": ("completed", None, ["taught"], "7", "10")},
       name + ": k1 pay and teach in term order at the activation; k2 C does not know dA, k3 the spec differs: failed "
       "at the activation (C3 S10); k4 B knows already: taught; k5 cancelled: void; k6 after 3: T=10")
    eq(golden["final"]["knows"], {
        A: {dA: {"actorId": A, "defId": dA, "tick": "5", "via": "invented", "contract": None}},
        B: {dA: {"actorId": B, "defId": dA, "tick": "6", "via": "taught", "contract": k["k1"]}},
        C: {dA: {"actorId": C, "defId": dA, "tick": "10", "via": "taught", "contract": k["k6"]}}},
       name + ": B taught by k1 (k4 adds no row); C by k6; D never")
    tl = lambda a: [i for i in citems(golden, a) if i[2] == "taught"]                       # noqa: E731
    eq((tl(A), tl(B), tl(C), tl(D)),
       ([(6, k["k1"], "taught", "2", {"def": dA, "to": B}), (7, k["k4"], "taught", "0", {"def": dA, "to": B}),
         (10, k["k6"], "taught", "0", {"def": dA, "to": C})],
        [(6, k["k1"], "taught", "2", {"def": dA, "to": B}), (7, k["k4"], "taught", "0", {"def": dA, "to": B})],
        [(10, k["k6"], "taught", "0", {"def": dA, "to": C})], []),
       name + ": taught items to every party, detail {def, to}")
    eq([i for i in citems(golden, D) if i[1] == k["k5"]],
       [(6, k["k5"], "offered", None, {"proposer": A, "parties": [A, D], "acceptBy": "20",
                                       "terms": [{"kind": "teach", "from": A, "to": D, "def": dA, "after": "5",
                                                  "spec": None}]}),
        (6, k["k5"], "accepted", None, D), (7, k["k5"], "activated", None, None), (8, k["k5"], "void", "0", None),
        (8, k["k5"], "cancelled", None, None)], name + ": k5's items to D: the open teach void at the cancel")
    eq(golden["final"]["balances"][A]["coin"], "205", name + ": A paid 5 coin by k1")


def check_g2_contract_items_once():
    name = "g2-contract-items-once"
    scn, golden, world, trace = run_g2(name)
    im = IndepMap(scn["seed"], scn["params"])
    g2_generic_checks(name, scn, golden, world, trace, im)
    A, B = RA_, RB_
    eq(codes_of(trace), [ACC, TICKED, ACC, TICKED, ACC, ACC, TICKED, ACC, ACC, ACC, NA, TICKED, TICKED, TICKED],
       name + ": codes: a teach to an organisation is NOT_AVAILABLE (C3 S10)")
    G = oid_hand("pA", "g1")
    kg = "c/" + sha(b'["contract-id",' + jcs([G, qid_hand("pA", "p2")]) + b']')[:24]
    ka = cid_hand("pA", "ka")
    offer_g = {"proposer": G, "parties": [G, A], "acceptBy": "9",
               "terms": [{"kind": "deposit", "party": A, "resource": "coin", "qty": "2"},
                         {"kind": "pay", "to": G, "resource": "coin", "qty": "2", "after": "0", "onDelivery": None,
                          "onBreach": None}]}
    offer_a = {"proposer": A, "parties": [A, G], "acceptBy": "9",
               "terms": [{"kind": "deposit", "party": A, "resource": "coin", "qty": "1"},
                         {"kind": "pay", "to": G, "resource": "coin", "qty": "1", "after": "0", "onDelivery": None,
                          "onBreach": None}]}
    common = [(4, kg, "activated", None, None), (4, kg, "paid", "1", {"to": G, "resource": "coin", "qty": "2"}),
              (4, kg, "completed", None, None), (4, ka, "accepted", None, G), (5, ka, "activated", None, None),
              (5, ka, "paid", "1", {"to": G, "resource": "coin", "qty": "1"}), (5, ka, "completed", None, None)]
    eq(citems(golden, A), [(3, kg, "offered", None, offer_g), (3, kg, "accepted", None, A)] + common,
       name + ": A, a party and a member: every item once; kg's offered (G proposes, A is named); not ka's (A proposes)")
    eq(citems(golden, B), [(3, kg, "accepted", None, A), (3, ka, "offered", None, offer_a)] + common,
       name + ": B, a member only: kg's offered not (members get it only when named), ka's offered (G is named)")
    lv = {(it["contract"], it["event"]): it["attention"] for a in (A, B) for it in golden["final"]["exp"][a]
          if it["kind"] == "contract"}
    eq((lv[(kg, "offered")], lv[(ka, "offered")], lv[(kg, "paid")]), ("wake", "wake", "notify"),
       name + ": offered one level up, the rest at attention.contract")
    eq((golden["final"]["contracts"][kg]["status"], golden["final"]["contracts"][ka]["status"],
        golden["final"]["balances"][G]["coin"], golden["final"]["balances"][A]["coin"]),
       ("completed", "completed", "3", "197"), name + ": both completed; G holds 3 coin")


def unit_checks_c3():
    """C3 on direct calls: Parameters, structure, the second derivation of the laws over several worlds, the
    finding and knowledge limits, the BUSY count of dead bodies, a teach to a full body."""
    base = m.strict_parse(G2_PARAMS_CANON)
    for k, v, ok_ in (("lawPerMille", "1000", True), ("lawPerMille", "1001", False), ("lawLossPerMille", "1001", False),
                      ("maxLawQty", "0", False), ("maxLawQty", "16", True), ("maxLawQty", "17", False),
                      ("reviewTicks", "0", False), ("reviewTicks", "51840", True), ("reviewTicks", "51841", False),
                      ("reviewPerStep", "0", True), ("reviewPerStep", "51841", False), ("lawPerMille", "-1", False)):
        p_ = json.loads(json.dumps(base))
        p_["research"][k] = v
        try:
            m.validate_params_g2(p_)
            got = True
        except m.GenesisError:
            got = False
        eq(got, ok_, "research.%s = %s %s (C3 S2)" % (k, v, "valid" if ok_ else "INVALID_PARAMS"))
    p_ = json.loads(json.dumps(base))
    del p_["research"]
    try:
        m.validate_params_g2(p_)
        check(False, "a g2-params-v10 without research is rejected")
    except m.GenesisError as e:
        eq(e.stage, "params", "research is required (C3 S2)")
    # the second derivation (expect_g2.laws_of, hashlib only) against the engine's genesis rows
    small = load_scenario(scenario_path("g2-law-genesis-a"))["params"]
    n = 0
    for s_ in ("1", "2", "3", "4", "5", "6", "9", "a"):
        for lpm, loss, mq in ((500, 500, 12), (1000, 1000, 3), (250, 0, 16), (1000, 200, 1)):
            p_ = json.loads(json.dumps(small))
            p_["research"].update(lawPerMille=str(lpm), lawLossPerMille=str(loss), maxLawQty=str(mq))
            try:
                w = m.World(seed_tail(s_), p_)
            except m.GenesisError:
                continue
            eq({a + "," + b: r for (a, b), r in w.state.rows("law")}, laws_of(seed_tail(s_), lpm, loss, mq),
               "laws of seed ..%s with (%d, %d, %d): the engine equals the second derivation" % (s_, lpm, loss, mq))
            n += 1
    check(n >= 20, "the laws compared over %d worlds" % n)
    # structure (C3 S6, S8.1, S8.4, S10), on the r14 family
    lim = base["limits"]

    def ok(payload):
        try:
            m.check_structure(payload, lim, "r14", 10, 280, 5, 1, 1, {"maxParties": 4, "maxTerms": 16, "maxTicks": 20,
                                                                    "maxLivePerPrincipal": 8})
            return True
        except m.DeclError:
            return False
    cmd_ = lambda op: {"schema": "command-v1", "key": "k", "actor": "n/0/0", "expiresTick": "9",          # noqa: E731
                       "plan": [{"after": "0", "ops": [op]}]}
    D24 = "d/" + "0" * 24
    for op, want in (({"kind": "ASSAY"}, True), ({"kind": "ASSAY", "x": "1"}, False),
                     ({"kind": "EXPERIMENT", "method": "soak", "inputs": {"ore": "16"}}, True),
                     ({"kind": "EXPERIMENT", "method": "soak", "inputs": {"ore": "16", "grain": "1", "wood": "2",
                                                                         "tools": "3"}}, True),
                     ({"kind": "EXPERIMENT", "method": "soak", "inputs": {"ore": "0"}}, False),
                     ({"kind": "EXPERIMENT", "method": "soak", "inputs": {"ore": "01"}}, False),
                     ({"kind": "EXPERIMENT", "method": "Soak", "inputs": {"ore": "1"}}, False),
                     ({"kind": "EXPERIMENT", "method": "soak", "inputs": []}, False),
                     ({"kind": "EXPERIMENT", "method": "soak"}, False),
                     ({"kind": "APPLY", "def": D24}, True), ({"kind": "APPLY", "def": "d/" + "0" * 23}, False),
                     ({"kind": "APPLY", "def": "d/" + "A" * 24}, False), ({"kind": "APPLY", "def": "i/" + "0" * 24}, False)):
        eq(ok(cmd_(op)), want, "op structure %r (C3 S6)" % (op,))
    two = {"schema": "command-v1", "key": "k", "actor": "n/0/0", "expiresTick": "9",
           "plan": [{"after": "0", "ops": [{"kind": "ASSAY"}, {"kind": "APPLY", "def": D24}]}]}
    eq(ok(two), False, "two of the C3 body ops in one stage: INVALID (C3 S6, P3 S3.4)")
    INV_ = lambda **kw: dict({"schema": "invent-v1", "key": "i", "actor": "n/0/0", "nameB64": "aGk=",     # noqa: E731
                              "place": "centre", "inputs": {"grain": "7"}, "outputs": {"ore": "2"},
                              "steps": [{"kind": "method", "method": "heat", "inputs": {"grain": "7"},
                                         "outputs": {"ore": "2"}}]}, **kw)
    for env, want, label in ((INV_(), True, "a good invention"),
                             (INV_(nameB64=b64_of("x" * 64)), True, "a 64-byte name"),
                             (INV_(nameB64=b64_of("x" * 65)), False, "a 65-byte name"),
                             (INV_(nameB64="aGk"), False, "a non-canonical name"),
                             (INV_(inputs={"grain": "1000"}), False, "a bag value 1000 > maxBagQty"),
                             (INV_(inputs={"grain": "999"}), True, "a bag value 999"),
                             (INV_(steps=[{"kind": "use", "def": D24, "times": "9"}] * 8), True, "eight use steps x 9"),
                             (INV_(steps=[{"kind": "use", "def": D24, "times": "9"}] * 9), False, "nine steps"),
                             (INV_(steps=[{"kind": "use", "def": D24, "times": "0"}]), False, "times 0"),
                             (INV_(steps=[{"kind": "use", "def": D24, "times": "1", "x": "1"}]), False, "a use step field"),
                             (INV_(steps=[{"kind": "make", "def": D24}]), False, "an unknown step kind"),
                             (INV_(outputs={"coin": "1"}), False, "coin in a bag"),
                             (dict(INV_(), extra="1"), False, "an unknown field")):
        eq(ok(env), want, "invent-v1: " + label + " (C3 S8.1)")
    FG = lambda **kw: dict({"schema": "forget-v1", "key": "f", "actor": "n/0/0", "def": None, "finding": None}, **kw)  # noqa
    for env, want, label in ((FG(def_=None), False, "a stray field"), (FG(), False, "neither"),
                             (FG(**{"def": D24}), True, "a def"), (FG(finding="a" * 24), True, "a finding"),
                             (FG(finding="A" * 24), False, "an upper-case finding"),
                             (FG(**{"def": D24, "finding": "a" * 24}), False, "both")):
        eq(ok(env), want, "forget-v1: " + label + " (C3 S8.4)")
    # finding limit (maxFindings 256) on planted rows: a complete experiment adds no row and observes finding null
    scn = load_scenario(scenario_path("g2-experiment"))
    w = m.World(scn["seed"], scn["params"])
    for i in range(256):
        w.control.put("finding", [RA_, "%024x" % i], {"actorId": RA_, "findingId": "%024x" % i, "method": "heat",
                                                     "place": "centre", "inputs": {"grain": str(i % 16 + 1)},
                                                     "outputs": {"ore": "1"}, "x": "7", "y": "4", "tick": "0"})
    w.accept("pA", {"schema": "command-v1", "key": "q", "actor": RA_, "expiresTick": "9",
                    "plan": [{"after": "0", "ops": [{"kind": "EXPERIMENT", "method": "heat", "inputs": {"grain": "7"}}]}]})
    w.tick()
    obs_ = [r for (a, s_), r in w.control.rows("exp") if a == RA_ and r["kind"] == "research"]
    eq((len(w.findings_of(RA_)), obs_[-1]["detail"]["outcome"], obs_[-1]["detail"]["finding"]), (256, "complete", None),
       "at maxFindings a complete experiment writes no row and observes finding null (C3 S7.1, S9)")
    # BUSY counts only the reviewing proposals of p's living bodies (C3 S8.1), on planted rows
    w = m.World(scn["seed"], scn["params"])
    for i in range(4):
        w.control.put("invention", "i/%024x" % i, {"inventionId": "i/%024x" % i, "actor": RB_, "nameB64": "aGk=",
                                                   "place": "centre", "inputs": {"grain": "7"}, "outputs": {"ore": "2"},
                                                   "steps": [], "openedTick": "1", "decideTick": "99",
                                                   "status": "reviewing", "reasons": [], "def": None})
    w.control.put("muse", RB_, dict(w.control.get("muse", RB_), owner="pA"))
    env = {"schema": "invent-v1", "key": "z", "actor": RA_, "nameB64": "aGk=", "place": "centre",
           "inputs": {"grain": "7"}, "outputs": {"ore": "2"},
           "steps": [{"kind": "method", "method": "heat", "inputs": {"grain": "7"}, "outputs": {"ore": "2"}}]}
    eq(w.accept("pA", env)["code"], BUSY, "four reviewing proposals of p's living body B: BUSY")
    w.state.put("body", RB_, dict(w.state.get("body", RB_), end="1"))
    eq(w.accept("pA", env)["code"], ACC, "once B's body ended (E >= end) its proposals no longer count (C3 S8.1)")
    # a teach to a body at maxKnown is void (C3 S10), on planted know rows
    w = m.World(scn["seed"], scn["params"])
    dd = {"defId": D24, "inventor": RA_, "nameB64": "aGk=", "place": "centre", "inputs": {"grain": "7"},
          "outputs": {"ore": "2"}, "steps": [], "methods": ["heat"], "flatSteps": "1", "createdTick": "0",
          "invention": "i/" + "0" * 24}
    w.control.put("def", D24, dd)
    w.control.put("know", [RA_, D24], {"actorId": RA_, "defId": D24, "tick": "0", "via": "invented", "contract": None})
    for i in range(64):
        w.control.put("know", [RB_, "d/%024x" % (i + 1)], {"actorId": RB_, "defId": "d/%024x" % (i + 1), "tick": "0",
                                                          "via": "invented", "contract": None})
    con = {"schema": "contract-v1", "key": "t", "actor": RA_, "parties": [RA_, RB_], "acceptBy": "5",
           "terms": [{"kind": "teach", "from": RA_, "to": RB_, "def": D24, "after": "0", "spec": None}]}
    eq(w.accept("pA", con)["code"], ACC, "a teach offer")
    eq(w.accept("pB", {"schema": "accept-v1", "key": "u", "actor": RB_, "contract": m.World.contract_id("pA", "t")})["code"],
       ACC, "accepted")
    w.tick()
    eq(w.control.get("contract", m.World.contract_id("pA", "t"))["termState"], ["void"],
       "a teach to a body that knows maxKnown definitions is void (C3 S10)")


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
    unit_checks_g2()
    check_g2_genesis()
    check_g2_terrain()
    check_g2_work()
    check_g2_growth()
    check_g2_daily()
    check_g2_craft()
    check_g2_ledger()
    check_g2_mind_basic()
    check_g2_mind_path()
    check_g2_mind_tie()
    check_g2_mind_tie_alias()
    check_g2_mind_fail()
    check_g2_mind_external()
    check_g2_mind_limits()
    check_g2_mind_limits_span()
    check_g2_mind_limits_rest()
    check_g2_market_basic()
    check_g2_market_price()
    check_g2_market_depth()
    check_g2_belief()
    check_g2_market_learn()
    check_g2_mind_trade()
    check_g2_arbitrage()
    check_g2_price_cap()
    check_g2_market_ceiling()
    check_g2_pop_basic()
    check_g2_pop_work()
    check_g2_pop_goods()
    check_g2_pop_migrate()
    check_g2_tax()
    check_g2_tax_wealth()
    check_g2_rumour()
    check_g2_year_small()
    check_g2_incarnate()
    check_g2_say()
    check_g2_routine()
    check_g2_attention()
    check_g2_budget_pools()
    check_g2_pace_structure()
    check_g2_pace_parallel()
    check_g2_exhausted()
    check_g2_routine_every()
    check_g2_routine_maxruns()
    check_g2_craftsell()
    check_g2_buymat()
    check_g2_trade_spendable()
    check_g2_head_tax_zero()
    check_g2_contract_exchange()
    check_g2_contract_unfunded()
    check_g2_contract_delivery()
    check_g2_contract_grant()
    check_g2_contract_cancel()
    check_g2_contract_limits()
    check_g2_contract_collateral()
    check_g2_contract_offer_attention()
    check_g2_org_found()
    check_g2_org_vote()
    check_g2_org_treasury()
    check_g2_org_contract()
    check_g2_org_limits()
    check_g2_law_genesis()
    check_g2_assay()
    check_g2_experiment()
    check_g2_invent()
    check_g2_apply()
    check_g2_forget()
    check_g2_teach()
    check_g2_contract_items_once()
    unit_checks_c3()
    adhoc_checks_c2()
    adhoc_checks_c1()
    adhoc_checks_p4()
    adhoc_checks_g2()
    adhoc_checks_p2()
    if FAILURES:
        print("selfcheck: %d of %d checks FAILED" % (len(FAILURES), CHECKS))
        return 1
    print("selfcheck: all %d checks passed%s" % (CHECKS, " (--quick)" if QUICK else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
