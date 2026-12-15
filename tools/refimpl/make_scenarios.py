"""Writes the scenario INPUT files fixtures/scenarios/<name>.json (profile v2 S10).

    python tools/refimpl/make_scenarios.py

The scenarios are authored here (as data) so that the nested escaping of the
acceptRaw texts is generated rather than typed by hand.  The files are pure
ASCII, contain no JSON numbers and no duplicate keys, so every JSON parser
(strict or lenient) reads them identically.

The G1 Parameters (profile S4.1) are embedded below rather than read from
fixtures/g1/params.json: that file is maintained elsewhere.  selfcheck.py checks
the embedded copy against hand-typed canonical bytes (and against the fixture
file once it carries g1-params-v2).
"""
import copy
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

import mwref  # noqa: E402

G1_SEED = "0" * 64
G1_PARAMS = {
    "schema": "g1-params-v2", "width": "3", "height": "2", "resource": "grain",
    "balances": {"A": "10", "B": "0", "G": "0"},
    "lifespanEnd": "1000",
    "principals": {"pA": ["A"], "pB": ["B"]},
    "limits": {"maxStages": "8", "maxOpsPerStage": "8", "maxSpanTicks": "64",
               "maxCommandBytes": "8192", "rootBudget": "128", "tickBudget": "128",
               "maxLiveOrdersPerPrincipal": "16", "maxAdmissionsPerPrincipalPerTick": "4"}}


def variant(**changes):
    p = copy.deepcopy(G1_PARAMS)
    for k, v in changes.items():
        if k == "limits":
            p["limits"].update(v)
        else:
            p[k] = v
    return p


def TR(to, qty, resource="grain"):
    return {"kind": "TRANSFER", "to": to, "resource": resource, "qty": qty}


def MV(x, y):
    return {"kind": "MOVE", "toX": x, "toY": y}


def cmd(key, actor, expires, *stages):
    """stages: (after, [ops]) tuples."""
    return {"schema": "command-v1", "key": key, "actor": actor, "expiresTick": expires,
            "plan": [{"after": after, "ops": ops} for after, ops in stages]}


def cancel(key, target_key):
    return {"schema": "cancel-v2", "key": key, "targetKey": target_key}


def acc(principal, payload):
    return {"op": "accept", "as": principal, "payload": payload}


def raw(principal, text):
    return {"op": "acceptRaw", "as": principal, "utf8": text}


def tick(n):
    return {"op": "tick", "count": str(n)}


K1 = cmd("k1", "A", "9", ("0", [TR("B", "3")]), ("4", [TR("G", "2")]))
K2 = cmd("k2", "A", "9", ("0", [TR("B", "8")]))

K1_TEXT = ('{"schema":"command-v1","key":"k1","actor":"A","expiresTick":"9","plan":['
           '{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"3"}]},'
           '{"after":"4","ops":[{"kind":"TRANSFER","to":"G","resource":"grain","qty":"2"}]}]}')

SCENARIOS = []


def scenario(name, steps, seed=None, params=None, world_id=None):
    scn = {"name": name, "seed": seed or G1_SEED,
           "params": params or copy.deepcopy(G1_PARAMS), "steps": steps}
    if world_id is not None:
        scn["worldId"] = world_id
    SCENARIOS.append(scn)


# ---- s1-genesis: G1 only ---------------------------------------------------
scenario("s1-genesis", [])

# ---- s2-baseline: k1 then k2 at tick 0, six ticks ---------------------------
scenario("s2-baseline", [acc("pA", K1), acc("pA", K2), tick(6)])

# ---- s3-reversed: k2 then k1 -------------------------------------------------
scenario("s3-reversed", [acc("pA", K2), acc("pA", K1), tick(6)])

# ---- s4-overdraw -------------------------------------------------------------
BIG = "9223372036854775807"          # 2^63 - 1 (largest IntString)
TOO_BIG = "9223372036854775808"      # 2^63
scenario("s4-overdraw", [
    # (a) one stage A->B 6 and A->G 6; (b) two stages 6 then 6
    acc("pA", cmd("ka", "A", "9", ("0", [TR("B", "6"), TR("G", "6")]))),
    acc("pA", cmd("kb", "A", "9", ("0", [TR("B", "6")]), ("1", [TR("G", "6")]))),
    tick(2),
    # grammar violations: rejected before acceptance (AC-06)
    acc("pA", cmd("kx1", "A", "9", ("0", [{"kind": "BURN", "resource": "grain", "qty": "1"}]))),
    acc("pA", cmd("kx2", "A", "9", ("0", [TR("B", TOO_BIG)]))),
    acc("pA", cmd("kx3", "A", "9", ("0", [TR("B", "-1")]))),
    acc("pA", cmd("kx4", "A", "9", ("0", [TR("B", "0")]))),
    acc("pA", cmd("kx5", "A", "9", ("0", [TR("B", "01")]))),
    # largest representable qty is well-formed: accepted, fails at execution
    acc("pA", cmd("kmax", "A", "9", ("0", [TR("B", BIG)]))),
    # control: 6 + 4 fits, both ops settle as one delta
    acc("pA", cmd("kc", "A", "9", ("0", [TR("B", "6"), TR("G", "4")]))),
    tick(2),
])

# ---- s5-budget: tickBudget 12, B funded ---------------------------------------
S5_PARAMS = variant(balances={"A": "10", "B": "10", "G": "0"}, limits={"tickBudget": "12"})
scenario("s5-budget", [
    # phase 1: head-of-line deferral, expiry of a deferred job
    acc("pA", cmd("a1", "A", "9", ("0", [TR("B", "1")]), ("1", [TR("G", "1")]))),
    acc("pB", cmd("b1", "B", "9", ("0", [TR("A", "1")]), ("1", [TR("G", "1")]))),
    acc("pA", cmd("a2", "A", "2", ("0", [TR("G", "1")]))),
    # cost(0) = 14 > tickBudget: rejected before acceptance
    acc("pA", cmd("big", "A", "9", ("0", [TR("B", "1")] * 6))),
    tick(1),
    acc("pB", cmd("b2", "B", "9", ("0", [TR("G", "1")]))),
    tick(2),
    # phase 2: cost(0) == tickBudget exactly; dueTick == expiresTick after a deferral
    acc("pA", cmd("a3", "A", "9", ("0", [TR("B", "1")] * 5))),
    acc("pB", cmd("b3", "B", "6", ("0", [TR("A", "1")]), ("1", [TR("A", "1")]))),
    tick(4),
    # phase 3: a deferred cancel job overtakes the stage job it cancels
    acc("pA", cmd("a4", "A", "20", ("0", [TR("G", "1")]), ("1", [TR("G", "1")]))),
    acc("pB", cmd("b4", "B", "20", ("0", [TR("G", "1"), TR("G", "1")]))),
    acc("pA", cancel("ca4", "a4")),
    tick(3),
    # phase 4 (S6.4 step 4(b)): b5 costs the whole budget (12) and completes; its cancel
    # is deferred behind it.  While that cancel is deferred pB's next cancel is BUSY; once
    # it has run (already_terminal) the same cancel is accepted.
    acc("pB", cmd("b5", "B", "20", ("0", [TR("A", "1")] * 5))),          # -> o/10
    acc("pB", cancel("cb5", "b5")),                                     # -> c/11
    tick(1),                                                            # b5 runs, c/11 deferred
    acc("pB", cmd("b6", "B", "20", ("0", [TR("G", "1")]), ("2", [TR("G", "1")]))),  # -> o/12
    acc("pB", cancel("cb6", "b6")),                                     # deferred cancel: BUSY
    tick(1),                                                            # c/11 first, then b6
    acc("pB", cancel("cb6", "b6")),                                     # -> c/13
    tick(2),
], params=S5_PARAMS)

# ---- s6-cancel (AC-13; cancel-v2 names the canceller's own live order) -------------
# Every refused cancel below is NOT_AVAILABLE with nothing else: another principal's
# key, a key nobody has, an own missing key, a cancel's key, an order whose cancel is
# pending, a completed order and a cancelled order (S6.4 step 3).
scenario("s6-cancel", [
    acc("pA", K1),                                   # pA k1 -> o/1
    tick(1),
    acc("pB", cancel("x1", "k1")),                   # another principal's key
    acc("pB", cancel("x2", "zz")),                   # a key nobody has: same answer
    acc("pA", cancel("c0", "zz")),                   # own key space, no such key
    acc("pA", {"schema": "cancel-v1", "key": "c8", "orderId": "o/1"}),   # v1 envelope
    acc("pA", cancel("c1", "k1")),                   # cancel before stage 1 runs -> c/2
    acc("pA", cancel("c1", "k1")),                   # identical re-send
    acc("pA", cancel("c1", "k2")),                   # same key, different body
    acc("pA", cancel("c9", "c1")),                   # the target is a cancel, not a command
    acc("pA", cancel("c5", "k1")),                   # k1's cancel is still pending
    tick(1),
    acc("pA", cancel("c1", "k1")),                   # identical re-send after execution
    acc("pA", cmd("k2", "A", "9", ("0", [TR("B", "1")]))),          # -> o/3
    tick(1),
    acc("pA", cancel("c2", "k2")),                   # cancel after completion
    acc("pA", cancel("c3", "k1")),                   # cancel of a cancelled order
    tick(3),
    acc("pA", cmd("k3", "A", "20", ("0", [TR("G", "1")]))),         # -> o/4
    acc("pA", cancel("c4", "k3")),                   # same tick as its target -> c/5;
    tick(1),                                         # k3 completes first: already_terminal
    # keys are per principal: pB's own k1, then pB's x1 (rejected above) again
    acc("pB", cmd("k1", "B", "30", ("0", [TR("G", "1")]), ("2", [TR("G", "1")]))),  # -> o/6
    tick(1),
    acc("pB", cancel("x1", "k1")),                   # now names pB's k1 -> c/7
    tick(2),
])

# ---- s7-move --------------------------------------------------------------------
# Variant: seed ...06 gives cell (1,1) impassable ((0,1) and (2,1) passable) under the
# g1 version 2 genDigest; principal pG -> G is added; lifespanEnd is 5.  m5 is sent one
# tick later than the other single moves so that pA stays within 4 admissions per tick.
S7_SEED = "0" * 63 + "6"
S7_PARAMS = variant(lifespanEnd="5", principals={"pA": ["A"], "pB": ["B"], "pG": ["G"]})
scenario("s7-move", [
    acc("pA", cmd("m1", "A", "20", ("0", [MV("2", "0")]))),     # straight, distance 2
    acc("pA", cmd("m2", "A", "20", ("0", [MV("-1", "0")]))),    # negative coordinate
    acc("pA", cmd("m3", "A", "20", ("0", [MV("1", "0")]))),     # adjacent: ok
    acc("pA", cmd("m4", "A", "20", ("0", [MV("2", "1")]))),     # diagonal, distance 2
    acc("pG", cmd("g1", "G", "20", ("0", [MV("0", "0")]))),     # org has no body
    tick(1),
    acc("pA", cmd("m5", "A", "20", ("0", [MV("1", "1")]))),     # impassable cell
    acc("pA", cmd("m6", "A", "20",
                  ("0", [MV("2", "0")]),
                  ("2", [MV("2", "1"), MV("2", "0")]),          # T=4: round trip
                  ("1", [MV("1", "0")]))),                      # T=5 == body.end
    acc("pB", cmd("n1", "B", "20", ("0", [MV("0", "0"), MV("0", "1")]))),
    tick(1),
    acc("pB", cmd("n2", "B", "20", ("0", [MV("0", "2")]))),     # y == height
    tick(4),
], seed=S7_SEED, params=S7_PARAMS)

# ---- s8-idempotency ---------------------------------------------------------------
K1_REORDERED = (
    ' \t{\r\n  "plan": [ {"ops":[{"qty":"3","resource":"grain","to":"B","kind":"TRANSFER"}],'
    '"after":"0"},\n            {"ops":[{"qty":"2","to":"G","kind":"TRANSFER",'
    '"resource":"grain"}],"after":"4"} ],\n  "expiresTick" : "9", "actor":"A",'
    ' "key":"k\\u0031", "schema":"command-v1"\n}\n')
ONE = '"plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain","qty":"1"}]}]'
K1_OTHER = cmd("k1", "A", "9", ("0", [TR("B", "4")]), ("4", [TR("G", "2")]))
scenario("s8-idempotency", [
    acc("pA", K1),
    acc("pA", K1),                                   # identical re-send
    raw("pA", K1_REORDERED),                         # same value, other bytes
    acc("pA", K1_OTHER),                             # same key, different body
    acc("pB", K1),                                   # keys are per principal
    raw("pA", '{"schema":"command-v1","key":"k-num","actor":"A","expiresTick":"9",'
              '"plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B","resource":"grain",'
              '"qty":3}]}]}'),                       # JSON number token
    raw("pA", '{"schema":"command-v1","key":"k-dup","key":"k-dup","actor":"A",'
              '"expiresTick":"9",' + ONE + '}'),     # duplicate key, equal values
    raw("pA", '{"schema":"command-v1","key":"k-dup2","k\\u0065y":"k-dup2","actor":"A",'
              '"expiresTick":"9",' + ONE + '}'),     # duplicate key after unescaping
    raw("pA", '{"schema":"command-v1","key":"k-nfc","actor":"A","expiresTick":"9",'
              '"plan":[{"after":"0","ops":[{"kind":"TRANSFER","to":"B",'
              '"resource":"e\\u0301","qty":"1"}]}]}'),   # non-NFC string (e + U+0301)
    raw("pA", '{"schema":"command-v1","key":"\\ud800","actor":"A","expiresTick":"9",'
              + ONE + '}'),                          # lone surrogate escape
    raw("pA", K1_TEXT[:-1] + ',"note":"x"}'),        # unknown field (key k1 exists)
    raw("pA", chr(0xFEFF) + K1_TEXT),                   # byte order mark
    tick(6),
    acc("pA", K1),                                   # identical re-send after completion
    acc("pA", cmd("k9", "A", "9", ("0", [TR("B", "3")]), ("4", [TR("G", "2")]))),  # unreachable
    acc("pA", K1_OTHER),
])

# ---- x1-admission: per-principal limits and the check order (S6.4) -------------------
# Variant: pG -> G added, B funded, live orders 3 and admissions 2 per principal.
X1_PARAMS = variant(principals={"pA": ["A"], "pB": ["B"], "pG": ["G"]},
                    balances={"A": "10", "B": "10", "G": "0"},
                    limits={"maxLiveOrdersPerPrincipal": "3",
                            "maxAdmissionsPerPrincipalPerTick": "2"})


def two_stage(key, actor, to, after, expires="60"):
    return cmd(key, actor, expires, ("0", [TR(to, "1")]), (after, [TR(to, "1")]))


scenario("x1-admission", [
    # tick 0: structural limits (INVALID_DECLARATION, nothing counted)
    acc("pA", cmd("s9", "A", "100", ("0", [TR("B", "1")]), *[("1", [TR("B", "1")])] * 8)),
    acc("pA", cmd("o9", "A", "100", ("0", [TR("B", "1")] * 9))),
    acc("pA", cmd("sp", "A", "100", ("0", [TR("B", "1")]), ("65", [TR("B", "1")]))),
    acc("pA", cmd("rb", "A", "100", ("0", [TR("B", "1")] * 8), *[("1", [TR("B", "1")] * 8)] * 7)),
    acc("pA", two_stage("w1", "A", "B", "3")),                    # -> o/1
    acc("pA", two_stage("w2", "A", "B", "3")),                    # -> o/2; pA: 2 admissions
    acc("pA", two_stage("w3", "A", "B", "5")),                    # admission limit alone
    acc("pA", cancel("c1", "w1")),                                # cancels are limited too
    acc("pA", cancel("c0", "zz")),                                # target check precedes BUSY
    acc("pA", cmd("xb", "B", "60", ("0", [TR("A", "1")]))),       # authority precedes BUSY
    acc("pA", two_stage("w1", "A", "B", "3")),                    # idempotency precedes BUSY
    acc("pA", two_stage("w1", "A", "B", "4")),                    # ... KEY_REUSED as well
    acc("pA", cmd("o9b", "A", "100", ("0", [TR("B", "1")] * 9))), # structure precedes all
    acc("pB", two_stage("v1", "B", "G", "3")),                    # -> o/3: pB is not limited
    acc("pB", two_stage("v2", "B", "G", "3")),                    # -> o/4   by pA's activity
    acc("pG", cmd("u1", "G", "60", ("0", [TR("A", "1")]))),       # -> o/5
    tick(1),
    # tick 1: admissions start again from 0; live orders carry over
    acc("pA", two_stage("w3", "A", "B", "5")),                    # -> o/6; pA: 3 live orders
    acc("pA", two_stage("w4", "A", "B", "3")),                    # live-order limit alone
    acc("pA", two_stage("w9", "A", "B", "3", expires="5")),       # BUSY precedes reachability
    acc("pA", cancel("c1", "w1")),                                # -> c/7: cancels are not
    acc("pB", two_stage("v3", "B", "G", "3")),                    # -> o/8   limited by live orders
    acc("pG", cmd("u2", "G", "60", ("0", [TR("B", "1")]))),       # -> o/9
    tick(1),                                                      # c/7 cancels w1
    acc("pA", two_stage("w4", "A", "B", "3")),                    # -> o/10: room again
    acc("pA", two_stage("w5", "A", "B", "3")),                    # 3 live orders again: BUSY
    tick(2),                                                      # tick 4 completes w2
    acc("pA", cancel("c2", "w2")),                                # completed: NOT_AVAILABLE
    acc("pA", cancel("c3", "w3")),                                # -> c/11
    acc("pA", cancel("c4", "w3")),                                # w3's cancel is pending
    acc("pA", cancel("c5", "w4")),                                # -> c/12: 2 admissions
    acc("pA", two_stage("w5", "A", "B", "3")),                    # admission limit alone
    tick(1),                                                      # tick 5 runs both cancels
    acc("pA", two_stage("w5", "A", "B", "3")),                    # -> o/13
    tick(2),
], params=X1_PARAMS)

# ---- x2-intake: raw-input cap, invalid UTF-8, ids with a trailing newline -----------
# Variant: maxCommandBytes is 300 so that the padded inputs stay small.
X2_PARAMS = variant(limits={"maxCommandBytes": "300"})


def rawhex(principal, data):
    return {"op": "acceptRaw", "as": principal, "hex": bytes(data).hex()}


def padded(text, size):
    assert len(text) <= size
    return text + " " * (size - len(text))


def cancel_bytes(key_bytes):
    return b'{"schema":"cancel-v2","key":"' + key_bytes + b'","targetKey":"k1"}'


ONE_B = ("0", [TR("B", "1")])
scenario("x2-intake", [
    raw("pA", padded(K1_TEXT, 301)),                 # one byte over the raw cap
    raw("pA", padded(K1_TEXT, 300)),                 # exactly at the cap -> o/1
    raw("pA", padded(K1_TEXT, 301)),                 # the cap precedes the idempotency lookup
    raw("pA", padded(K1_TEXT, 300)),                 # identical re-send
    acc("pA", cmd("kbig", "A", "9", ("0", [TR("B", "1")] * 4))),   # canonical form > 300 bytes
    rawhex("pA", cancel_bytes(b"c\xff")),            # lone 0xFF
    rawhex("pA", cancel_bytes(b"\xc1\xa31")),        # overlong encoding of "c" (key "c1")
    rawhex("pA", cancel_bytes(b"\xed\xa0\x80")),     # UTF-8 encoded surrogate U+D800
    rawhex("pA", cancel_bytes(b"e\xcc\x81")),        # raw non-NFC: e + U+0301
    rawhex("pA", b"\xef\xbb\xbf" + cancel_bytes(b"c1")),   # byte order mark
    rawhex("pA", b""),                               # empty input
    rawhex("pA", cancel_bytes(b"c1")),               # well-formed bytes -> c/2
    rawhex("pA", cancel_bytes(b"c1")),               # identical re-send
    acc("pA", cmd("k2\n", "A", "9", ONE_B)),         # Id with a trailing newline
    acc("pA", cancel("c9", "k1\n")),
    acc("pA", cmd("k3", "A", "9\n", ONE_B)),         # IntString with a trailing newline
    acc("pA", cmd("k4", "A", "9", ("0", [TR("B", "1\n")]))),
    acc("pA", cmd("k" * 65, "A", "9", ONE_B)),       # 65-character Id
    acc("pA", cmd("k" * 64, "A", "9", ONE_B)),       # 64-character Id -> o/3
    raw("pA", "[" * 17 + "]" * 17),                  # nesting depth 17
    acc("pA\n", cmd("k5", "A", "9", ONE_B)),         # malformed principal
    tick(2),
], params=X2_PARAMS)

# ---- x3-rules-decision (profile S11) ----------------------------------------------------
X3_WORLD = "w-x3"
D_INPUT = {"question": "may-transfer", "actor": "A", "to": "B", "resource": "grain", "qty": "50"}


def envelope(request_id, world=X3_WORLD, result_world=None, observed="0", deadline="5",
             input_digest=None, result_digest=None, allowed="boolean", result_type="boolean",
             status="resolved", value=True, extra_result=None):
    digest = input_digest or mwref.H("decision-input-v1", D_INPUT)
    result = {"worldId": result_world or world, "requestId": request_id,
              "inputDigest": result_digest or digest,
              "providerId": "stub", "providerVersion": "1", "policyVersion": "p1",
              "status": status, "resultType": result_type, "value": value,
              "evidenceRefs": ["ev/1"]}
    if extra_result:
        result.update(extra_result)
    return {"schema": "decision-adoption-v1",
            "request": {"schemaVersion": "1", "worldId": world, "requestId": request_id,
                        "use": "exec-condition", "role": "judge", "subject": "A",
                        "observedTick": observed, "input": D_INPUT, "inputDigest": digest,
                        "allowedResultType": allowed, "deadlineTick": deadline},
            "result": result}


def adopt(payload):
    return {"op": "adopt", "payload": payload}


def switch(digest):
    return {"op": "switchRules", "rules": digest}


R1 = mwref.RULES_DIGEST          # r2 version 1
R2 = mwref.RULES_ALIAS_DIGEST    # r2 version 2 (S11.1 test alias)
scenario("x3-rules-decision", [
    adopt(envelope("d1")),                                        # resolved boolean
    adopt(envelope("d1")),                                        # same requestId again
    adopt(envelope("d1", value=False)),                           # ... whatever the content
    adopt(envelope("d1", observed="5")),                          # mismatch precedes duplicate
    adopt(envelope("d2", world="w-test")),                        # another world
    adopt(envelope("d2", result_world="w-test")),                 # result names another world
    adopt(envelope("d3", input_digest="ab" * 32)),                # digest is not H(input)
    adopt(envelope("d3", result_digest="ab" * 32)),               # result digest differs
    adopt(envelope("d4", result_type="choice", value="yes")),     # resultType != allowed
    adopt(envelope("d5", status="abstained", value=None)),
    adopt(envelope("d5", status="abstained", value=None, deadline="0")),
    adopt(envelope("d6", deadline="0")),                          # deadline already passed
    adopt(envelope("d7", value="yes")),                           # value is not a boolean
    adopt(envelope("d7", extra_result={"note": "x"})),            # unknown field
    acc("pA", cmd("big", "A", "9", ("0", [TR("B", "50")]))),      # what d1 "approved" -> o/1
    tick(1),
    switch("zz"),                                                 # not Hex64
    switch("1" * 64),                                             # not registered
    switch(R1),                                                   # already current
    acc("pA", K1),                                                # -> o/2
    switch(R2),                                                   # o/2 is pending
    tick(1),
    switch(R2),                                                   # o/2 is waiting
    tick(4),
    switch(R2),                                                   # quiescent
    switch(R2),
    acc("pA", cmd("k3", "A", "20", ("0", [TR("B", "1")]))),       # -> o/3, runs under the alias
    tick(1),
    adopt(envelope("d8", observed="7", deadline="8", allowed="score", result_type="score",
                   value="42")),                                  # t + 1 == deadlineTick
    adopt(envelope("d9", observed="7", deadline="7", allowed="score", result_type="score",
                   value="42")),
    switch(R1),                                                   # back to version 1
    tick(1),
], world_id=X3_WORLD)

# ---- x4-decision-ascii (profile S11.2: printable ASCII in the adoption envelope) -------------
# Every rejected envelope differs from the adopted one (step 8) in exactly one place, and
# its inputDigests are H(input) of its own input, so the ASCII rule is its only defect.
X4_WORLD = "w-x4"
JA_TEXT = "こんにちは"     # hiragana "konnichiwa": NFC, not ASCII
JA_KEY = "本文"                         # two kanji, used as an object key
ASCII_TEXT = "konnichiwa ~"                     # contains both ends, 0x20 and 0x7E


def x4_input(text, key="lines"):
    return {"question": "is-greeting", "utterance": {"lang": "ja", key: [text]}}


def jcs_text(value):
    """RFC 8785 text without the C1 domain check (valid for the strings used here)."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def x4_envelope(inp, world=X4_WORLD, role="judge", evidence=("ev/1",), digest=None):
    digest = digest or mwref.H("decision-input-v1", inp)
    return {"schema": "decision-adoption-v1",
            "request": {"schemaVersion": "1", "worldId": world, "requestId": "d1",
                        "use": "classification", "role": role, "subject": "A",
                        "observedTick": "0", "input": inp, "inputDigest": digest,
                        "allowedResultType": "choice", "deadlineTick": "3"},
            "result": {"worldId": world, "requestId": "d1", "inputDigest": digest,
                       "providerId": "stub", "providerVersion": "1", "policyVersion": "p1",
                       "status": "resolved", "resultType": "choice", "value": "greeting",
                       "evidenceRefs": list(evidence)}}


# A non-ASCII key is outside the C1 domain, so it cannot sit in an "adopt" payload of a
# (strict) scenario file and C1/H are undefined for it: the body goes in an adoptRaw step,
# with the RFC 8785 digest of its input so that the key is the only defect.
KEY_INPUT = x4_input(ASCII_TEXT, key=JA_KEY)
KEY_DIGEST = hashlib.sha256(jcs_text(["decision-input-v1", KEY_INPUT]).encode("utf-8")).hexdigest()
scenario("x4-decision-ascii", [
    adopt(x4_envelope(x4_input(JA_TEXT))),                       # hiragana deep inside input
    {"op": "adoptRaw",
     "utf8": jcs_text(x4_envelope(KEY_INPUT, digest=KEY_DIGEST))},  # kanji object key in input
    adopt(x4_envelope(x4_input("konnichiwa\u0007"))),            # U+0007 (C1 writes \u0007)
    adopt(x4_envelope(x4_input("konnichiwa\u007f"))),            # U+007F (C1 writes it raw)
    adopt(x4_envelope(x4_input(ASCII_TEXT), role="審判")),            # kanji role
    adopt(x4_envelope(x4_input(ASCII_TEXT), evidence=("ev/1", "証拠"))),  # kanji ref
    adopt(x4_envelope(x4_input(JA_TEXT), world="w-other")),       # other world AND hiragana
    adopt(x4_envelope(x4_input(ASCII_TEXT), world="w-other")),    # other world only
    adopt(x4_envelope(x4_input(ASCII_TEXT))),                    # ASCII text: adopted
    adopt(x4_envelope(x4_input(JA_TEXT))),                       # step 1 precedes duplicate lookup
    tick(1),
], world_id=X4_WORLD)

# ---- x5-fairness (S6.4, S8.3, AC-14) ---------------------------------------------------
# G1 as it is.  In each of four ticks pA sends the per-tick maximum (4): two
# commands and a cancel for each of them, and a fifth command is BUSY; pB then sends
# one command and is admitted every tick.  The tick budget (128) far exceeds the 20
# units spent per tick (2 x 7 + 2 x 1 + 4), so nothing is deferred.  selfcheck.py re-runs the scenario
# without pA's steps and compares pB's receipts.
X5_ROUNDS = 4
X5_STEPS = []
for r in range(1, X5_ROUNDS + 1):
    fa, fb = "f%da" % r, "f%db" % r
    X5_STEPS += [
        acc("pA", cmd(fa, "A", "60", ("0", [TR("G", "1")]), ("5", [TR("G", "1")]))),
        acc("pA", cmd(fb, "A", "60", ("0", [TR("G", "1")]), ("5", [TR("G", "1")]))),
        acc("pA", cancel("x%da" % r, fa)),
        acc("pA", cancel("x%db" % r, fb)),
        acc("pA", cmd("f%dc" % r, "A", "60", ("0", [TR("G", "1")]), ("5", [TR("G", "1")]))),
        acc("pB", cmd("b%d" % r, "B", "60", ("0", [MV("0", "0") if r % 2 else MV("1", "0")]))),
        tick(1),
    ]
X5_STEPS.append(tick(1))
scenario("x5-fairness", X5_STEPS)

# ---- x6-cancel-at-limit (S6.4 steps 3-4) ------------------------------------------------
# Variant: 2 live orders and 3 admissions per principal.  pA fills its live-order limit,
# is BUSY for a further command, still gets a cancel admitted, and once the cancel has run
# a new command is admitted.  Cancels of a finished order (cancelled or completed) and a
# second cancel while one is pending are NOT_AVAILABLE; a cancel over the admission limit
# is BUSY.  A cancel of a pending single-stage order sent in the same tick still meets an
# order that has already completed: already_terminal.
X6_PARAMS = variant(limits={"maxLiveOrdersPerPrincipal": "2",
                            "maxAdmissionsPerPrincipalPerTick": "3"})
scenario("x6-cancel-at-limit", [
    acc("pA", two_stage("a1", "A", "B", "3")),                    # -> o/1
    acc("pA", two_stage("a2", "A", "B", "3")),                    # -> o/2: 2 live orders
    acc("pA", two_stage("a3", "A", "B", "3")),                    # live-order limit: BUSY
    acc("pA", cancel("x1", "a1")),                                # -> c/3: 3 admissions
    acc("pA", cancel("x2", "a2")),                                # admission limit: BUSY
    acc("pA", cancel("x9", "a1")),                                # a1's cancel is pending
    acc("pB", cmd("b1", "B", "60", ("0", [MV("0", "0")]))),       # -> o/4: pB unaffected
    tick(1),                                                      # c/3 cancels a1
    acc("pA", two_stage("a3", "A", "B", "3")),                    # -> o/5: room again
    acc("pA", cancel("x1", "a1")),                                # identical re-send
    acc("pA", cancel("x4", "a1")),                                # a1 is cancelled
    acc("pA", cancel("x5", "a2")),                                # -> c/6
    acc("pA", cancel("x6", "a2")),                                # a2's cancel is pending
    acc("pA", cmd("a4", "A", "60", ("0", [TR("B", "1")]))),       # still 2 live orders: BUSY
    tick(1),                                                      # c/6 cancels a2
    acc("pA", cmd("a4", "A", "60", ("0", [TR("B", "1")]))),       # -> o/7 (single stage)
    tick(1),                                                      # a4 completes
    acc("pA", cancel("x7", "a4")),                                # a4 is completed
    acc("pA", cancel("x8", "a3")),                                # -> c/8
    tick(1),                                                      # c/8 cancels a3
    acc("pA", cmd("a5", "A", "60", ("0", [TR("B", "1")]))),       # -> o/9
    acc("pA", cancel("x10", "a5")),                               # -> c/10, order still pending
    tick(1),                                                      # a5 first: already_terminal
], params=X6_PARAMS)


# ==========================================================================================
# Phase 1 (phase1-rules-m1.md S8, -m2.md S8, -m3.md S9, -m4.md S10, -m5.md S5) and Phase 2 M1
# (phase2-rules-m1.md S10) and M3b (phase2-rules-m3.md S8), rebuilt for generator g2 version 10, rule bundle r14
# (phase3-rules-m3.md S14) with the same intent: the new genDigest redraws every map, ore stock and trait, so each
# scenario world has a new seed, chosen by a replica search (outside the repository; its filters are hashlib-only,
# independent of mwref): the persons the Controller moves keep their traits, the cells the scenario uses (or its
# rings) keep their terrain, the centres stay where they were, and every scenario of the world reproduces the old
# golden's step codes and final view (C3 S14), so the coordinates and comments below stand, except where a scenario
# says otherwise (P3: one body op a stage, ticksPerStep 1 in the small worlds).
# They have no background population and no tax unless they say so (population.start 0, tax
# {head 0, wealthPerMille 0}).  In the M1 ports every person they command is external (named in
# principals), so no Controller acts, and the market is inert (no coin, no stock, every price 1 =
# priceMin = priceMax), so the daily price adjustment never changes a row.
# ==========================================================================================
# The G2 Parameters (M4 S2) are embedded below; selfcheck.py compares them with hand-typed
# canonical bytes and with fixtures/g2/params.json (read-only input fixture).
G2_SEED = "0" * 63 + "1"
G2_LIMITS = {"maxStages": "8", "maxOpsPerStage": "8", "maxSpanTicks": "64",
             "maxCommandBytes": "8192", "rootBudget": "128", "tickBudget": "128",
             "maxLiveOrdersPerPrincipal": "16", "maxAdmissionsPerPrincipalPerTick": "4",
             "mindBudget": "128"}                                                  # P2 S2
G2_CONTRACT = {"maxParties": "4", "maxTerms": "16", "maxTicks": "51840", "maxLivePerPrincipal": "8"}   # C1 S2
G2_RESEARCH = {"lawPerMille": "500", "lawLossPerMille": "500", "maxLawQty": "12", "reviewTicks": "6",
               "reviewPerStep": "12"}                                                                  # C3 S2
G2_MUSE = {"lifespanTicks": "5184000", "hearRadius": "3", "maxSpeechBytes": "280", "maxRoutineRuns": "1000"}
G2_MARKET = {"coin": "2000",
             "stock": {"grain": "40", "ore": "10", "tools": "4", "wood": "20"},     # M3 S11: = target
             "target": {"grain": "40", "ore": "10", "tools": "4", "wood": "20"},
             "price": {"grain": "2", "ore": "6", "tools": "30", "wood": "4"},
             "priceMin": "1", "priceMax": "1000", "bidPerMille": "900", "maxTradeQty": "10"}
G2_KEEP = {"grain": "8", "ore": "1", "tools": "1", "wood": "2", "coin": "100"}     # P4 S2: keep.coin
G2_POPULATION = {"start": "100", "max": "100000", "grainPerMille": "40", "workPerMille": "80",
                 "toolWearPerMille": "5", "woodPerBirth": "5", "birthPerMille": "20",
                 "birthEveryDays": "30", "starveDays": "3", "deathPerMille": "50", "migrateDays": "5",
                 "migratePerMille": "100"}
G2_PARAMS = {
    "schema": "g2-params-v10",
    "map": {"width": "48", "height": "32", "lattice": "8"},
    "calendar": {"ticksPerDay": "144", "daysPerYear": "360", "daysPerSeason": "90"},
    "settlements": {"count": "3", "radius": "5", "minSpacing": "11"},
    "npcsPerSettlement": "8",
    "start": {"grain": "6", "coin": "100", "toolsEvery": "2"},
    "laws": {"fieldCap": "80", "fieldGrowth": "2", "timberCap": "60", "timberGrowth": "1",
             "oreMin": "100", "oreSpan": "201",
             "yieldField": "4", "yieldWood": "3", "yieldOre": "2", "toolBonus": "2", "toolLife": "10",
             "growingSeasons": ["0", "1", "2"], "hungerMax": "255",
             "sightRadius": "6", "ticksPerStep": "2", "restTicks": "36", "fatigueRecovery": "6",
             "stepCost": "15", "fatigueMax": "12"},
    "principals": {"pA": ["n/0/0"], "pB": ["n/1/0"]},
    "limits": dict(G2_LIMITS),
    "market": copy.deepcopy(G2_MARKET),
    "keep": dict(G2_KEEP),
    "population": dict(G2_POPULATION),
    "tax": {"head": "0", "wealthPerMille": "20"},
    "rumour": {"cellsPerDay": "10"},
    "muse": dict(G2_MUSE),
    "contract": dict(G2_CONTRACT),
    "research": dict(G2_RESEARCH)}

# The inert market of the M1 ports: nothing to buy, no coin to pay, prices pinned at 1.
INERT = {"coin": "0",
         "stock": {"grain": "0", "ore": "0", "tools": "0", "wood": "0"},
         "price": {"grain": "1", "ore": "1", "tools": "1", "wood": "1"},
         "priceMin": "1", "priceMax": "1"}


def g2(width, height, lattice, count, radius, spacing, npcs="2", calendar=("4", "4", "2"),
       start=("5", "10", "2"), laws=None, principals=None, limits=None, market=None, keep=None,
       population=None, tax=("0", "0"), rumour=None, muse=None, contract=None, research=None):
    """Small g2 Parameters.  calendar = (ticksPerDay, daysPerYear, daysPerSeason),
    start = (grain, coin, toolsEvery); laws, limits and keep override field by field; market
    overrides field by field, and its stock / target / price per resource.  Without arguments
    there is no background population (start 0) and no tax (M4 S10, M5 S5): tax = (head,
    wealthPerMille); population, rumour and muse override field by field."""
    p = copy.deepcopy(G2_PARAMS)
    # The small worlds keep the earlier calibration of fieldCap (40) and workPerMille (60): the 2026-12 fixture
    # change (phase2-economy.md S8: fieldCap 80, workPerMille 80) is the G2 fixture's alone
    p["laws"]["fieldCap"] = "40"
    p["population"]["workPerMille"] = "60"
    # P4: the small worlds keep the v7 market coin (200) and keep.coin 0 (spendable = coin) unless a
    # scenario says otherwise, so the Phase 1 and P2 / P3 ports keep their meaning
    p["market"]["coin"] = "200"
    p["keep"]["coin"] = "0"
    p["map"] = {"width": width, "height": height, "lattice": lattice}
    p["calendar"] = dict(zip(("ticksPerDay", "daysPerYear", "daysPerSeason"), calendar))
    p["settlements"] = {"count": count, "radius": radius, "minSpacing": spacing}
    p["npcsPerSettlement"] = npcs
    p["start"] = dict(zip(("grain", "coin", "toolsEvery"), start))
    p["laws"]["growingSeasons"] = ["0"]          # valid for every calendar used here
    p["laws"]["ticksPerStep"] = "1"              # P3 S3: one body op a tick (a scenario may set more)
    p["laws"].update(laws or {})
    p["principals"] = {"pA": ["n/0/0"]} if principals is None else principals
    p["limits"].update(limits or {})
    for k, v in (market or {}).items():
        if isinstance(v, dict):
            p["market"][k].update(v)
        else:
            p["market"][k] = v
    p["keep"].update(keep or {})
    p["population"]["start"] = "0"
    p["population"].update(population or {})
    p["tax"] = {"head": tax[0], "wealthPerMille": tax[1]}
    p["rumour"].update(rumour or {})
    p["muse"].update(muse or {})
    p["contract"].update(contract or {})
    p["research"].update(research or {})
    return p


def seed_of(hex_tail):
    return "0" * (64 - len(hex_tail)) + hex_tail


def WK(site):
    return {"kind": "WORK", "site": site}


def SELL(resource, qty):
    return {"kind": "SELL", "resource": resource, "qty": qty}


def BUY(resource, qty):
    return {"kind": "BUY", "resource": resource, "qty": qty}


CRAFT = {"kind": "CRAFT", "recipe": "tools"}


def TRR(to, qty, resource):
    return TR(to, qty, resource)


def switch_to(digest):
    return {"op": "switchRules", "rules": digest}


def one(key, actor, *ops, expires="60"):
    """A single-stage command."""
    return cmd(key, actor, expires, ("0", list(ops)))


def steps1(key, actor, *ops, expires="60", after="1"):
    """One op a stage, `after` ticks apart (P3 S3.4: at most one body op a stage)."""
    return cmd(key, actor, expires, *[("0" if i == 0 else after, [op]) for i, op in enumerate(ops)])


WORK_SEED = "2031"        # g2 v10 seeds (chosen by the replica searches, see above)
CEILING_SEED = "76ef1ed"   # also g2-price-cap (the same traits of n/0/1)
TAX_SEED = "aacbe54"
FAIL_SEED = "2c"          # a new world with the same story (see g2-mind-fail)
BASIC_SEED = "6c4677"   # g2-mind-basic, -external, -limits, -limits-span, -limits-rest
TIE_SEED = "8ef7ad7c"
ALIAS_SEED = "a1f14ec"    # also: r14 version 1 breaks the T=1 tie the other way
PATH_SEED = "821b507"
BELIEF_SEED = "c8b547"    # g2-belief, g2-market-learn
ARB_SEED = "1636aef"
RUMOUR_SEED = "8b83"      # a new world (see g2-rumour)
TRADE_SEED = "19fe895"     # g2-mind-trade, g2-market-depth
MIGRATE_SEED = "3906e"      # the centres of the v5 g2-terrain-c map
CRAFT_SEED = "74ba76"   # the used cells of the v5 g2-craft map: g2-craft, g2-ledger, g2-pop-basic, g2-year-small
FIELDS_SEED = "615a1"     # the fields of the v5 g2-craft map: g2-pop-work, g2-pop-goods
R14 = mwref.RULES14_DIGEST
R14A = mwref.RULES14_ALIAS_DIGEST
A0, A1, A2 = "n/0/0", "n/0/1", "n/0/2"
C0, D0 = "n/1/0", "n/1/1"

# ---- g2-genesis: the G2 fixture only -------------------------------------------------------
scenario("g2-genesis", [], seed=G2_SEED, params=copy.deepcopy(G2_PARAMS))

# ---- g2-terrain-*: small maps, lattice 2..4 (M1 S3.1, S3.3) -----------------------------------
# a: 8 x 8, lattice 2 (divides the width), one settlement, all five terrains
scenario("g2-terrain-a", [], seed=seed_of("1"), params=g2("8", "8", "2", "1", "1", "3"))
# b: 12 x 9 (width != height), lattice 4 (does not divide 9), two settlements
scenario("g2-terrain-b", [], seed=seed_of("1"), params=g2("12", "9", "4", "2", "2", "5"))
# c: 9 x 12, lattice 3, three settlements: a pick at exactly minSpacing 3, skips at 2 and 1
scenario("g2-terrain-c", [], seed=seed_of("6"), params=g2("9", "12", "3", "3", "1", "3"))
# d: 11 x 10, lattice 3, a centre on the edge of the candidate band (x == radius)
scenario("g2-terrain-d", [], seed=seed_of("2"), params=g2("11", "10", "3", "2", "1", "4"))
# fail: 12 x 9, lattice 4: 26 plains candidates, but no two are 5 apart -> stage settlements
scenario("g2-terrain-fail", [], seed=seed_of("2"), params=g2("12", "9", "4", "2", "2", "5"))
# params: minSpacing == 2 x radius (one below the minimum) -> stage params
scenario("g2-terrain-params", [], seed=seed_of("1"), params=g2("12", "9", "4", "2", "2", "4"))

# ---- g2-work (M1 S5, S6; M2 S4 fatigue) -------------------------------------------------------
# seed WORK_SEED (a replica of the v5 ..1963 map), 10 x 10, lattice 3: one settlement, centre (7,2).  Around it: woodlot (6,2),
# field (8,2), mine (8,3) (oreMin 4, oreSpan 1: stock 4).  ticksPerDay 4; days 2 and 3 of
# every 4-day year are the only growing days.  n/0/0 (pA) and n/0/2 (pC) hold a tool,
# n/0/1 (pB) does not; toolLife 3; fatigueRecovery 1.  All three persons are external.  P3: one body
# op a stage and a tick (ticksPerStep 1), so a MOVE and its WORK are two stages a tick apart.
WORK_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="3", calendar=("4", "4", "2"),
                 start=("5", "10", "2"),
                 laws={"fieldCap": "10", "fieldGrowth": "1", "timberCap": "6", "timberGrowth": "1",
                       "oreMin": "4", "oreSpan": "1", "yieldField": "2", "yieldWood": "1",
                       "yieldOre": "1", "toolBonus": "2", "toolLife": "3",
                       "growingSeasons": ["1"], "hungerMax": "255", "fatigueRecovery": "1"},
                 principals={"pA": ["n/0/0"], "pB": ["n/0/1"], "pC": ["n/0/2"]}, market=INERT)
scenario("g2-work", [
    acc("pA", steps1("a1", A0, MV("8", "2"), WK("8,2"))),          # o/1 T=1, T=2 field, tool: 4 of 5
    acc("pB", one("b1", A1, WK("7,2"))),                            # o/2 the centre has no site
    acc("pC", one("c1", A2, WK("6,2"))),                            # o/3 body is not on the site
    acc("pA", one("ax1", A0, WK("08,2"))),                          # not decimal: INVALID
    acc("pA", one("ax2", A0, WK("8,2,0"))),                         # three parts: INVALID
    acc("pB", one("bx", A1, dict(WK("8,2"), tool="x"))),            # unknown field: INVALID
    acc("pA", one("ax3", A0, MV("8", "2"), WK("8,2"))),             # P3 S3.4: two body ops: INVALID
    tick(1),                                                        # T=1
    acc("pB", cmd("b2", A1, "60", ("0", [MV("8", "2")]), ("3", [WK("8,2")]))),   # o/4 T=2, T=5: DEPLETED
    tick(1),                                                        # T=2
    acc("pA", one("a2", A0, WK("8,2"))),                            # o/5 T=3 takes the last 1
    tick(1),                                                        # T=3
    acc("pA", steps1("a3", A0, MV("8", "3"), WK("8,3"))),           # o/6 T=4, T=5 mine, 3rd use: tool gone
    acc("pC", steps1("c2", A2, MV("6", "2"), WK("6,2"))),           # o/7 T=4, T=5 woodlot at cap: 3 of 6
    tick(2),                                                        # T=4 (day 1), T=5
    acc("pA", one("a4", A0, WK("8,3"))),                            # o/8 T=6 mine without a tool
    acc("pC", one("c3", A2, WK("6,2"))),                            # o/9 T=6 the woodlot's last 3
    tick(1),                                                        # T=6
    acc("pA", one("a5", A0, WK("8,3"))),                            # o/10 T=7 mine empty: DEPLETED
    acc("pC", one("c4", A2, WK("6,2"))),                            # o/11 T=7 same day: DEPLETED
    tick(1),                                                        # T=7
    acc("pC", one("c5", A2, WK("6,2"))),                            # o/12 T=8 day 2: regrown 1, tool gone
    tick(5),                                                        # T=8..12 (day 3 at T=12)
    acc("pB", steps1("b3", A1, MV("7", "2"), MV("6", "2"), WK("6,2"))),   # o/13 T=13..15: 1, no tool
    tick(3),                                                        # T=13..15
], seed=seed_of(WORK_SEED), params=WORK_PARAMS)

# ---- g2-growth (M1 S4, S5) -------------------------------------------------------------------------
# Same map.  ticksPerDay 2, 6-day year of three 2-day seasons, growing seasons 0 and 2 (season 1,
# days 2-3 and 8-9, does not grow fields; woodlots grow every day).  Yields of 20 always take the
# whole available stock; toolBonus 0; fatigueRecovery 2.
GROWTH_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("2", "6", "2"),
                   start=("20", "0", "1"),
                   laws={"fieldCap": "9", "fieldGrowth": "2", "timberCap": "5", "timberGrowth": "1",
                         "oreMin": "1", "oreSpan": "1", "yieldField": "20", "yieldWood": "20",
                         "yieldOre": "1", "toolBonus": "0", "toolLife": "100",
                         "growingSeasons": ["0", "2"], "hungerMax": "255", "fatigueRecovery": "2"},
                   principals={"pA": ["n/0/0"], "pB": ["n/0/1"]}, market=INERT)
scenario("g2-growth", [
    acc("pA", steps1("g1", A0, MV("8", "2"), WK("8,2"))),          # o/1 T=2 day 1: 4 + 2 x G(0,1) = 6
    acc("pB", steps1("h1", A1, MV("6", "2"), WK("6,2"))),          # o/2 T=2: woodlot at cap 5 -> 0
    tick(5),                                                       # T=1..5
    # o/3: the stage-0 dry run tries the WORK at T=6 (day 3, G(1,3) = 0): DEPLETED, although at its
    # own tick T=9 (day 4, G(1,4) = 1) the field would hold 2
    acc("pA", cmd("g3", A0, "60", ("0", [MV("8", "1")]), ("2", [MV("8", "2")]), ("1", [WK("8,2")]))),
    acc("pB", one("h2", A1, WK("6,2"))),                           # o/4 T=6 woodlot: 2 days -> 2
    acc("pB", one("h9", A1, WK("5,2"))),                           # o/5 not on (5,2): untouched
    tick(2),                                                       # T=6, 7
    acc("pA", one("g2", A0, WK("8,2"))),                           # o/6 T=8 day 4: G(1,4) = 1 -> 2
    tick(6),                                                       # T=8..13
    acc("pA", one("g4", A0, WK("8,2"))),                           # o/7 T=14 day 7: G(4,7) = 3 -> 6
    tick(1),                                                       # T=14
    acc("pA", steps1("g5", A0, MV("8", "1"), MV("7", "1"), WK("7,1"))),   # o/8 T=17: untouched field: cap 9
    tick(3),                                                       # T=15..17
    acc("pB", one("h3", A1, WK("6,2"))),                           # o/9 T=18 day 9: 6 days, cap 5
    tick(2),                                                       # T=18, 19
], seed=seed_of(WORK_SEED), params=GROWTH_PARAMS)

# ---- g2-daily (M1 S7, M2 S4) ------------------------------------------------------------------------
# Same map.  ticksPerDay 3 (day starts at T = 3, 6, 9, ...), a one-day year with one season and
# no growing season, start grain 1, hungerMax 2, tickBudget 4 (= the cost of a one-op command),
# fatigueRecovery 0.
DAILY_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("3", "1", "1"),
                  start=("1", "0", "1"),
                  laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "1", "timberGrowth": "0",
                        "oreMin": "0", "oreSpan": "1", "yieldField": "1", "yieldWood": "1",
                        "yieldOre": "1", "toolBonus": "0", "toolLife": "100",
                        "growingSeasons": [], "hungerMax": "2", "fatigueRecovery": "0"},
                  principals={"pA": ["n/0/0"], "pB": ["n/0/1"]},
                  limits={"tickBudget": "4"}, market=INERT)
scenario("g2-daily", [
    acc("pA", one("a1", A0, MV("8", "2"))),                        # o/1 T=1
    tick(1),
    acc("pA", one("a2", A0, WK("8,2"))),                           # o/2 T=2: grain 1 -> 2
    tick(4),                                                       # T=2..5 (T=3 day 1: both eat)
    acc("pA", one("a3", A0, TRR(A1, "1", "grain"))),               # o/3 T=6: A eats first -> INS
    tick(3),                                                       # T=6..8
    acc("pA", one("a4", A0, WK("8,2"))),                           # o/4 T=9: cost 4 == budget
    tick(4),                                                       # T=9..12
    acc("pA", one("a5", A0, WK("8,2"))),                           # o/5 T=13
    tick(1),
    acc("pA", one("a6", A0, TRR(A1, "1", "grain"))),               # o/6 T=14
    tick(7),                                                       # T=14..20
    acc("pA", one("a7", A0, MV("7", "2"))),                        # o/7 T=21 (day start) runs,
    acc("pB", one("b1", A1, MV("8", "2"))),                        # o/8 ... is deferred to T=22
    tick(5),                                                       # T=21..25 (T=24: empty delta)
], seed=seed_of(WORK_SEED), params=DAILY_PARAMS)

# ---- g2-craft (M1 S6, M2 S3.1: centres from the settlement table) --------------------------------
# seed CRAFT_SEED (a replica of the v5 ..a3a6d map), 10 x 10, lattice 3: two settlements, s/0 at (4,7) and s/1 at (7,7) (exactly
# minSpacing 3 apart).  Mine (3,7) holds oreMin 5 (oreSpan 1); woodlots (4,8), (5,6) (s/0) and
# (6,7) (s/1).  n/0/0 (pA) and n/1/0 (pC) start with a tool, n/0/1 (pB) does not; n/1/1 (pD)
# is external and idle.  ticksPerDay 20: no day starts.
CRAFT_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="2", calendar=("20", "4", "1"),
                  start=("5", "3", "2"),
                  laws={"fieldCap": "10", "fieldGrowth": "1", "timberCap": "10", "timberGrowth": "1",
                        "oreMin": "5", "oreSpan": "1", "yieldField": "1", "yieldWood": "2",
                        "yieldOre": "1", "toolBonus": "1", "toolLife": "4",
                        "growingSeasons": ["0"], "hungerMax": "10"},
                  principals={"pA": [A0], "pB": [A1], "pC": [C0], "pD": [D0]}, market=INERT)
scenario("g2-craft", [
    acc("pA", one("k1", A0, CRAFT)),                                       # o/1 T=1 nothing: INS
    acc("pA", one("kx", A0, {"kind": "CRAFT", "recipe": "axe"})),          # unknown recipe
    acc("pB", steps1("b1", A1, MV("5", "7"), MV("5", "6"), WK("5,6"))),    # o/2 T=1..3 wood 2
    acc("pC", steps1("c1", C0, MV("6", "7"), WK("6,7"))),                  # o/3 T=1, 2 wood 3
    tick(3),                                                               # T=1..3
    acc("pA", steps1("k2", A0, MV("3", "7"), WK("3,7"), WK("3,7"))),       # o/4 T=4..6 ore 4
    acc("pB", one("b2", A1, CRAFT)),                                       # o/5 T=4 not a centre: NA
    acc("pC", steps1("c2", C0, MV("7", "7"), CRAFT)),                     # o/6 T=4 ore 0: INS (dry run)
    tick(3),                                                               # T=4..6
    acc("pA", steps1("k3", A0, MV("3", "8"), MV("4", "8"), WK("4,8"))),    # o/7 T=7..9 wood 3
    tick(3),                                                               # T=7..9
    acc("pA", one("k4", A0, CRAFT)),                                       # o/8 T=10 at (4,8): NA
    tick(1),                                                               # T=10
    acc("pA", steps1("k5", A0, MV("4", "7"), CRAFT)),                      # o/9 T=11, 12 own centre: ok
    tick(2),                                                               # T=11, 12
    acc("pA", one("k6", A0, CRAFT)),                                       # o/10 T=13 wood 1: INS
    acc("pA", one("k7", A0, TRR(A1, "1", "ore"), TRR(C0, "1", "ore"))),    # o/11 T=13
    tick(1),                                                               # T=13
    # o/12: on the way, n/0/1 (settlement 0) works a woodlot of settlement 1, then crafts at
    # the other settlement's centre (T=14..18)
    acc("pB", steps1("b3", A1, MV("5", "7"), MV("6", "7"), WK("6,7"), MV("7", "7"), CRAFT)),
    acc("pC", steps1("c3", C0, MV("7", "7"), CRAFT, CRAFT)),               # o/13 T=14: the dry run's 2nd CRAFT: INS
    tick(1),                                                               # T=14
    acc("pC", steps1("c4", C0, MV("7", "7"), CRAFT)),                     # o/14 T=15, 16
    tick(4),                                                               # T=15..18
], seed=seed_of(CRAFT_SEED), params=CRAFT_PARAMS)

# ---- g2-ledger (M1 S3.6): harvest, craft, transfer, eating and wear mixed over 42 ticks -----------
# Same map as g2-craft.  Everybody starts with a tool (toolsEvery 1), toolLife 2, ticksPerDay 5,
# a 4-day year of 1-day seasons with growing seasons 0 and 2, fatigueRecovery 1.  Also: an org
# receives coin, a multi-stage order is cancelled, switchRules to r2 is UNSUPPORTED_VERSION (the
# registry holds the r8 family only) and the r8 alias is switched to and back.  All four persons
# are external, so there is never a mind order.
LEDGER_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="2", calendar=("5", "4", "1"),
                   start=("2", "5", "1"),
                   laws={"fieldCap": "6", "fieldGrowth": "1", "timberCap": "4", "timberGrowth": "1",
                         "oreMin": "3", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                         "yieldOre": "1", "toolBonus": "1", "toolLife": "2",
                         "growingSeasons": ["0", "2"], "hungerMax": "3", "fatigueRecovery": "1"},
                   principals={"pA": [A0], "pB": [A1], "pC": [C0], "pD": [D0]}, market=INERT)
scenario("g2-ledger", [
    acc("pA", steps1("a1", A0, MV("4", "6"), WK("4,6"))),                  # o/1 field
    acc("pB", steps1("b1", A1, MV("4", "8"), WK("4,8"))),                  # o/2 woodlot
    acc("pC", steps1("c1", C0, MV("7", "8"), WK("7,8"))),                  # o/3 field of s/1
    acc("pD", steps1("d1", D0, MV("6", "7"), WK("6,7"))),                  # o/4 woodlot of s/1
    switch_to(R1),                                                         # r2: not in the registry
    tick(2),                                                               # T=1, 2
    acc("pA", steps1("a2", A0, MV("4", "7"), MV("3", "7"), WK("3,7"))),    # o/5 T=3..5 wear: tool gone
    acc("pB", one("b2", A1, TRR(A0, "1", "grain"))),                       # o/6
    acc("pC", cmd("c2", C0, "60", ("0", [MV("7", "7")]), ("2", [TRR(D0, "2", "grain")]))),  # o/7
    tick(3),                                                               # T=3, 4, 5 (day 1)
    acc("pB", one("b3", A1, TRR(A0, "2", "wood"))),                        # o/8
    acc("pA", steps1("a3", A0, MV("4", "7"), CRAFT)),                      # o/9 T=6, 7
    acc("pD", one("d2", D0, WK("6,7"))),                                   # o/10 wear: tool gone
    tick(2),                                                               # T=6, 7
    acc("pC", one("c3", C0, CRAFT)),                                       # o/11 INS
    acc("pD", one("d3", D0, TRR(C0, "2", "wood"))),                        # o/12
    acc("pA", one("a4", A0, TRR(C0, "1", "ore"))),                         # o/13
    acc("pB", one("b4", A1, TRR("s/0", "2", "coin"))),                     # o/14 to the org
    tick(1),                                                               # T=8
    acc("pC", one("c4", C0, CRAFT)),                                       # o/15
    acc("pD", cmd("d4", D0, "60", ("0", [TRR(C0, "1", "coin")]),
                  ("3", [TRR(C0, "1", "coin")]), ("3", [TRR(C0, "1", "coin")]))),   # o/16
    tick(1),                                                               # T=9
    acc("pD", cancel("x4", "d4")),                                         # c/17
    tick(3),                                                               # T=10 (day 2), 11, 12
    switch_to(R14A),                                                        # quiescent: switched
    acc("pB", steps1("b5", A1, MV("4", "7"), MV("5", "7"), WK("5,7"))),    # o/18 T=13..15
    tick(5),                                                               # T=13..17 (day 3)
    acc("pA", steps1("a5", A0, MV("4", "6"), WK("4,6"))),                  # o/19 T=18, 19
    switch_to(R14),                                                         # o/19 live: NOT_QUIESCENT
    tick(1),                                                               # T=18
    switch_to(R14),                                                         # o/19 still waiting
    tick(1),                                                               # T=19
    switch_to(R14),                                                         # back to version 1
    tick(8),                                                               # T=20..27 (days 4, 5)
    acc("pA", one("a6", A0, TRR(C0, "1", "grain"), TRR(D0, "1", "grain"))),   # o/20
    tick(4),                                                               # T=28..31
    acc("pC", steps1("c5", C0, MV("7", "8"), WK("7,8"))),                  # o/21
    tick(6),                                                               # T=32..37 (day 7)
    acc("pC", one("c6", C0, TRR(D0, "1", "tools"))),                       # o/22
    tick(6),                                                               # T=38..43 (day 8)
    # a resource outside the five is a well-formed Id: accepted, INSUFFICIENT (no balance row)
    acc("pA", one("a7", A0, TRR("s/0", "1", "gold"))),                     # o/23
    tick(1),                                                               # T=44
], seed=seed_of(CRAFT_SEED), params=LEDGER_PARAMS)

# ==========================================================================================
# Phase 1 M2 (phase1-rules-m2.md S8): the Controller, rebuilt for g2 version 6 / r8.  The market
# is the G2 fixture's (stock = target: prices stay put without trade): a thinking NPC also weighs
# the M3 candidates, but in these worlds the M2 candidates win every think.  One settlement:
# no rumour board (host != about).
# ==========================================================================================

# ---- g2-mind-basic (M2 S6.4-S6.7) --------------------------------------------------------------
# seed BASIC_SEED (the replica of v5 ..c), 8 x 8, lattice 3: one settlement, centre (4,2); radius 1.  In its region: fields
# (3,2) and (5,1), woodlot (4,1), mine (3,1); the rest is water.  n/0/1 (internal; no
# tool) thinks; n/0/0 is external and idle.  Start grain 0, coin 0 (so no BUY candidate);
# yields 5 / 2 / 1; nothing regrows.  sightRadius 2, ticksPerStep 1, restTicks 3, ticksPerDay 10
# (day 1 starts at T=10), fatigueRecovery 6.
MIND_BASIC_PARAMS = g2("8", "8", "3", "1", "1", "3", npcs="2", calendar=("10", "4", "1"),
                       start=("0", "0", "2"),
                       laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "2", "timberGrowth": "0",
                             "oreMin": "1", "oreSpan": "1", "yieldField": "5", "yieldWood": "2",
                             "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                             "sightRadius": "2", "ticksPerStep": "1", "restTicks": "3",
                             "fatigueRecovery": "6"},
                       principals={"pA": [A0]})
scenario("g2-mind-basic", [tick(16)], seed=seed_of(BASIC_SEED), params=MIND_BASIC_PARAMS)

# ---- g2-mind-path (M2 S6.3, S6.7) ---------------------------------------------------------------
# seed PATH_SEED (the replica of v5 ..4b4), 12 x 10, lattice 3: one settlement, centre (4,2), radius 2; the water at (3,2) and
# (3,3) lies between the centre and the woodlot (2,3): the way is 5 steps (g2 v10: woodlots (2,2) and (2,1) behind it, mines
# (6,2), (5,3), (5,4) east of the centre; only the cells of the way are replicated).  sightRadius 2, maxStages 3,
# ticksPerStep 1: a goal 3 or more steps away gets a move-only order of 3 stages and a new think
# on arrival; the window decides what is seen.  n/0/1 (internal; no tool) thinks; n/0/0 is
# external and idle.  No day starts.
MIND_PATH_PARAMS = g2("12", "10", "3", "1", "2", "5", npcs="2", calendar=("50", "4", "1"),
                      start=("5", "0", "2"),
                      laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                            "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                            "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                            "sightRadius": "2", "ticksPerStep": "1", "restTicks": "10",
                            "fatigueRecovery": "6"},
                      principals={"pA": [A0]}, limits={"maxStages": "3"})
scenario("g2-mind-path", [tick(25)], seed=seed_of(PATH_SEED), params=MIND_PATH_PARAMS)

# ---- g2-mind-tie (M2 S6.6) ----------------------------------------------------------------------
# seed TIE_SEED (the replica of v5 ..34), 8 x 8, lattice 3: centre (3,1), radius 1, sightRadius 1.  n/0/1 (no tool, grain 5)
# sees the mine (3,0) and the woodlot (2,1) one step away: both U = 702, and the draw picks
# mine:3,0 although chop:2,1 is first in byte order.
MIND_TIE_PARAMS = g2("8", "8", "3", "1", "1", "3", npcs="2", calendar=("50", "4", "1"),
                     start=("5", "0", "2"),
                     laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                           "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                           "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                           "sightRadius": "1", "ticksPerStep": "1", "restTicks": "10",
                           "fatigueRecovery": "6"},
                     principals={"pA": [A0]})
scenario("g2-mind-tie", [tick(6)], seed=seed_of(TIE_SEED), params=MIND_TIE_PARAMS)

# ---- g2-mind-tie-alias (M2 S6.6: the draw uses the rules digest in effect) ----------------------
# seed ALIAS_SEED (the replica of v5 ..225), centre (6,5): for n/0/1 chop:5,5 and mine:6,4 tie at 592.  The world switches to the
# r8 test alias at tick 0, before the first think: the alias's draw picks mine:6,4 (r8 version 1
# would pick chop:5,5, which is also first in byte order).
scenario("g2-mind-tie-alias", [switch_to(R14A), tick(6)], seed=seed_of(ALIAS_SEED),
         params=copy.deepcopy(MIND_TIE_PARAMS))

# ---- g2-mind-fail (M2 S5, S6.1; with P2 S3 the mind pool is what defers mind orders) ----------
# seed ..2c (a g2 v10 world with the same story, found by a second model), 8 x 8, lattice 3: one settlement at (1,2),
# sightRadius 1; the only woodlot in view (1,3) of the centre holds 2 wood (timberCap 2), two fields (0,2), (0,3),
# the rest of the ring water, no mine.  n/0/1 and n/0/2 (internal, no tool) both choose the woodlot.  ticksPerDay 1
# (a day start every tick), mindBudget 8: one stage-0 job of a two-stage mind order (cost 7) per tick.  T=2:
# n/0/1's MOVE runs, n/0/2's waits; T=3: n/0/2's MOVE runs, n/0/1's WORK (cost 2 > 1 left) waits; T=4: both WORKs
# expire (expiresTick 1 + 1 + 1 + 1 = 4).  Both think again at T=4 on the woodlot: [WORK] (cost 4 each, 8 together)
# at T=5: the first takes all of it and the second fails DEPLETED and thinks again.
MIND_FAIL_PARAMS = g2("8", "8", "3", "1", "1", "3", npcs="3", calendar=("1", "4", "1"),
                      start=("8", "0", "3"),
                      laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "2", "timberGrowth": "0",
                            "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                            "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                            "sightRadius": "1", "ticksPerStep": "1", "restTicks": "4",
                            "fatigueRecovery": "1"},
                      principals={"pA": [A0]}, limits={"mindBudget": "8"})
scenario("g2-mind-fail", [tick(9)], seed=seed_of(FAIL_SEED), params=MIND_FAIL_PARAMS)

# ---- g2-mind-external (M2 S3.2, S5, S11) --------------------------------------------------------
# The g2-mind-basic world.  n/0/0 is external: it never thinks and moves only by pA's commands
# (P3: it walks to (3,2) at T=1 and harvests it at T=2, before n/0/1's mind order of T=1 gets there:
# that order's dry run is DEPLETED and n/0/1 chooses (5,1); later n/0/1 empties the mine (3,1) before
# n/0/0's WORK there, which fails DEPLETED).  pA cannot command the internal n/0/1 and cannot
# cancel a mind order.  switchRules counts principals' orders only (M2 S11): at tick 2 it
# succeeds while n/0/1's mind order is pending and cancels it (RULES_SWITCHED); n/0/1 thinks
# again at T=3.  At tick 12 the switch back cancels n/0/1's waiting craft order; it thinks again
# at T=13 and crafts where it stands (T=14).
scenario("g2-mind-external", [
    acc("pA", steps1("e1", A0, MV("3", "2"), WK("3,2"))),          # o/1 T=1, T=2: n/0/0 takes (3,2)
    acc("pA", one("e2", A1, MV("3", "2"))),                        # internal body: NOT_AVAILABLE
    tick(2),                                                       # T=1, 2: n/0/1 thinks twice
    acc("pA", cancel("x1", "m/1/n/0/1")),                          # no such key: NOT_AVAILABLE
    switch_to(R14A),                                                # cancels m/2/n/0/1
    tick(8),                                                       # T=3..10
    acc("pA", steps1("e3", A0, MV("3", "1"), WK("3,1"))),          # o/2 T=11: the mine is empty
    tick(2),                                                       # T=11, 12
    switch_to(R14),                                                 # cancels the craft order
    tick(4),                                                       # T=13..16
], seed=seed_of(BASIC_SEED), params=copy.deepcopy(MIND_BASIC_PARAMS))

# ---- g2-mind-limits* (M2 S6.7 truncation to the structural limits) -----------------------------
# The g2-mind-basic world with tighter limits.  The limits are world-wide, so each cause needs its
# own world.  -limits: tickBudget 6 (a two-stage plan costs 7): every plan is cut to one stage, so
# a move and its WORK become two orders with a think in between.  -limits-span: ticksPerStep 5,
# maxSpanTicks 5: two stages fit, the three-stage plan at T=25 loses its WORK.  -limits-rest:
# tickBudget 3 (a one-stage plan costs 4): every plan is cut to nothing and is a rest.
LIMITS_PARAMS = copy.deepcopy(MIND_BASIC_PARAMS)
LIMITS_PARAMS["limits"]["tickBudget"] = "6"
scenario("g2-mind-limits", [tick(16)], seed=seed_of(BASIC_SEED), params=LIMITS_PARAMS)
LIMITS_SPAN_PARAMS = copy.deepcopy(MIND_BASIC_PARAMS)
LIMITS_SPAN_PARAMS["laws"]["ticksPerStep"] = "5"
LIMITS_SPAN_PARAMS["limits"]["maxSpanTicks"] = "5"
scenario("g2-mind-limits-span", [tick(36)], seed=seed_of(BASIC_SEED), params=LIMITS_SPAN_PARAMS)
LIMITS_REST_PARAMS = copy.deepcopy(MIND_BASIC_PARAMS)
LIMITS_REST_PARAMS["limits"]["tickBudget"] = "3"
scenario("g2-mind-limits-rest", [tick(12)], seed=seed_of(BASIC_SEED), params=LIMITS_REST_PARAMS)

# ==========================================================================================
# Phase 1 M3 (phase1-rules-m3.md S9): markets, prices, beliefs and trade
# ==========================================================================================

# ---- g2-market-basic (M3 S4, S5) ----------------------------------------------------------------
# The g2-work map (centre (7,2)).  Default prices grain 2, ore 6, tools 30, wood 4, so the bids
# are 1, 5, 27, 3.  The market holds coin 20 and stock grain 20, ore 5, tools 2, wood 10;
# n/0/0 (pA, a tool) and n/0/1 (pB, no tool) are external, each with coin 50 and grain 10.
# ticksPerDay 50: no day start.
OLD_STOCK = {"grain": "20", "ore": "5", "tools": "2", "wood": "10"}     # half the targets
MARKET_BASIC_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("50", "4", "1"),
                         start=("10", "50", "2"),
                         principals={"pA": [A0], "pB": [A1]}, market={"coin": "20", "stock": OLD_STOCK})
scenario("g2-market-basic", [
    acc("pA", one("a1", A0, SELL("grain", "4"))),                  # o/1 +4 coin (bid 1)
    acc("pA", one("a2", A0, BUY("tools", "1"))),                   # o/2 -30 coin (ask 30)
    acc("pB", one("b1", A1, BUY("ore", "5"))),                     # o/3 the market's last 5 ore
    acc("pB", one("b2", A1, BUY("ore", "1"))),                     # o/4 MARKET_EMPTY
    acc("pA", one("ax1", A0, BUY("coin", "1"))),                   # coin is not traded: INVALID
    acc("pA", one("ax2", A0, SELL("grain", "11"))),                # qty > maxTradeQty: INVALID
    acc("pB", one("bx1", A1, BUY("gold", "1"))),                   # not a resource: INVALID
    acc("pB", one("bx2", A1, SELL("grain", "0"))),                 # qty 0: INVALID
    tick(1),                                                       # T=1
    acc("pA", one("a3", A0, MV("8", "2"), SELL("grain", "1"))),    # o/5 not a centre: NA
    acc("pA", one("a4", A0, BUY("tools", "1"))),                   # o/6 coin 24 < 30: INS
    acc("pB", one("b3", A1, SELL("ore", "5"))),                    # o/7 +25 coin (bid 5)
    acc("pB", one("b4", A1, SELL("wood", "1"))),                   # o/8 no wood: INS
    tick(1),                                                       # T=2
    acc("pA", one("a5", A0, SELL("tools", "2"))),                  # o/9 54 > market coin 51
    acc("pA", one("a6", A0, SELL("tools", "1"))),                  # o/10 +27 coin
    acc("pB", one("b5", A1, BUY("tools", "3"))),                   # o/11 coin 45 < 90: INS first
    acc("pB", one("b6", A1, SELL("ore", "10"))),                   # o/12 no ore left: INS
    tick(1),                                                       # T=3
], seed=seed_of(WORK_SEED), params=MARKET_BASIC_PARAMS)

# ---- g2-market-price (M3 S6) --------------------------------------------------------------------
# Same map, ticksPerDay 2.  Prices grain 30, ore 3, tools 48, wood 7 within [1, 50]; stock
# grain 4 (target 40: rises), ore 30 (target 10: falls to priceMin), tools 0 (target 4: rises
# to priceMax), wood 10 (target 10: unchanged until the BUYs at T=3 take 5).  The market holds
# 2000 coin, so the affordable price of M4 S8a (2000 div 36 = 55 -> 61 for grain) never binds.
MARKET_PRICE_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("2", "4", "1"),
                         start=("5", "100", "2"),
                         principals={"pA": [A0], "pB": [A1]},
                         market={"coin": "2000", "stock": {"grain": "4", "ore": "30", "tools": "0", "wood": "10"},
                                 "target": {"grain": "40", "ore": "10", "tools": "4", "wood": "10"},
                                 "price": {"grain": "30", "ore": "3", "tools": "48", "wood": "7"},
                                 "priceMin": "1", "priceMax": "50"})
scenario("g2-market-price", [
    tick(2),                                                       # T=1, 2 (day 1)
    acc("pA", one("a1", A0, BUY("wood", "3"))),                    # o/1 T=3 at 7
    acc("pB", one("b1", A1, BUY("wood", "2"))),                    # o/2 T=3 at 7 (same tick)
    tick(4),                                                       # T=3..6 (days 2, 3)
], seed=seed_of(WORK_SEED), params=MARKET_PRICE_PARAMS)

# ---- g2-belief (M3 S7.1-S7.4) -------------------------------------------------------------------
# seed BELIEF_SEED (a g2 v9 world with the same story, found by the second model), 10 x 10, lattice 3: centre
# (7,3), radius 2, sightRadius 1.  n/0/1 (internal; tool; grain 8, coin 0) mines the hills (8,3) and (9,2)
# east of the centre.  The market's ore (stock 8 < target
# 10) rises by 1 a day (ticksPerDay 2); the market holds only 40 coin, whose affordable price
# (M4 S8a: 40 div 2 = 20 -> 22) is never reached here.  Its belief of s/0 (prices and depth) is
# refreshed only while the centre is in its window; at T=18 it decides to sell 3 ore on a belief
# nine ticks old (bid 9, bidDepth 4), the price rises on the way, and on arrival 3 x 15 = 45 > 40:
# MARKET_EMPTY (the market can pay for its shortfall of 2, not for 3).  Its think there learns
# bidDepth 40 div 15 = 2 and it sells 2.
BELIEF_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("2", "4", "1"),
                   start=("8", "0", "1"),
                   laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "0", "timberGrowth": "0",
                         "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                         "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                         "sightRadius": "1", "ticksPerStep": "1", "restTicks": "6",
                         "fatigueRecovery": "1"},
                   principals={"pA": [A0]}, keep={"wood": "0"},
                   market={"coin": "40", "stock": dict(OLD_STOCK, ore="8", wood="20"), "price": {"wood": "20"}})
# P4: wood at its target and priced 20 (bid 18, no woodlot) keeps M = bid(tools) - 2 x 18 - bid(ore) < 1,
# so S, craftsell and buymat stay out and the story is that of r9.
scenario("g2-belief", [tick(24)], seed=seed_of(BELIEF_SEED), params=BELIEF_PARAMS)

# ---- g2-market-learn (M3 S7.2 learning from failure, S11.1; M4 S8c) ----------------------------
# The g2-belief world.  After tick 14 pA's n/0/0 sells its tool at the centre (T=15, at the
# affordable tools price 22, bid 19): the market's coin falls 40 -> 21, and from T=16 the ore
# price falls to its affordable price 21 div 2 = 10 -> 11 (bid 9).  At T=18 n/0/1, two steps from
# the centre (outside its window), decides to sell 3 ore on its belief of T=9 (bid 9, bidDepth
# 4).  The stage-0 dry run at T=19 finds 3 x 9 = 27 > 21: MARKET_EMPTY before any MOVE.  Its think
# at T=19 learns bidDepth ore 0 for s/0 with seenAt 19 (M4 S8c) and rests; it never builds the
# plan again.
scenario("g2-market-learn", [
    tick(14),
    acc("pA", one("a1", A0, SELL("tools", "1"))),                  # o/1 T=15: -19 market coin
    tick(12),                                                      # T=15..26
], seed=seed_of(BELIEF_SEED), params=copy.deepcopy(BELIEF_PARAMS))

# ---- g2-mind-trade (M3 S7.4: sell, buygrain, buytools) ------------------------------------------
# seed TRADE_SEED (the replica of v5 ..1b), 8 x 8, lattice 3: centre (1,4), woodlot (2,3), mine (0,4); no field (fieldCap 0).
# n/0/1 (internal; no tool; grain 2, coin 60) buys a tool, then grain, chops wood (keep wood 0)
# and sells it.  ticksPerDay 8, sightRadius 1.
MIND_TRADE_PARAMS = g2("8", "8", "3", "1", "1", "3", npcs="2", calendar=("8", "4", "1"),
                       start=("2", "60", "2"),
                       laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "6", "timberGrowth": "0",
                             "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                             "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                             "sightRadius": "1", "ticksPerStep": "1", "restTicks": "6",
                             "fatigueRecovery": "2"},
                       principals={"pA": [A0]}, keep={"wood": "0"},
                       market={"stock": dict(OLD_STOCK, tools="9")})     # P4: tools room 0 (also after
                                                                         # n/0/1's purchase): K stays closed
scenario("g2-mind-trade", [tick(22)], seed=seed_of(TRADE_SEED), params=MIND_TRADE_PARAMS)

# ---- g2-market-depth (M3 S4 depth, S7.4 quantities, S11 the idle retry) -----------------------
# The g2-mind-trade map (centre (1,4)) with every site empty (fieldCap 0, timberCap 0, oreMin 0).
# Everybody holds grain 18 (keep 8: a surplus of 10), coin 60 and a tool.  The market holds 4
# coin: grain's bid is 1, so its bidDepth is min(4, 80 - 40) = 4.  n/0/1 sells 4 grain, not 10, sees bidDepth 0
# and rests instead of trying again; after pA's n/0/0 buys 2 grain (4 coin) it sells 4 more.
# Before depth, the same view gave SELL grain 10 (MARKET_EMPTY) at every tick.
MARKET_DEPTH_PARAMS = g2("8", "8", "3", "1", "1", "3", npcs="2", calendar=("50", "4", "1"),
                         start=("18", "60", "1"),
                         laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "0", "timberGrowth": "0",
                               "oreMin": "0", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                               "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                               "sightRadius": "1", "ticksPerStep": "1", "restTicks": "3",
                               "fatigueRecovery": "6"},
                         principals={"pA": [A0]}, market={"coin": "4"})
scenario("g2-market-depth", [
    tick(2),                                                       # T=1 sell 4; T=2 sold, rests
    acc("pA", one("a1", A0, BUY("grain", "2"))),                   # o/1 T=3: +4 coin to the market
    tick(8),                                                       # T=3..10
], seed=seed_of(TRADE_SEED), params=MARKET_DEPTH_PARAMS)

# ---- g2-arbitrage (M3 S7.4 trade, M4 S8b carrier commitment) ----------------------------------
# seed ARB_SEED (the replica of v5 ..c0), 10 x 8, lattice 3: s/0 at (4,4), s/1 at (1,5), 4 steps apart; sightRadius 3.  Wood
# is priced 40 at both, stock 20 = target 20.  At tick 0 the external n/1/0 (pB) buys 10 wood at
# s/1, so s/1's wood price rises 2 a day (ticksPerDay 2) while s/0's stays 40.  n/0/1 (internal;
# coin 400) is tired (fatigue 1 from its harvest; fatigueRecovery 0): at T=13 the trade (455)
# just beats rest (450); it buys 10 wood at s/0 (intent: wood to s/1, untilTick 13 + 2 + 2 x 5 =
# 25).  At T=15, holding the wood, rest (450) would beat the sale at s/1 (380): committed (M4
# S8b), its only candidate is the sale, and it delivers all 10 at T=20.  Under the M3 rule it
# rests (restTicks 10), the intent expires (13 + 2 + 5 = 20) and the wood is never sold.
ARB_PARAMS = g2("10", "8", "3", "2", "1", "3", npcs="2", calendar=("2", "4", "1"),
                start=("8", "400", "1"),
                laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                      "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                      "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                      "sightRadius": "3", "ticksPerStep": "1", "restTicks": "10",
                      "fatigueRecovery": "0", "stepCost": "25"},
                principals={"pA": [A0], "pB": [C0], "pC": [D0]},
                market={"coin": "300", "price": {"wood": "40"}})
scenario("g2-arbitrage", [
    acc("pB", one("b1", C0, BUY("wood", "10"))),                   # o/1 T=1 at s/1
    tick(30),
], seed=seed_of(ARB_SEED), params=ARB_PARAMS)

# ---- g2-price-cap (M4 S8a: the affordable price) ------------------------------------------------
# The g2-work map (centre (7,2)).  The market has no wood (target 4), priced 100, and holds 80
# coin: under M3 S6 alone the price would rise to 110, 121, 133 and its bid (99, ...) would exceed
# the market's coin: bidDepth 0, nobody could sell wood there.  M4 S8a posts the affordable price
# instead: 80 div 4 = 20 -> 20 x 1000 div 900 = 22 (lowered from 100 at T=4, held at 22 on the
# next days), bid 19, 19 x 4 = 76 <= 80.  n/0/1 (internal; tool; keep wood 0) chops wood and at
# T=12 sells 4 into it (bidDepth 80 div 19 = 4).  ticksPerDay 4.
PRICE_CAP_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("4", "4", "1"),
                      start=("8", "0", "1"),
                      laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "6", "timberGrowth": "0",
                            "oreMin": "0", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                            "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                            "sightRadius": "2", "ticksPerStep": "1", "restTicks": "4",
                            "fatigueRecovery": "2"},
                      principals={"pA": [A0]}, keep={"wood": "0"},
                      market={"coin": "80", "stock": {"wood": "0"}, "target": {"wood": "4"},
                              "price": {"wood": "100"}})
scenario("g2-price-cap", [tick(16)], seed=seed_of(CEILING_SEED), params=PRICE_CAP_PARAMS)

# ==========================================================================================
# Phase 1 M4 (phase1-rules-m4.md S10): background population, head tax and rumours
# ==========================================================================================

# ---- g2-pop-basic (M4 S6 meals, births, hunger days, deaths, an empty settlement) --------------
# The g2-craft map (s/0 at (4,7), s/1 at (7,7)), one external person per settlement.  No
# production, tool wear or wood for births (workPerMille, toolWearPerMille, woodPerBirth 0: M5 S4a
# would feed s/0 from its fields).  Population 5 each, at most 10; grainPerMille 100: 5 people need (500 + 999) div 1000 = 1 grain a day (the
# ceiling; 5 x 100 div 1000 would be 0).  Births 150 per mille every 2nd day accumulate in
# birthAcc (750, then 1500 -> 1 birth); deaths 50 per mille from the 2nd hungry day (5 x 50 div
# 1000 = 0: the minimum 1); no migration.  Each market holds 60 grain; at tick 0 pA's n/0/0 buys
# all of s/0's: s/0 starves and dies out one by one (the last 1 of 1 at T=12) and stays at 0 with
# no births; s/1 eats 1 a day and grows to the maximum 10.  ticksPerDay 2.
POP_BASIC_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="1", calendar=("2", "4", "1"),
                      start=("0", "130", "1"),
                      principals={"pA": [A0], "pB": [C0]},
                      market={"stock": {"grain": "60"}, "maxTradeQty": "60"},
                      population={"start": "5", "max": "10", "grainPerMille": "100", "workPerMille": "0",
                                  "toolWearPerMille": "0", "woodPerBirth": "0", "birthPerMille": "150",
                                  "birthEveryDays": "2", "starveDays": "2", "deathPerMille": "50",
                                  "migrateDays": "100", "migratePerMille": "0"})
scenario("g2-pop-basic", [
    acc("pA", one("a1", A0, BUY("grain", "60"))),                  # o/1 T=1: s/0 has no grain
    tick(30),                                                      # T=1..30 (15 days)
], seed=seed_of(CRAFT_SEED), params=POP_BASIC_PARAMS)

# ---- g2-pop-migrate (M4 S6.4) -------------------------------------------------------------------
# The g2-terrain-c map (s/0 (4,1), s/1 (1,2), s/2 (5,5)), one external person per settlement; no
# production, tool wear or wood for births (workPerMille, toolWearPerMille, woodPerBirth 0).
# Population 10 each, 1 grain a person a day, migration 200 per mille from the 2nd hungry day,
# no birth or death in the run.  Each market holds 100 grain; pA's n/0/0 buys all of s/0's at
# tick 0.  Day 2: s/0 sends 2 to s/1 (s/1 and s/2 tie at 80 grain: settlementId order); they did
# not eat at s/1 that day (s/1 ate 10).  Later days: the destination with more grain.  From day 9
# every market is empty: hungry s/1 and s/2 have no destination.  ticksPerDay 2.
POP_MIGRATE_PARAMS = g2("9", "12", "3", "3", "1", "3", npcs="1", calendar=("2", "4", "1"),
                        start=("0", "210", "1"),
                        principals={"pA": [A0], "pB": [C0], "pC": ["n/2/0"]},
                        market={"stock": {"grain": "100"}, "maxTradeQty": "100"},
                        population={"start": "10", "grainPerMille": "1000", "workPerMille": "0",
                                    "toolWearPerMille": "0", "woodPerBirth": "0", "birthPerMille": "0",
                                    "birthEveryDays": "100", "starveDays": "100", "deathPerMille": "0",
                                    "migrateDays": "2", "migratePerMille": "200"})
scenario("g2-pop-migrate", [
    acc("pA", one("a1", A0, BUY("grain", "100"))),                 # o/1 T=1: s/0 has no grain
    tick(24),                                                      # T=1..24 (12 days)
], seed=seed_of(MIGRATE_SEED), params=POP_MIGRATE_PARAMS)

# ---- g2-pop-work (M5 S4a: the background population works its fields) ------------------------
# The fields of the g2-craft map (seed FIELDS_SEED: a replica of its two rings' fields): s/0 (4,7) owns the fields 4,6 < 5,7 < 5,8, s/1 (7,7) the fields 6,8 < 7,8 < 8,6
# < 8,7 < 8,8 (key byte order); every field starts at fieldCap 4 div 2 = 2 and never regrows.
# Population 6 each: need 6 a day, want (6 x 400 + 999) div 1000 = 3 (2.4 rounded up); hungry
# settlements move all their people (migratePerMille 1000, migrateDays 1) to one with more grain.
# T=1: pA's n/0/0 harvests field 4,6 (2 of 2: the population finds it empty); pB's n/1/0 buys s/1's
# 20 grain.  Day 1: s/0 takes 2 + 1 from 5,7 and 5,8 and eats 6; s/1 takes 2 + 1 from 6,8 and 7,8,
# eats 3 of 6 and moves to s/0 (empty settlement).  Day 2: s/0 (12, want 5) finds only the last 1 of
# 5,8 (its fields are spent); s/1 (0 people) works nothing.  Day 3: s/0 is hungry and nobody has more
# grain than its 0: no move.  T=7: pB gives s/1 10 grain.  Day 4: s/0's 12 resettle s/1.  Day 5: s/1
# takes 1 + 2 + 2 from 7,8, 8,6 and 8,7; day 6 the last 2 of 8,8.  ticksPerDay 3 (P3: the MOVE at
# T=1 and the WORK at T=2 both come before the first day start, as the single stage did at T=1).
POP_WORK_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="1", calendar=("3", "4", "1"),
                     start=("10", "100", "1"),
                     laws={"fieldCap": "4", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                           "oreMin": "2", "oreSpan": "1", "yieldField": "1", "yieldWood": "2",
                           "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5"},
                     principals={"pA": [A0], "pB": [C0]},
                     market={"stock": {"grain": "20"}, "maxTradeQty": "20"},
                     population={"start": "6", "max": "100", "grainPerMille": "1000", "workPerMille": "400",
                                 "birthPerMille": "0", "birthEveryDays": "100", "starveDays": "100",
                                 "deathPerMille": "0", "migrateDays": "1", "migratePerMille": "1000"})
scenario("g2-pop-work", [
    acc("pA", steps1("a1", A0, MV("4", "6"), WK("4,6"))),          # o/1 T=1, 2: n/0/0 empties 4,6
    acc("pB", one("b1", C0, BUY("grain", "20"))),                  # o/2 T=1: s/1 has no grain
    tick(9),                                                       # T=1..9 (days 1-3)
    acc("pB", one("b2", C0, TRR("s/1", "10", "grain"))),           # o/3 T=10: s/1 holds 10 grain
    tick(9),                                                       # T=10..18 (days 4-6)
], seed=seed_of(FIELDS_SEED), params=POP_WORK_PARAMS)

# ---- g2-pop-goods (M5 S4b: the population's tools and wood) ----------------------------------
# The fields of the g2-craft map (seed FIELDS_SEED); fields hold fieldCap 20 div 2 = 10 and never regrow.  Population 10 each: need
# (10 x 100 + 999) div 1000 = 1, w0 = (10 x 500 + 999) div 1000 = 5; toolWearPerMille 250 (2500 a
# day for 10 people), woodPerBirth 5, births 200 per mille every 2nd day (2 for 10 people).  Each
# market holds 78 grain (the granary cap 2 x 40 - 78 + 1 = 3 binds), 4 tools and 7 wood.  T=1: pA's
# n/0/0 buys s/0's 4 tools and 10 grain: s/0 works with no tools: w0 (5 + 1) div 2 = 3, under its
# cap 80 - 68 + 1 = 13.  s/1 keeps its tools: want min(5, 3) = 3 (the granary cap); toolAcc 2500 ->
# 2 tools worn, 500 carried; day 2: 3000 -> 2 more (its last), 1000 capped to 999; from day 3 it is
# halved too.  T=5: pB's n/1/0 gives s/1 a tool: day 3 999 + 2500 -> it wears out, 999 again.
# Day 2: 2 births each, but 7 wood allow 1 (5 into wood.sinks.build); day 4: 2 wood: none.
POP_GOODS_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="1", calendar=("2", "4", "1"),
                      start=("10", "200", "1"),
                      laws={"fieldCap": "20", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                            "oreMin": "2", "oreSpan": "1", "yieldField": "1", "yieldWood": "2",
                            "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5"},
                      principals={"pA": [A0], "pB": [C0]},
                      market={"stock": {"grain": "78", "wood": "7"}},
                      population={"start": "10", "max": "100", "grainPerMille": "100", "workPerMille": "500",
                                  "toolWearPerMille": "250", "woodPerBirth": "5", "birthPerMille": "200",
                                  "birthEveryDays": "2", "starveDays": "100", "deathPerMille": "0",
                                  "migrateDays": "100", "migratePerMille": "0"})
scenario("g2-pop-goods", [
    acc("pA", one("a1", A0, BUY("tools", "4"), BUY("grain", "10"))),   # o/1 T=1: s/0 has no tools
    tick(4),                                                       # T=1..4 (days 1, 2)
    acc("pB", one("b1", C0, TRR("s/1", "1", "tools"))),            # o/2 T=5: one tool for s/1
    tick(4),                                                       # T=5..8 (days 3, 4)
], seed=seed_of(FIELDS_SEED), params=POP_GOODS_PARAMS)

# ---- g2-tax (M4 S5) -----------------------------------------------------------------------------
# The g2-work map (centre (7,2)), three persons with 2 coin: n/0/0 (pA) gives its 2 coin to n/0/2
# (pC) at tick 0, so on day 1 (T=4) n/0/0 cannot pay, n/0/1 (internal) and n/0/2 (external)
# pay 1 each; n/0/1 pays again on day 2 and then has nothing; n/0/2 pays on days 1-4.
TAX_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="3", calendar=("4", "4", "1"),
                start=("5", "2", "2"),
                laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                      "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                      "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                      "sightRadius": "2", "ticksPerStep": "1", "restTicks": "6", "fatigueRecovery": "6"},
                principals={"pA": [A0], "pC": [A2]}, tax=("1", "0"))
scenario("g2-tax", [
    acc("pA", one("a1", A0, TRR(A2, "2", "coin"))),                # o/1 T=1
    tick(20),                                                      # T=1..20 (5 days)
], seed=seed_of(TAX_SEED), params=TAX_PARAMS)

# ---- g2-tax-wealth (M5 S3: head and wealth tax) --------------------------------------------------
# The g2-work map (centre (7,2)), three external persons with 100 coin; tax head 2, wealthPerMille
# 100.  At tick 0 n/0/0 (pA) gives all its coin and n/0/1 (pB) 99 to n/0/2 (pC, then 299).  Day 1:
# n/0/0 has 0 (pays 0), n/0/1 owes 2 + 1 x 100 div 1000 = 2 and pays the 1 it has, n/0/2 owes 2 +
# 299 x 100 div 1000 = 31.  Days 2-4: n/0/2 pays 2 + 10% of what is left.  ticksPerDay 4.
TAX_WEALTH_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="3", calendar=("4", "4", "1"),
                       start=("5", "100", "2"),
                       laws={"fieldCap": "10", "fieldGrowth": "0", "timberCap": "4", "timberGrowth": "0",
                             "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                             "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5"},
                       principals={"pA": [A0], "pB": [A1], "pC": [A2]}, tax=("2", "100"))
scenario("g2-tax-wealth", [
    acc("pA", one("a1", A0, TRR(A2, "100", "coin"))),              # o/1 T=1: n/0/0 0
    acc("pB", one("b1", A1, TRR(A2, "99", "coin"))),               # o/2 T=1: n/0/1 1, n/0/2 299
    tick(16),                                                      # T=1..16 (4 days)
], seed=seed_of(WORK_SEED), params=TAX_WEALTH_PARAMS)

# ---- g2-market-ceiling (M5 S4: the market buys no more than twice its target) -------------------
# One settlement, no site (fieldCap, timberCap, oreMin 0).  The market holds 78 grain (target 40:
# room 80 - 78 = 2 below the ceiling), 200 coin, grain priced 20 (bid 18).  Persons hold 12 grain
# (keep 8: a surplus of 4).  T=1: pA's n/0/0 tries to sell 3: 3 > 2: MARKET_EMPTY (under M4 the
# coin check alone, 3 x 18 <= 200, accepted it and the stock would be 81 > 80).  n/0/1 (internal)
# sees bidDepth min(200 div 18, 2) = 2 and sells 2 (T=2), not 4; then the room is 0: no sell
# candidate.  T=3: pA's sale of 1 fails MARKET_EMPTY at room 0.  ticksPerDay 50: no day start.
CEILING_PARAMS = g2("10", "10", "3", "1", "2", "5", npcs="2", calendar=("50", "4", "1"),
                    start=("12", "0", "1"),
                    laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "0", "timberGrowth": "0",
                          "oreMin": "0", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                          "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                          "sightRadius": "2", "ticksPerStep": "1", "restTicks": "3", "fatigueRecovery": "6"},
                    principals={"pA": [A0]},
                    market={"stock": {"grain": "78", "tools": "8"}, "price": {"grain": "20"}})   # P4: K closed
scenario("g2-market-ceiling", [
    acc("pA", one("a1", A0, SELL("grain", "3"))),                  # o/1 T=1: 3 > room 2
    tick(2),                                                       # T=1, 2 (n/0/1 sells 2 at T=2)
    acc("pA", one("a2", A0, SELL("grain", "1"))),                  # o/2 T=3: room 0
    tick(6),                                                       # T=3..8
], seed=seed_of(CEILING_SEED), params=CEILING_PARAMS)

# ---- g2-rumour (M4 S7, S8) ----------------------------------------------------------------------
# seed ..8b83 (a g2 v10 world with the same story, found by a second model), 14 x 10, lattice 3:
# s/0 (5,8) and s/1 (3,3) are 7 steps apart; s/2 (9,4) lies behind water: no pair with s/2 gets a
# board.  cellsPerDay 3: board[s/0, s/1] and
# board[s/1, s/0] are written every 7 div 3 = 2 days (T=8, 16, 24; ticksPerDay 4).  pA's n/0/0 sells
# its tool to s/0 at tick 0 (bid 27): s/0's 27 coin are gone, so n/0/1 (internal, sightRadius 1)
# cannot sell its wood at home.  At T=8, beside s/0's centre, it learns s/1 from the board (bidDepth
# wood 9) and at T=13 sets out from the woodlot (4,9) to sell its 6 wood there (T=21).
RUMOUR_PARAMS = g2("14", "10", "3", "3", "1", "3", npcs="2", calendar=("4", "4", "1"),
                   start=("8", "0", "1"),
                   laws={"fieldCap": "0", "fieldGrowth": "0", "timberCap": "6", "timberGrowth": "0",
                         "oreMin": "2", "oreSpan": "1", "yieldField": "2", "yieldWood": "2",
                         "yieldOre": "1", "toolBonus": "1", "toolLife": "5", "hungerMax": "5",
                         "sightRadius": "1", "ticksPerStep": "1", "restTicks": "4",
                         "fatigueRecovery": "2", "stepCost": "5"},
                   principals={"pA": [A0], "pB": [C0, D0], "pC": ["n/2/0", "n/2/1"]},
                   keep={"wood": "0"}, market={"coin": "27"}, rumour={"cellsPerDay": "3"})
scenario("g2-rumour", [
    acc("pA", one("a1", A0, SELL("tools", "1"))),                  # o/1 T=1: s/0's coin 27 -> 0
    tick(24),                                                      # T=1..24
], seed=seed_of(RUMOUR_SEED), params=RUMOUR_PARAMS)

# ---- g2-year-small: one autonomous year with markets, population, tax and rumours ---------------
# The g2-craft map, two settlements, three NPCs each, no principal: every person is internal.
# ticksPerDay 4, a 24-day year (4 seasons of 6 days, fields grow in seasons 0-2): 96 ticks.
# Prices are high enough (grain 20, ore 30, tools 60, wood 20) for the NPCs to trade; stock =
# target.  Population 75 per settlement eats 3 grain a day, births every 6th day, tax head 1 and
# 20 per mille of the coin,
# boards every day (the centres are 3 apart).
YEAR_PARAMS = g2("10", "10", "3", "2", "1", "3", npcs="3", calendar=("4", "24", "6"),
                 start=("4", "40", "2"),
                 laws={"fieldCap": "12", "fieldGrowth": "1", "timberCap": "8", "timberGrowth": "1",
                       "oreMin": "3", "oreSpan": "3", "yieldField": "4", "yieldWood": "3",
                       "yieldOre": "1", "toolBonus": "1", "toolLife": "4",
                       "growingSeasons": ["0", "1", "2"], "hungerMax": "10",
                       "sightRadius": "3", "ticksPerStep": "1", "restTicks": "6",
                       "fatigueRecovery": "2"},
                 principals={},
                 market={"price": {"grain": "20", "ore": "30", "tools": "60", "wood": "20"},
                         "priceMax": "200"},
                 keep={"grain": "4", "ore": "0", "tools": "1", "wood": "0"},
                 population={"start": "75", "birthEveryDays": "6"}, tax=("1", "20"))
scenario("g2-year-small", [tick(96)], seed=seed_of(CRAFT_SEED), params=YEAR_PARAMS)


# ==========================================================================================
# Phase 2 M1 (phase2-rules-m1.md S10): incarnation, experience, SAY, config-v1 and routines
# ==========================================================================================
# All five (and the P3 scenarios below) use seed P2_SEED, 10 x 10, lattice 3: s/0 at (8,5) and s/1
# at (2,5).  Around s/0 (the g2 v6 world of seed ..5, kept by a replica search): woodlot (7,4),
# fields (8,4), (7,5), (7,6), (8,6), (9,6), water (9,4), (9,5); (8,3) and (8,7) are plains.  Around
# s/1 (g2 v10; the replica search keeps s/0's ring only): woodlots (1,4), (1,5), (1,6), mines (2,4), (3,4), (3,5),
# fields (2,6), (3,6).
# The background population (when there is one) neither eats, works, wears tools nor grows
# (grainPerMille, workPerMille, toolWearPerMille, woodPerBirth, birthPerMille 0): it only gives
# bodies.  The genesis persons named in principals are external and have muse rows (P2 S4.1).
P2_SEED = "3f18415"     # g2 v10
P2_POP = {"grainPerMille": "0", "workPerMille": "0", "toolWearPerMille": "0", "woodPerBirth": "0",
          "birthPerMille": "0"}


def p2(npcs, ticks_per_day, start, principals, pop_start="0", laws=None, limits=None, muse=None):
    return g2("10", "10", "3", "2", "1", "3", npcs=npcs, calendar=(ticks_per_day, "4", "1"), start=start,
              principals=principals, laws=laws, limits=limits, muse=muse,
              population=dict(P2_POP, start=pop_start))


def inc(principal, settlement):
    """The admin op incarnate (P2 S5, S10)."""
    return {"op": "incarnate", "principal": principal, "settlement": settlement}


def SAY(text_b64):
    return {"kind": "SAY", "textB64": text_b64}


def config(key, actor, attention=None, routine=False):
    """config-v1 (P2 S7); routine=False leaves the field out, None sends null."""
    out = {"schema": "config-v1", "key": key, "actor": actor}
    if attention is not None:
        out["attention"] = attention
    if routine is not False:
        out["routine"] = routine
    return out


def routine(stages, max_runs, until, hunger, every="1", stop_after=None):
    """A routine (P3 S5.1); stopAfterFailures defaults to maxRuns."""
    return {"plan": [{"after": after, "ops": ops} for after, ops in stages], "maxRuns": max_runs,
            "untilTick": until, "stopIfHungerAtLeast": hunger, "everyTicks": every,
            "stopAfterFailures": max_runs if stop_after is None else stop_after}


def say_cmd(key, actor, text_b64, expires="60"):
    return one(key, actor, SAY(text_b64), expires=expires)


M1, M2, M3 = "m/1", "m/2", "m/3"
# Base64 texts (RFC 4648 S4), decoded: "hi", "yo", "no", "later", "ping", "12345678" (8 bytes),
# U+1F600 (F0 9F 98 80), "e" + U+0301 (65 CC 81, not NFC).  Rejected: "AB" with a non-zero pad
# bit (QUJ=), without padding (QUI), with a space (QU I=), the URL alphabet (-_8=), nothing (""),
# 9 bytes (123456789 > maxSpeechBytes 8), and well-formed Base64 of malformed UTF-8: an overlong
# "/" (C0 AF), a surrogate (ED A0 80 = U+D800) and U+110000 (F4 90 80 80).
HI, YO, NO, LATER, PING = "aGk=", "eW8=", "bm8=", "bGF0ZXI=", "cGluZw=="
EIGHT, SMILE, NOT_NFC = "MTIzNDU2Nzg=", "8J+YgA==", "ZcyB"
BAD_B64 = ["QUJ=", "QUI", "QU I=", "-_8=", "", "MTIzNDU2Nzg5"]
BAD_UTF8 = ["wK8=", "7aCA", "9JCAgA=="]


def say_text(key, actor, text_b64):
    """The canonical text of a one-SAY command (for acceptRaw)."""
    return ('{"schema":"command-v1","key":"%s","actor":"%s","expiresTick":"60","plan":[{"after":"0",'
            '"ops":[{"kind":"SAY","textB64":"%s"}]}]}' % (key, actor, text_b64))


# ---- g2-incarnate (P2 S5) ------------------------------------------------------------------------
# One person per settlement, both external (pA: n/0/0, pB: n/1/0); population 1 per settlement.
# t=0: pX incarnates at s/0 (m/1 at the centre (8,5)); its second try is ALREADY_INCARNATE; pY finds
# s/0 empty (NO_POPULATION), names an unknown settlement (NOT_AVAILABLE), sys/ and a non-Id are
# INVALID_DECLARATION; pA already owns the muse row of n/0/0 (ALREADY_INCARNATE); pY incarnates at
# s/1 (m/2 at (2,5)).  pX's m/1 moves to the field (8,4) and harvests 4 (no tool); pY cannot command
# m/1; pY's m/2 has no grain to sell (INSUFFICIENT).  T=4 (day 1): the daily items, then s/0 is
# still empty.  ticksPerDay 4.  P3: the MOVE (T=1) and the WORK (T=2) are two stages.
INC_PARAMS = p2("1", "4", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, pop_start="1")
scenario("g2-incarnate", [
    inc("pX", "s/0"),                                              # m/1: s/0 1 -> 0
    inc("pX", "s/1"),                                              # ALREADY_INCARNATE
    inc("pY", "s/0"),                                              # NO_POPULATION
    inc("pY", "s/7"),                                              # NOT_AVAILABLE
    inc("sys/admin", "s/1"),                                       # INVALID_DECLARATION
    inc("pY", "s 1"),                                              # INVALID_DECLARATION
    inc("pA", "s/1"),                                              # ALREADY_INCARNATE (genesis n/0/0)
    inc("pY", "s/1"),                                              # m/2: s/1 1 -> 0
    acc("pX", steps1("x1", M1, MV("8", "4"), WK("8,4"))),          # o/1 T=1, 2: grain 4
    acc("pY", one("y1", M1, MV("7", "5"))),                        # not pY's body: NOT_AVAILABLE
    acc("pY", one("y2", M2, SELL("grain", "1"))),                  # o/2 T=1: INSUFFICIENT
    tick(4),                                                       # T=1..4 (day 1 at T=4)
    inc("pZ", "s/0"),                                              # NO_POPULATION
], seed=seed_of(P2_SEED), params=INC_PARAMS)

# ---- g2-say (P2 S6) ------------------------------------------------------------------------------
# Two persons per settlement: n/0/0 (pA) and n/1/0, n/1/1 (pB) external, n/0/1 internal (an NPC: no
# muse row, so it never hears); population 3 at s/0; hearRadius 1, maxSpeechBytes 8; ticksPerDay 50.
# t=0: pX, pY, pZ incarnate m/1, m/2, m/3 at (8,5); m/2 walks to (8,6) at T=1 and to (8,7) at T=2
# (P3: one MOVE a stage).  Rejections at t=0: six malformed Base64 texts and three malformed UTF-8
# texts (accept), and acceptRaw of the non-canonical Base64 and of the three UTF-8 cases.  T=2, in
# order: m/2's second step (its job was enqueued at T=1); m/1 says "hi" at (8,5): m/3 and n/0/0 hear
# it (actorId byte order), m/2 at (8,7) (Chebyshev 2) is too far, the speaker and the NPC do not; m/3
# steps to (8,6) and says "yo" in the same stage: heard at (8,6) by m/1, m/2 and n/0/0; n/0/0's
# two-stage order fails in its stage-0 dry run (BUY tools: coin 10 < 30): the SAY of its stage 0
# never reaches anybody.  T=3: n/0/0 walks to (7,5) (stage 0; the SAY of stage 1 waits); m/1 says
# 8 bytes, m/3 an emoji, m/2 a text that is not NFC.  T=5: n/0/0's stage 1 speaks at (7,5).
SAY_PARAMS = p2("2", "50", ("5", "10", "2"), {"pA": [A0], "pB": [C0, D0]}, pop_start="3",
                muse={"hearRadius": "1", "maxSpeechBytes": "8"})
scenario("g2-say", [
    inc("pX", "s/0"), inc("pY", "s/0"), inc("pZ", "s/0"),           # m/1, m/2, m/3 at (8,5)
    acc("pY", steps1("y1", M2, MV("8", "6"), MV("8", "7"))),        # o/1 T=1, 2: m/2 to (8,7)
] + [acc("pX", say_cmd("xb%d" % i, M1, t)) for i, t in enumerate(BAD_B64 + BAD_UTF8)] + [
    raw("pX", say_text("xr0", M1, "QUJ=")),
    raw("pX", say_text("xr1", M1, "wK8=")),
    raw("pX", say_text("xr2", M1, "7aCA")),
    raw("pX", say_text("xr3", M1, "9JCAgA==")),
    tick(1),                                                         # T=1
    acc("pX", say_cmd("x1", M1, HI)),                                # o/2 T=2: "hi" at (8,5)
    acc("pZ", one("z1", M3, MV("8", "6"), SAY(YO))),                 # o/3 T=2: "yo" at (8,6)
    acc("pA", cmd("a1", A0, "60", ("0", [SAY(NO)]), ("1", [BUY("tools", "1")]))),   # o/4: dry run fails
    tick(1),                                                         # T=2
    acc("pA", cmd("a2", A0, "60", ("0", [MV("7", "5")]), ("2", [SAY(LATER)]))),   # o/5 T=3 and T=5
    acc("pX", say_cmd("x2", M1, EIGHT)),                             # o/6 T=3: 8 bytes
    acc("pZ", say_cmd("z2", M3, SMILE)),                             # o/7 T=3: 4-byte UTF-8
    acc("pY", say_cmd("y2", M2, NOT_NFC)),                           # o/8 T=3: not NFC
    tick(3),                                                         # T=3..5
], seed=seed_of(P2_SEED), params=SAY_PARAMS)

# ---- g2-routine (P2 S7, S8) ----------------------------------------------------------------------
# n/0/0 is listed by pA and pB (its owner is pA, the first key), n/1/0 by pC; population 2 per
# settlement; maxRoutineRuns 5; at most 1 live order per principal; ticksPerDay 4.
# t=0: m/1 (pX, s/0) walks to the field (8,4); pX sets its routine [WORK 8,4] x 3 (stop at hunger 2);
# pY sets m/2's routine [SAY "ping"] until tick 3.  Refused: pB's config of n/0/0 (pB holds "command"
# but is not the owner), pY's config of m/1 (no authority), maxRuns 6 > 5, untilTick = E, a config
# with neither field, and a cancel naming the config's key.
# T=1: o/1 runs, then the routine phase makes r/1/m/1 and r/1/m/2 (runs 1).  t=1: pX's two-stage
# command is admitted although the routine order is live (routine orders do not count), a third
# command is BUSY.  T=2: both routine orders and stage 0 of o/4 run; m/1 now waits for its owner's
# order (o/4 waiting until T=5); m/2 gets r/2/m/2.  T=3: m/2's routine EXPIRED (runs 2).  t=3: a new
# routine for m/2 that stops at hunger 1: T=4 (day 1, m/2 has no grain): HUNGRY (runs 0).  T=5: o/4
# ends; r/5/m/1 (runs 2), r/6/m/1 (runs 3); T=7: MAX_RUNS.  T=8: day 2.
# P2 S12 cases: t=8: pB (who shares n/0/0 but is not its owner) commands it: the owner's log shows
# orderKey null; pX gives m/1 a new routine [SAY "ping"].  T=9: r/9/m/1 is made; the switch to the
# r8 alias at t=9 cancels it (RULES_SWITCHED, an "order" item) and keeps the routine; T=10 the
# routine phase makes r/10/m/1, which speaks at T=11.
# P3: every routine has everyTicks 1 and stopAfterFailures = maxRuns; the routine phase of P3 S5.2
# gives the same runs and stops here (the cancelled r/9/m/1 counts as one failure).
ROUTINE_PARAMS = p2("1", "4", ("5", "10", "1"), {"pA": [A0], "pB": [A0], "pC": [C0]}, pop_start="2",
                    limits={"maxLiveOrdersPerPrincipal": "1"}, muse={"maxRoutineRuns": "5"})
WORK84 = [("0", [WK("8,4")])]
scenario("g2-routine", [
    inc("pX", "s/0"), inc("pY", "s/1"),                              # m/1 (8,5), m/2 (2,5)
    acc("pX", one("x1", M1, MV("8", "4"))),                          # o/1 T=1
    acc("pX", config("c1", M1, routine=routine(WORK84, "3", "100", "2"))),          # applied
    acc("pY", config("c2", M2, routine=routine([("0", [SAY(PING)])], "5", "3", "9"))),   # applied
    acc("pB", config("c3", A0, attention=dict(mwref.DEFAULT_ATTENTION, daily="wake"))),  # not the owner
    acc("pY", config("c4", M1, routine=None)),                       # no authority over m/1
    acc("pX", config("c5", M1, routine=routine(WORK84, "6", "100", "2"))),          # maxRuns > 5
    acc("pX", config("c6", M1, routine=routine(WORK84, "3", "1", "2"))),            # untilTick = E
    acc("pX", config("c7", M1)),                                     # neither field: INVALID
    acc("pX", cancel("k9", "c1")),                                   # a config is no command
    tick(1),                                                         # T=1
    acc("pX", cmd("x2", M1, "60", ("0", [SAY(HI)]), ("3", [SAY(HI)]))),   # o/4: not BUSY
    acc("pX", say_cmd("x3", M1, HI)),                                # BUSY: o/4 is live
    tick(2),                                                         # T=2, 3
    acc("pY", config("c8", M2, routine=routine([("0", [SAY(PING)])], "5", "100", "1"))),
    tick(5),                                                         # T=4..8
    acc("pB", one("b1", A0, TRR("s/0", "1", "grain"))),              # o/6 T=9: not the owner's
    acc("pX", config("c9", M1, routine=routine([("0", [SAY(PING)])], "5", "100", "9"))),
    tick(1),                                                         # T=9: r/9/m/1
    switch_to(R14A),                                                  # cancels r/9/m/1
    tick(2),                                                         # T=10, 11
], seed=seed_of(P2_SEED), params=ROUTINE_PARAMS)

# ---- g2-attention (P2 S4.2) ----------------------------------------------------------------------
# Population 1 per settlement; n/0/0 (pA) and n/1/0 (pB) external; ticksPerDay 2 (days at T=2, 4,
# 6).  m/1 (pX) starves (no grain).  Default levels until t=2: born notify, order completed notify,
# failed and cancelled wake, heard notify, daily low (hunger 1 < hungerWake 3).  t=2: pX sets
# daily notify, heard wake, hungerWake 2, orderDone low, orderFailed notify, routineStopped low and a
# one-run routine; pA sets n/0/0's daily to wake.  From then on: heard wake, daily wake at hunger 2
# (m/1) and with hunger 0 (n/0/0, daily wake), the routine's order low, routineStopped low.
ATT_PARAMS = p2("1", "2", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, pop_start="1")
ATT_NEW = {"contract": "low", "daily": "notify", "heard": "wake", "hungerWake": "2", "orderDone": "low",
           "orderFailed": "notify", "org": "low", "research": "low", "routineStopped": "low"}   # C3 S9: nine fields
scenario("g2-attention", [
    inc("pX", "s/0"),                                                # m/1 born (notify)
    acc("pX", one("x1", M1, MV("8", "4"))),                          # o/1 T=1 completed
    acc("pX", one("x2", M1, SELL("grain", "1"))),                    # o/2 T=1 at (8,4): NA
    acc("pX", cmd("x3", M1, "60", ("0", [SAY(HI)]), ("5", [SAY(HI)]))),   # o/3 waiting
    acc("pA", say_cmd("a1", A0, YO)),                                # o/4 T=1: m/1 hears
    tick(1),                                                         # T=1
    acc("pX", cancel("k1", "x3")),                                   # c/5 T=2: cancelled
    tick(1),                                                         # T=2 (day 1)
    acc("pX", config("c1", M1, attention=ATT_NEW, routine=routine([("0", [SAY(PING)])], "1", "100", "9"))),
    acc("pA", config("c2", A0, attention=dict(mwref.DEFAULT_ATTENTION, daily="wake"))),
    acc("pA", say_cmd("a2", A0, YO)),                                # o/8 T=3: heard (wake)
    tick(4),                                                         # T=3..6
], seed=seed_of(P2_SEED), params=ATT_PARAMS)

# ---- g2-budget-pools (P2 S3) ---------------------------------------------------------------------
# Four persons per settlement: n/0/0 (pA) and every n/1/x (pB) external; n/0/1, n/0/2, n/0/3 are NPCs
# with no grain, no coin and no tool (toolsEvery 100): at T=1 each chooses a field one step away, a
# two-stage mind order [MOVE, WORK] costing 7 at stage 0 and 2 at stage 1 (ticksPerStep 1).
# mindBudget 11, tickBudget 8.  pA's one-stage SAY commands cost 2n + 2 for n SAYs: 4 and 8.
# T=2: m/1/n/0/1/0 (7) runs, m/1/n/0/2/0 (7 > 4) cuts the mind pool; pA's j/1/0 (4) still runs.  Under
#   r7 (one budget of 8 for every job) the second mind job would have stopped the tick and deferred
#   j/1/0.
# T=3: mind: m/1/n/0/2/0 runs, m/1/n/0/3/0 (7 > 4) is cut and the stage-1 job m/1/n/0/1/1 (2 <= 4)
#   is deferred behind it; principal: j/2/0 (4) runs, j/3/0 (8 > 4) is cut and j/4/0 (4 <= 4) is
#   deferred behind it.
# T=4: m/1/n/0/3/0 and m/1/n/0/1/1 run; j/3/0 (8) empties the principal pool and j/4/0 is cut; the
#   mind job m/1/n/0/2/1 after it still runs (4 - 2 = 2 left).
POOLS_PARAMS = p2("4", "50", ("0", "0", "100"), {"pA": [A0], "pB": [C0, D0, "n/1/2", "n/1/3"]},
                  laws={"ticksPerStep": "1"}, limits={"mindBudget": "11", "tickBudget": "8"})
scenario("g2-budget-pools", [
    tick(1),                                                         # T=1: three mind orders
    acc("pA", say_cmd("a1", A0, HI)),                                # o/1 cost 4
    tick(1),                                                         # T=2
    acc("pA", say_cmd("a2", A0, HI)),                                # o/2 cost 4
    acc("pA", one("a3", A0, SAY(HI), SAY(HI), SAY(HI))),             # o/3 cost 8
    acc("pA", say_cmd("a4", A0, HI)),                                # o/4 cost 4
    tick(4),                                                         # T=3..6
], seed=seed_of(P2_SEED), params=POOLS_PARAMS)



# ==========================================================================================
# Phase 2 M3b (phase2-rules-m3.md S8): the body's pace, the fatigue limit, the improved routine.
# Generator g2 version 7, rule bundle r9.  The world of the P2 scenarios (seed P2_SEED).
# ==========================================================================================
M4, M5, M6 = "m/4", "m/5", "m/6"

# ---- g2-pace-structure (P3 S3.4) ---------------------------------------------------------------------
# ticksPerStep 2.  n/0/0 (pA) at (8,5), n/1/0 (pB) at (2,5).  Refused at acceptance (INVALID_DECLARATION)
# in a command and in a routine alike: two MOVEs in a stage, a WORK and a CRAFT in a stage, a MOVE and a
# CRAFT in a stage, after 1 behind a MOVE stage, and after 1 behind a stage holding a MOVE and a SAY.
# Also refused: the routine fields of P3 S5.1 (everyTicks 0 and "01", stopAfterFailures 0 and > maxRuns,
# the M1 shape without the two fields).  Accepted: one body op with non-body ops (TRANSFER, SAY) in a
# stage, after == ticksPerStep behind a MOVE, after 1 behind a WORK; a stage of SELL, BUY, TRANSFER and
# SAY only; a routine [MOVE] after 2 [MOVE].  T=1: o/1's stage 0 (TRANSFER, SAY, MOVE to (8,4)); T=3 and
# T=4 its WORKs.  pB's o/2 trades at s/1 at T=1; its routine walks to (2,6) at T=2 and back at T=4.
PS_PARAMS = p2("1", "50", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, laws={"ticksPerStep": "2"})
PS_GOOD = [("0", [MV("2", "6")]), ("2", [MV("2", "5")])]
scenario("g2-pace-structure", [
    acc("pA", one("v1", A0, MV("8", "4"), MV("8", "3"))),                         # two MOVEs
    acc("pA", one("v2", A0, WK("8,4"), CRAFT)),                                    # WORK and CRAFT
    acc("pA", one("v3", A0, MV("8", "4"), CRAFT)),                                 # MOVE and CRAFT
    acc("pA", cmd("v4", A0, "60", ("0", [MV("8", "4")]), ("1", [WK("8,4")]))),     # after 1 < 2
    acc("pA", cmd("v5", A0, "60", ("0", [SAY(HI)]), ("2", [MV("8", "4"), SAY(YO)]), ("1", [WK("8,4")]))),
    acc("pA", cmd("ok1", A0, "60", ("0", [TRR(C0, "1", "coin"), SAY(HI), MV("8", "4")]),
                  ("2", [WK("8,4")]), ("1", [WK("8,4")]))),                        # o/1
    acc("pB", one("ok2", C0, SELL("grain", "1"), BUY("grain", "1"), TRR(A0, "1", "coin"), SAY(YO))),  # o/2
    acc("pA", config("r1", A0, routine=routine([("0", [MV("8", "4"), MV("8", "3")])], "3", "100", "99"))),
    acc("pA", config("r2", A0, routine=routine([("0", [WK("8,4"), CRAFT])], "3", "100", "99"))),
    acc("pA", config("r3", A0, routine=routine([("0", [MV("8", "4")]), ("1", [WK("8,4")])], "3", "100", "99"))),
    acc("pA", config("r4", A0, routine=routine([("0", [SAY(HI)])], "3", "100", "99", every="0"))),
    acc("pA", config("r5", A0, routine=routine([("0", [SAY(HI)])], "3", "100", "99", every="01"))),
    acc("pA", config("r6", A0, routine=routine([("0", [SAY(HI)])], "3", "100", "99", stop_after="0"))),
    acc("pA", config("r7", A0, routine=routine([("0", [SAY(HI)])], "3", "100", "99", stop_after="4"))),
    acc("pA", config("r8", A0, routine={"plan": [{"after": "0", "ops": [SAY(HI)]}], "maxRuns": "3",
                                        "untilTick": "100", "stopIfHungerAtLeast": "99"})),   # the M1 shape
    acc("pB", config("r9", C0, routine=routine(PS_GOOD, "1", "100", "99"))),     # applied
    tick(5),                                                                       # T=1..5
], seed=seed_of(P2_SEED), params=PS_PARAMS)

# ---- g2-pace-parallel (P3 S3.2, S3.3) ------------------------------------------------------------------
# ticksPerStep 2, ticksPerDay 50; population 2 at s/0.  t=0: pX and pY incarnate m/1 and m/2 at (8,5).
# T=1 in acceptance order: o/1 (m/1) says "hi" (its dry run walks (8,5) -> (8,6)); o/2 walks m/1 to the
# field (8,4) (readyTick 3); o/3 says "yo" (its dry run walks (8,4) -> (7,4): no pace in the dry run);
# o/4 walks m/2 to (7,5) (readyTick 3); o/5 tries to walk m/2 on to (7,6): PACE.  t=1: o/6 (WORK at
# (8,4)) and o/7 (a SAY: the due tick moves for every command, P3 S10) show eligibleTick max(2, 3) = 3;
# q4 (expiresTick 3) would be due at 3 and expire there before its first stage: refused (P3 S10,
# reachability from the shifted due tick); o/8 (expiresTick 4, the boundary) is accepted and works at 3;
# n/0/0's o/9 keeps eligibleTick 2 (readyTick 0).
# T=2: o/1's MOVE to (8,6) is NOT_AVAILABLE (not adjacent: the location checks come before the pace),
# o/3's MOVE to (7,4) fails PACE (2 < 3).  T=3: o/6 and o/8 work (readyTick 4), o/7 speaks.
# t=4: o/10 walks m/1 to (8,3) at T=5 (readyTick 7); pX gives m/1 a one-run routine [SAY] and pY gives
# m/2 a one-run routine [WORK 7,5].  T=5: r/5/m/1 is due max(6, 7) = 7, r/5/m/2 max(6, 4) = 6.  t=5:
# pY's o/11 [WORK 7,5] is due 6 as well: at T=6 the routine order runs first (smaller enqueueSeq) and
# o/11 fails PACE.  T=6: m/2's routine stops (MAX_RUNS); T=7: m/1 speaks and its routine stops.
PP_PARAMS = p2("1", "50", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, pop_start="2", laws={"ticksPerStep": "2"})
scenario("g2-pace-parallel", [
    inc("pX", "s/0"), inc("pY", "s/0"),                                            # m/1, m/2 at (8,5)
    acc("pX", cmd("p1", M1, "60", ("0", [SAY(HI)]), ("1", [MV("8", "6")]))),       # o/1
    acc("pX", one("p2", M1, MV("8", "4"))),                                        # o/2
    acc("pX", cmd("p3", M1, "60", ("0", [SAY(YO)]), ("1", [MV("7", "4")]))),       # o/3
    acc("pY", one("q1", M2, MV("7", "5"))),                                        # o/4
    acc("pY", one("q2", M2, MV("7", "6"))),                                        # o/5 PACE
    tick(1),                                                                       # T=1
    acc("pX", one("p4", M1, WK("8,4"))),                                           # o/6 eligible 3
    acc("pY", say_cmd("q3", M2, PING)),                                            # o/7 eligible 3
    acc("pY", one("q4", M2, WK("7,5"), expires="3")),                              # unreachable: INVALID
    acc("pY", one("q4b", M2, WK("7,5"), expires="4")),                             # o/8 T=3
    acc("pA", say_cmd("a1", A0, NO)),                                              # o/9 eligible 2
    tick(3),                                                                       # T=2..4
    acc("pX", one("p5", M1, MV("8", "3"))),                                        # o/10 T=5
    acc("pX", config("c1", M1, routine=routine([("0", [SAY(PING)])], "1", "100", "99"))),
    acc("pY", config("c2", M2, routine=routine([("0", [WK("7,5")])], "1", "100", "99"))),
    tick(1),                                                                       # T=5
    acc("pY", one("q5", M2, WK("7,5"))),                                           # o/11 PACE at 6
    tick(3),                                                                       # T=6..8
], seed=seed_of(P2_SEED), params=PP_PARAMS)

# ---- g2-exhausted (P3 S4) ------------------------------------------------------------------------------
# fatigueMax 2, fatigueRecovery 1, ticksPerDay 10 (days at T=10, 20), fieldCap 100 (the field (7,5) holds
# 50).  n/0/0 (pA, a tool: yield 4 + 2) at (8,5).
# T=1: o/1 [MOVE, WORK, WORK, WORK] fails in its stage-0 dry run: the third WORK finds fatigue 2
#   (EXHAUSTED), nothing happens; o/2 [MOVE] / 1 [WORK] / 2 [WORK] passes its dry run and walks.
# T=2: o/2's WORK (fatigue 1).  t=2: o/3 [WORK], T=3: fatigue 2.  T=4: o/2's stage 2 fails EXHAUSTED.
# T=10 (day 1): fatigue 1.  t=10: o/4 [SAY] / 2 [WORK]; t=11: o/5 [SAY] / 1 [WORK]; both dry runs pass.
# T=13: o/4's WORK succeeds after the recovery (fatigue 2, readyTick 14); o/5's WORK in the same tick
#   fails PACE (the pace is checked before the fatigue).  t=13: o/6 [MOVE to (8,5)] / [CRAFT]: the dry
#   run's CRAFT at the centre is EXHAUSTED, before INSUFFICIENT (no wood, no ore).
# T=20 (day 2): fatigue 1.  t=20: o/7 [CRAFT] at (7,5): NOT_AVAILABLE (not a centre: before the fatigue);
#   o/8 [WORK] succeeds at T=21 (fatigue 2); t=21: o/9 [WORK] fails EXHAUSTED at T=22.
EX_PARAMS = p2("1", "10", ("5", "10", "1"), {"pA": [A0], "pB": [C0]},
               laws={"fieldCap": "100", "fatigueMax": "2", "fatigueRecovery": "1"})
scenario("g2-exhausted", [
    acc("pA", steps1("e1", A0, MV("7", "5"), WK("7,5"), WK("7,5"), WK("7,5"))),    # o/1 EXHAUSTED (dry run)
    acc("pA", cmd("e2", A0, "60", ("0", [MV("7", "5")]), ("1", [WK("7,5")]), ("2", [WK("7,5")]))),   # o/2
    tick(2),                                                                       # T=1, 2
    acc("pA", one("e3", A0, WK("7,5"))),                                           # o/3 T=3
    tick(8),                                                                       # T=3..10
    acc("pA", cmd("e4", A0, "60", ("0", [SAY(HI)]), ("2", [WK("7,5")]))),          # o/4 T=11, 13
    tick(1),                                                                       # T=11
    acc("pA", cmd("e5", A0, "60", ("0", [SAY(YO)]), ("1", [WK("7,5")]))),          # o/5 T=12, 13 PACE
    tick(2),                                                                       # T=12, 13
    acc("pA", steps1("e6", A0, MV("8", "5"), CRAFT)),                              # o/6 EXHAUSTED (dry run)
    tick(7),                                                                       # T=14..20
    acc("pA", one("e7", A0, CRAFT)),                                               # o/7 NOT_AVAILABLE
    acc("pA", one("e8", A0, WK("7,5"))),                                           # o/8 ok
    tick(1),                                                                       # T=21
    acc("pA", one("e9", A0, WK("7,5"))),                                           # o/9 EXHAUSTED
    tick(1),                                                                       # T=22
], seed=seed_of(P2_SEED), params=EX_PARAMS)

# ---- g2-routine-every (P3 S5) --------------------------------------------------------------------------
# ticksPerDay 3 (day d starts at T = 3d), a 4-day year of 1-day seasons, only season 3 grows; fieldCap 6
# (the field (8,4) holds 3), fieldGrowth 1, yieldField 2; population 1 per settlement.
# m/1 (pX, s/0) walks to (8,4) at T=1; its routine [WORK 8,4] runs every 3 ticks (lastRunTick 1, 4, 7,
# 10, 13, 16; each order runs at the next tick, on day 0, 1, 2, 3, 4, 5): 3 -> 1 (ok), 1 -> 0 (ok),
# DEPLETED (failures 1), day 3 grew 1: ok (failures back to 0), DEPLETED (1), DEPLETED (2): at T=17 the
# routine stops FAILING with runs 6.
# m/2 (pY, s/1): routine [SAY] / 4 [SAY], everyTicks 2, maxRuns 2: r/1/m/2 runs at T=2 and T=6, so the
# next run waits for it (T=6 >= 1 + 2): r/6/m/2 runs at T=7 and T=11; MAX_RUNS at T=11.
RE_PARAMS = p2("1", "3", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, pop_start="1",
               laws={"fieldCap": "6", "fieldGrowth": "1", "yieldField": "2", "growingSeasons": ["3"]})
scenario("g2-routine-every", [
    inc("pX", "s/0"), inc("pY", "s/1"),                                            # m/1 (8,5), m/2 (2,5)
    acc("pX", one("x1", M1, MV("8", "4"))),                                        # o/1 T=1
    acc("pX", config("c1", M1, routine=routine([("0", [WK("8,4")])], "10", "100", "99", every="3",
                                               stop_after="2"))),
    acc("pY", config("c2", M2, routine=routine([("0", [SAY(PING)]), ("4", [SAY(PING)])], "2", "100", "99",
                                               every="2"))),
    tick(19),                                                                      # T=1..19
], seed=seed_of(P2_SEED), params=RE_PARAMS)

# ---- g2-routine-maxruns (P3 S5.2) ----------------------------------------------------------------------
# ticksPerDay 4 (day 1 at T=4), population 3 per settlement, lifespanTicks 6 (every muse's body ends at
# 6).  Six muses at t=0: m/1, m/2, m/3 at s/0 (8,5); m/4, m/5, m/6 at s/1 (2,5); none has grain.
# m/1: [SAY] maxRuns 2: r/1 (T=2), r/2 (T=3); at T=3 MAX_RUNS, after the "order" item of r/2/m/1.
# m/2: [SELL grain 1] maxRuns 2, stopAfterFailures 2: both runs fail INSUFFICIENT; T=3: FAILING before
#   MAX_RUNS.
# m/3: [SAY] maxRuns 1, untilTick 2: T=2: MAX_RUNS before EXPIRED.
# m/4: [SAY] maxRuns 5, untilTick 4, stopIfHungerAtLeast 1, everyTicks 10: at T=4 (hunger 1) EXPIRED
#   before HUNGRY (and the stop checks come before the everyTicks wait).
# m/5: [SAY] / 4 [SAY] maxRuns 1, untilTick 3, stopIfHungerAtLeast 1, stopAfterFailures 1: r/1/m/5 is
#   still waiting at t=5, when the switch to the r9 alias cancels it (RULES_SWITCHED: a failure, P3
#   S5.3).  T=6: failures 1, runs 1, T >= untilTick, hunger 1 and T >= body.end: NO_BODY first.
# m/6: untilTick 3, but its owner's o/1 ([SAY] / 4 [SAY]) is live until T=5: the routine waits (step 1)
#   and stops EXPIRED at T=5 with runs 0.
RM_PARAMS = p2("1", "4", ("5", "10", "1"), {"pA": [A0], "pB": [C0]}, pop_start="3",
               muse={"lifespanTicks": "6"})
SAY1 = [("0", [SAY(PING)])]
scenario("g2-routine-maxruns", [
    inc("pX", "s/0"), inc("pY", "s/0"), inc("pZ", "s/0"),                          # m/1, m/2, m/3
    inc("pW", "s/1"), inc("pV", "s/1"), inc("pU", "s/1"),                          # m/4, m/5, m/6
    acc("pU", cmd("u1", M6, "60", ("0", [SAY(HI)]), ("4", [SAY(HI)]))),            # o/1 T=1, 5
    acc("pX", config("c1", M1, routine=routine(SAY1, "2", "100", "99"))),
    acc("pY", config("c2", M2, routine=routine([("0", [SELL("grain", "1")])], "2", "100", "99"))),
    acc("pZ", config("c3", M3, routine=routine(SAY1, "1", "2", "99"))),
    acc("pW", config("c4", M4, routine=routine(SAY1, "5", "4", "1", every="10"))),
    acc("pV", config("c5", M5, routine=routine([("0", [SAY(PING)]), ("4", [SAY(PING)])], "1", "3", "1"))),
    acc("pU", config("c6", M6, routine=routine(SAY1, "5", "3", "99"))),
    tick(5),                                                                       # T=1..5
    switch_to(R14A),                                                                # cancels r/1/m/5
    tick(2),                                                                       # T=6, 7
], seed=seed_of(P2_SEED), params=RM_PARAMS)


# ==========================================================================================
# Phase 2 M4 (phase2-rules-m4.md S6): the economy calibration (generator g2 version 8, rules r10).
# ==========================================================================================
# World P4_SEED (a g2 v10 map found for these scenarios with the second model: the traits of n/0/1 and n/0/2
# and the same stories), 10 x 10, lattice 3: s/0 at (8,4), s/1 at (7,1), 4 steps apart, Chebyshev 3:
# with sightRadius 3 an NPC at s/0's centre sees both markets.  Around s/0: mines (8,5), (9,5), fields (7,3),
# (8,3), (9,3), (7,4), (9,4), (7,5); no woodlot.  Around s/1: woodlots (6,0), (7,0), (6,1), (6,2), fields
# (8,0), (8,1), (7,2), (8,2).  From s/0's centre the woodlot (6,2) is 4 steps away (by (7,4), (6,4), (6,3)).
# No day start (ticksPerDay 50) unless a scenario says so; the persons named in principals are external.
P4_SEED = "7e417"


def p4(npcs, ticks_per_day, start, principals, laws=None, market=None, keep=None, tax=("0", "0")):
    return g2("10", "10", "3", "2", "1", "3", npcs=npcs, calendar=(ticks_per_day, "4", "1"), start=start,
              principals=principals, laws=dict({"sightRadius": "3", "restTicks": "3", "fieldCap": "0"}, **(laws or {})),
              market=market, keep=keep, tax=tax)


# ---- g2-craftsell (P4 S3, S4) -------------------------------------------------------------------------
# Market: tools stock 6 of target 4 (room 2 at both markets), coin 200, the Parameters' prices (bids:
# tools 27, wood 3, ore 5).  keep.coin 100 = start.coin: spendable 0 (no buymat, no trade).  Internal:
# n/0/1 (P: c 6, d 2, t 2, lazy) and n/0/2 (Q: c 0, d 7, t 8); the others are external.
# T=1: n/0/0 sells its tool to s/0 (room 2 -> 1); n/1/0 gives P its tool (P holds 2, keep.tools 1).
#   P sees both markets: the same best bid 27, mt = s/0 (byte order) with bidDepth 1: 2 - 1 = 1 is not
#   < 1: K is closed (s/1, bidDepth 2, would have opened it): no S, P rests.  Q (1 tool: 0 < 1): K open,
#   M = 27 - 2 x 3 - 5 = 16, S = 320: chop and mine get + 320.
# t=1: n/0/0 buys its tool back (s/0 room 2).  T=4: P's mt s/0 has bidDepth 2: 1 < 2 opens K: P chops.
# Q mines (8,5) and chops (6,2) with the boost and crafts to sell (craftsell) at s/1's centre, the nearer one.
CS_PARAMS = p4("3", "50", ("8", "100", "1"), {"pA": [A0], "pC": [C0, D0, "n/1/2"]},
               market={"stock": {"tools": "6"}}, keep={"coin": "100"})
scenario("g2-craftsell", [
    acc("pA", one("a1", A0, SELL("tools", "1"))),                                  # o/1 T=1
    acc("pC", one("c1", C0, TRR(A1, "1", "tools"))),                               # o/2 T=1: P holds 2
    tick(1),                                                                       # T=1
    acc("pA", one("a2", A0, BUY("tools", "1"))),                                   # o/3 T=2
    tick(11),                                                                      # T=2..12
], seed=seed_of(P4_SEED), params=CS_PARAMS)

# ---- g2-buymat (P4 S4) ---------------------------------------------------------------------------------
# No field, woodlot or mine holds anything (fieldCap, timberCap, oreMin 0, oreSpan 1): materials come from the
# market.  The Parameters' market (stock = target, coin 200; asks wood 4, ore 6, tools 30), keep.coin 20 =
# start.coin.  n/0/1 (B, internal, a tool): K open (1 - 1 = 0 < 4), M 16.  restTicks 2.
# T=1: spendable 0: no buymat (rest).  t=1: n/0/0 gives B 4 coin: T=3: wood q = 4 div 4 = 1 = lack - 1,
# ore q = 0: no buymat (rest).  t=3: 4 more: T=5: wood q = 2 = lack, ore q = 1 = lack: buymat:wood:s/0
# and buymat:ore:s/0 both at 200 + min(600, 20 x 13) = 460 (Ms = 27 - 2 x 4 - 6 = 13); the draw orders
# them.  t=6: 8 more coin: the other material, then craftsell (wood 2, ore 1, M 16) at the centre.
BM_PARAMS = p4("3", "50", ("8", "20", "1"), {"pA": [A0], "pB": [A2], "pC": [C0, D0, "n/1/2"]},
               laws={"timberCap": "0", "oreMin": "0", "oreSpan": "1", "restTicks": "2"}, keep={"coin": "20"})
scenario("g2-buymat", [
    tick(1),                                                                       # T=1
    acc("pA", one("a1", A0, TRR(A1, "4", "coin"))),                                # o/1 T=2
    tick(2),                                                                       # T=2, 3
    acc("pA", one("a2", A0, TRR(A1, "4", "coin"))),                                # o/2 T=4
    tick(3),                                                                       # T=4..6
    acc("pA", one("a3", A0, TRR(A1, "8", "coin"))),                                # o/3 T=7
    tick(8),                                                                       # T=7..14
], seed=seed_of(P4_SEED), params=BM_PARAMS)

# ---- g2-trade-spendable (P4 S4) -------------------------------------------------------------------------
# No work anywhere; tools stock 0 (no buytools); start coin 130, keep.coin 100 (spendable 30); ticksPerDay 2.
# t=0: n/1/0 buys s/1's 10 ore: s/1's ore price rises a step a day (7, 8, ...).  n/0/2 (T: c 0, d 7, t 8)
# thinks every tick (restTicks 1): at T=4 (day 2, s/1 ask 8, bid 7) trade:ore:s/0:s/1 opens (pi = 7 - 6 = 1):
# q = min(10, spendable 30 div 6 = 5, askDepth 10, bidDepth(s/1) 20) = 5 (coin 130 div 6 = 21 would give 10).
# It buys 5 at T=5 (coin 130 - 30 = 100 = keep.coin) and carries them to s/1 (intent), selling at T=10.
TS_PARAMS = p4("3", "2", ("8", "130", "100"), {"pA": [A0], "pB": [A1], "pC": [C0, D0, "n/1/2"]},
               laws={"timberCap": "0", "oreMin": "0", "oreSpan": "1", "restTicks": "1"}, market={"stock": {"tools": "0"}},
               keep={"coin": "100"})
scenario("g2-trade-spendable", [
    acc("pC", one("c1", C0, BUY("ore", "10"))),                                    # o/1 T=1: s/1 ore 0
    tick(11),                                                                      # T=1..11
], seed=seed_of(P4_SEED), params=TS_PARAMS)

# ---- g2-head-tax-zero (P4 S2; M5 S3 with head 0) ------------------------------------------------------
# Every person external; start coin 100; tax head 0, wealthPerMille 20; ticksPerDay 2 (days at T=2, 4).
# T=1: n/0/0 gives n/0/1 51 coin (49 / 151), n/1/0 gives n/1/1 50 (50 / 150).  Day 1: 49 pays 0 (980 div
# 1000), 151 pays 3, 50 pays 1, 150 pays 3.  Day 2: 49 -> 0, 148 -> 2, 49 -> 0, 147 -> 2.
HT_PARAMS = p4("2", "2", ("8", "100", "1"), {"pA": [A0], "pB": [A1], "pC": [C0], "pD": [D0]}, tax=("0", "20"))
scenario("g2-head-tax-zero", [
    acc("pA", one("a1", A0, TRR(A1, "51", "coin"))),                               # o/1 T=1
    acc("pC", one("c1", C0, TRR(D0, "50", "coin"))),                               # o/2 T=1
    tick(4),                                                                       # T=1..4
], seed=seed_of(P4_SEED), params=HT_PARAMS)


# ==========================================================================================
# Phase 3 M1 (phase3-rules-m1.md S9): contracts and delegation (generator g2 version 9, rules r11).
# ==========================================================================================
# The P2_SEED world.  Four persons per settlement, all external: at s/0 (8,5) n/0/0 (A, pA), n/0/1
# (B, pB), n/0/2 (C, pC), n/0/3 (D, pD); the four of s/1 belong to pZ and stay idle.  Grain 5, coin 10,
# a tool each; ticksPerDay 50 (no day start), ticksPerStep 1.  The contract ids are
# "c/" + hex24(H("contract-id", [principal, key])) (C1 S3.1).
QA, QB, QC, QD = "n/0/0", "n/0/1", "n/0/2", "n/0/3"
C1_PRINCIPALS = {"pA": [QA], "pB": [QB], "pC": [QC], "pD": [QD], "pZ": ["n/1/0", "n/1/1", "n/1/2", "n/1/3"]}


def c1p(principals=None, contract=None, npcs="4", limits=None, muse=None, pop_start="0"):
    return g2("10", "10", "3", "2", "1", "3", npcs=npcs, calendar=("50", "4", "1"), start=("5", "10", "1"),
              principals=principals or C1_PRINCIPALS, population=dict(P2_POP, start=pop_start), contract=contract,
              limits=limits, muse=muse)


def cid(principal, key):
    return mwref.World.contract_id(principal, key)


def DEP(party, r, q):
    return {"kind": "deposit", "party": party, "resource": r, "qty": q}


def DLV(party, r, q, within):
    return {"kind": "deliver", "party": party, "resource": r, "qty": q, "within": within}


def PAY(to, r, q, after="0", on=None, breach=None):
    return {"kind": "pay", "to": to, "resource": r, "qty": q, "after": after, "onDelivery": on, "onBreach": breach}


def GRANT(frm, to, ops, after, until):
    return {"kind": "grant", "from": frm, "to": to, "ops": ops, "after": after, "until": until}


def CON(key, actor, parties, accept_by, terms):
    return {"schema": "contract-v1", "key": key, "actor": actor, "parties": parties, "acceptBy": accept_by,
            "terms": terms}


def ACCP(key, actor, contract):
    return {"schema": "accept-v1", "key": key, "actor": actor, "contract": contract}


def FUL(key, actor, contract, term):
    return {"schema": "fulfil-v1", "key": key, "actor": actor, "contract": contract, "term": term}


def REV(key, actor, contract, term):
    return {"schema": "revoke-v1", "key": key, "actor": actor, "contract": contract, "term": term}


def WDR(key, actor, contract):
    return {"schema": "withdraw-v1", "key": key, "actor": actor, "contract": contract}


# ---- g2-contract-exchange (C1 S4.2, S4.3, S5.3 a, d, g; S7) -----------------------------------------
# A gives 3 grain for B's 5 coin.  t=0: the offer (B is told: offered) and B's acceptance (both told:
# accepted).  T=1: activation (deposits in term order: lots [A grain 3, B coin 5]), the two after-0 pays
# swap them (FIFO), every term is done or paid: completed; the escrow k/... is closed holding nothing.
scenario("g2-contract-exchange", [
    acc("pA", CON("x1", QA, [QA, QB], "6", [DEP(QA, "grain", "3"), DEP(QB, "coin", "5"),
                                            PAY(QB, "grain", "3"), PAY(QA, "coin", "5")])),
    acc("pB", ACCP("y1", QB, cid("pA", "x1"))),
    tick(2),
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-unfunded (C1 S5.3 a) -------------------------------------------------------------------
# u1 (A, B): B cannot deposit 50 coin (holds 10): failed / INSUFFICIENT at T=1, nothing moves, no escrow.
# u2 (C, D), acceptBy 2: D's acceptance at t=2 (E 3 > 2) is NOT_AVAILABLE; T=3 > 2: expired.
# u3 (A, C): C withdraws the offer at t=0: withdrawn at T=1.
scenario("g2-contract-unfunded", [
    acc("pA", CON("u1", QA, [QA, QB], "9", [DEP(QA, "grain", "3"), DEP(QB, "coin", "50"),
                                            PAY(QB, "grain", "3"), PAY(QA, "coin", "50")])),
    acc("pB", ACCP("v1", QB, cid("pA", "u1"))),
    acc("pC", CON("u2", QC, [QC, QD], "2", [DEP(QC, "grain", "1"), PAY(QD, "grain", "1")])),
    acc("pA", CON("u3", QA, [QA, QC], "9", [DEP(QA, "coin", "1"), PAY(QC, "coin", "1")])),
    acc("pC", WDR("w3", QC, cid("pA", "u3"))),
    tick(2),                                                                       # T=1, 2
    acc("pD", ACCP("v2", QD, cid("pC", "u2"))),                                    # E 3 > acceptBy 2
    tick(1),                                                                       # T=3: expired
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-delivery (C1 S5.3 c, d, e, g) --------------------------------------------------------
# l1: A lends B 8 coin (deposit, pay after 0); B repays 10 (deliver within 4, pay onDelivery): B fulfils
#   at t=2, delivered at T=3 and A is paid 10: completed.
# l2: C lends D 6 of a deposit of 8; D owes 20 (within 3) but holds 16: its fulfil at t=1 fails
#   (fulfilFailed at T=2); T=4: breached, the pay onDelivery void, the 2 coin left refunded to C:
#   completed / BREACHED.
# C1 S12: nobody can TRANSFER into an escrow: A's TRANSFER of 1 coin (of its 2) to l2's active escrow (o/6, T=2)
# and B's to l1's escrow, closed at T=3 (o/8, T=4), both fail NOT_AVAILABLE.
scenario("g2-contract-delivery", [
    acc("pA", CON("l1", QA, [QA, QB], "9", [DEP(QA, "coin", "8"), PAY(QB, "coin", "8"),
                                            DLV(QB, "coin", "10", "4"), PAY(QA, "coin", "10", on="2")])),
    acc("pB", ACCP("m1", QB, cid("pA", "l1"))),
    acc("pC", CON("l2", QC, [QC, QD], "9", [DEP(QC, "coin", "8"), PAY(QD, "coin", "6"),
                                            DLV(QD, "coin", "20", "3"), PAY(QC, "coin", "20", on="2")])),
    acc("pD", ACCP("m2", QD, cid("pC", "l2"))),
    tick(1),                                                                       # T=1
    acc("pD", FUL("f2", QD, cid("pC", "l2"), "2")),                                # 16 < 20
    acc("pA", one("t1", QA, TRR("k/" + cid("pC", "l2")[2:], "1", "coin"))),        # o/6: an active escrow
    tick(1),                                                                       # T=2
    acc("pB", FUL("f1", QB, cid("pA", "l1"), "2")),                                # 18 >= 10
    tick(1),                                                                       # T=3
    acc("pB", one("t2", QB, TRR("k/" + cid("pA", "l1")[2:], "1", "coin"))),        # o/8: a closed escrow
    tick(2),                                                                       # T=4, 5
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-grant (C1 S5.3 a.2.2, f; S6; C1b S2, S4, S5) --------------------------------------------
# g1 (A, B): A lets pB "work" A (and cancel), from activeTick + 1 to activeTick + 10.  g2 (C, D): C lets pD
# command and cancel C from activation (after 0) to activeTick + 3.  Accept seqs: t=0 the offers and
# acceptances 1 .. 4.  T=1: both activate; g2's grant authority[pD, C] {fromTick 2, untilTick 4}.  t=1: pB's
# command for A is NOT_AVAILABLE (no grant yet); pD walks C (d1 = o/5: stage 0 at T=2, stage 1 due T=4 =
# untilTick: NOT_AVAILABLE) and cancels its own second order (d2 = o/6, cancel c/7: ops has cancel).
# T=2: g1's grant authority[pB, A] {ops [cancel, work], fromTick 3, untilTick 11}.  t=2: pB cannot configure A
# (not the owner); a labour plan for A is accepted (b1 = o/8: MOVE (8,4) at T=3, WORK the field at T=4, MOVE
# (7,4) at T=5); plans with a TRANSFER, a SELL or a BUY are NOT_AVAILABLE ("work" only, C1b S2); g3 (B
# proposes A -> B again, A accepts) fails NOT_AVAILABLE at T=3 (the authority row exists).  t=4: A revokes g1:
# the row goes in the acceptance commit (C1b S4), so b1's stage at T=5 is NOT_AVAILABLE; g1 completes at T=5.
# T=4: g2 ends at until (C's d1 stage at T=4 failed before it).  pB's body B and pD's body D get the order
# items of their principals' orders on A and C, with actor (C1b S5).
scenario("g2-contract-grant", [
    acc("pA", CON("g1", QA, [QA, QB], "9", [GRANT(QA, QB, ["cancel", "work"], "1", "10")])),
    acc("pB", ACCP("h1", QB, cid("pA", "g1"))),
    acc("pC", CON("g2", QC, [QC, QD], "9", [GRANT(QC, QD, ["cancel", "command"], "0", "3")])),
    acc("pD", ACCP("h2", QD, cid("pC", "g2"))),
    tick(1),                                                                       # T=1
    acc("pB", one("b0", QA, MV("8", "4"))),                                        # no grant yet: NA
    acc("pD", cmd("d1", QC, "60", ("0", [MV("8", "6")]), ("2", [MV("8", "7")]))),  # o/5
    acc("pD", cmd("d2", QC, "60", ("0", [SAY(HI)]), ("3", [SAY(YO)]))),            # o/6
    acc("pD", cancel("x2", "d2")),                                                 # c/7 (ops cancel)
    tick(1),                                                                       # T=2: g1's grant
    acc("pB", config("cb", QA, attention=dict(mwref.DEFAULT_ATTENTION))),          # not the owner: NA
    acc("pB", cmd("b1", QA, "60", ("0", [MV("8", "4")]), ("1", [WK("8,4")]), ("1", [MV("7", "4")]))),  # o/8
    acc("pB", cmd("b2", QA, "60", ("0", [MV("8", "4")]), ("1", [TR(QB, "1")]))),   # TRANSFER: NA
    acc("pB", one("b3", QA, SELL("grain", "1"))),                                  # SELL: NA
    acc("pB", one("b4", QA, BUY("grain", "1"))),                                   # BUY: NA
    acc("pB", CON("g3", QB, [QA, QB], "9", [GRANT(QA, QB, ["work"], "0", "5")])),
    acc("pA", ACCP("h3", QA, cid("pB", "g3"))),
    tick(2),                                                                       # T=3, 4
    acc("pA", REV("r1", QA, cid("pA", "g1"), "0")),                                # takes effect now
    tick(2),                                                                       # T=5, 6
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-collateral (C1b S3) ---------------------------------------------------------------------
# The C1b S3 example, scaled to the holdings (coin 10, grain 5).  l1: A lends B 6 coin (deposit, pay after 0);
# B pledges 3 grain (deposit); B owes 7 coin within 4 (paid to A on delivery); the 3 grain go to A on a
# breach.  l2: the same between C and D.  T=1: both activate (B and D 16 coin, 2 grain).  t=1: B fulfils:
# T=2 delivered, A paid 7, the pay on breach void, B's 3 grain refunded: completed.  D never delivers: T=5
# (activeTick 1 + within 4) breached, the pay on delivery void, the pay on breach gives D's 3 grain to C:
# completed / BREACHED.
def COLL(key, lender, borrower):
    return CON(key, lender, [lender, borrower], "9", [
        DEP(lender, "coin", "6"), PAY(borrower, "coin", "6"), DEP(borrower, "grain", "3"),
        DLV(borrower, "coin", "7", "4"), PAY(lender, "coin", "7", on="3"), PAY(lender, "grain", "3", breach="3")])


scenario("g2-contract-collateral", [
    acc("pA", COLL("l1", QA, QB)),
    acc("pB", ACCP("m1", QB, cid("pA", "l1"))),
    acc("pC", COLL("l2", QC, QD)),
    acc("pD", ACCP("m2", QD, cid("pC", "l2"))),
    tick(1),                                                                       # T=1
    acc("pB", FUL("f1", QB, cid("pA", "l1"), "3")),
    tick(5),                                                                       # T=2..6
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-offer-attention (C1b S6) ----------------------------------------------------------------
# B sets attention.contract low, C wake; A and D keep notify.  A offers o1 to all four (acceptBy 1); B accepts.
# offered: B notify (low + 1), C wake (wake stays), D wake (notify + 1); every other item (accepted, then
# expired at T=2 > acceptBy) at attention.contract itself.
scenario("g2-contract-offer-attention", [
    acc("pB", config("cb", QB, attention=dict(mwref.DEFAULT_ATTENTION, contract="low"))),
    acc("pC", config("cc", QC, attention=dict(mwref.DEFAULT_ATTENTION, contract="wake"))),
    acc("pA", CON("o1", QA, [QA, QB, QC, QD], "1", [DEP(QA, "grain", "1")])),
    acc("pB", ACCP("a1", QB, cid("pA", "o1"))),
    tick(2),                                                                       # T=2: expired
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-cancel (C1 S5.2, S5.3 b, c, g) ---------------------------------------------------------
# k1 (A, B): lots at T=1 [A grain 4, A coin 2, B coin 3]; the after-0 pays take grain 3 (FIFO: 4 -> 1) to B
# and coin 4 (A's 2, then 2 of B's 3) to A.  B delivers 1 grain at T=2 (lot B grain 1); the pay of 4 grain
# on that delivery finds 1 + 1 and is void.  A withdraws at t=1 (alone: nothing), B at t=2 together with a
# fulfil of the delivery of 2: T=3, the mutual cancel voids that open delivery (nothing is delivered), clears
# the pending fulfil (C1 S12) and refunds the lots: A grain 1, B coin 1, B grain 1.
scenario("g2-contract-cancel", [
    acc("pA", CON("k1", QA, [QA, QB], "9", [
        DEP(QA, "grain", "4"), DLV(QB, "grain", "1", "9"), DLV(QB, "grain", "2", "9"), PAY(QB, "grain", "3"),
        PAY(QA, "grain", "4", on="1"), DEP(QA, "coin", "2"), DEP(QB, "coin", "3"), PAY(QA, "coin", "4")])),
    acc("pB", ACCP("l1", QB, cid("pA", "k1"))),
    tick(1),                                                                       # T=1
    acc("pB", FUL("f1", QB, cid("pA", "k1"), "1")),
    acc("pA", WDR("w1", QA, cid("pA", "k1"))),
    tick(1),                                                                       # T=2
    acc("pB", WDR("w2", QB, cid("pA", "k1"))),
    acc("pB", FUL("f2", QB, cid("pA", "k1"), "2")),                                # pending at the cancel
    tick(2),                                                                       # T=3: cancelled; T=4
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-contract-limits (C1 S4) -------------------------------------------------------------------------
# maxParties 3, maxTerms 4, maxTicks 20, maxLivePerPrincipal 2.  n/0/3 is an internal NPC (no muse row).
# Live contracts (C1 S12): offered with one of p's bodies in accepted, or active with one of p's bodies a party.
# t=0: pA offers k1 and k2 (live 2): k3 is BUSY; B's acceptance of k1 counts nothing for pB (k1 completes at
# T=1).  t=1: pA offers k3 (k2, k3); pB offers kb1 and kb2 (live 2): its acceptance of k3 is BUSY; pC, named in
# k2 and kb1 but party to nothing it accepted, offers k4; pA, at 2 (named in kb2, which does not count), cannot
# accept kb2: BUSY.
LIM_PRINCIPALS = {"pA": [QA], "pB": [QB], "pC": [QC], "pZ": ["n/1/0", "n/1/1", "n/1/2", "n/1/3"]}
LIM_OK1 = CON("k1", QA, [QA, QB], "9", [DEP(QA, "grain", "1"), PAY(QB, "grain", "1")])
LIM_OK2 = CON("k2", QA, [QA, QC], "2", [DEP(QA, "coin", "1"), PAY(QC, "coin", "1")])
LIM_BAD = [
    CON("e1", QA, [QA, QB], "9", [DEP(QA, "coin", "1"), PAY(QB, "coin", "2")]),          # conservation
    CON("e2", QA, [QA, QB], "9", [DLV(QB, "coin", "5", "3"), PAY(QA, "coin", "5")]),     # undeposited pay
    CON("e3", QA, [QA, QB], "9", [DLV(QB, "grain", "1", "3"), PAY(QA, "grain", "1", after="1", on="0")]),
    CON("e4", QA, [QA, QB], "9", [DEP(QA, "grain", "1"), PAY(QB, "grain", "1", on="0")]),  # not a deliver
    CON("e5", QA, [QA, QB], "9", [GRANT(QA, QB, ["command", "cancel"], "0", "3")]),      # ops order
    CON("e6", QA, [QA, QB], "9", [GRANT(QA, QB, ["move"], "0", "3")]),                    # unknown op
    CON("e7", QA, [QA, QB], "9", [GRANT(QA, QB, [], "0", "3")]),                          # no op
    CON("e8", QA, [QA, QB], "9", [GRANT(QA, QA, ["command"], "0", "3")]),                 # from == to
    CON("e9", QA, [QA, QB], "9", [GRANT(QA, QB, ["command"], "3", "3")]),                 # after == until
    CON("e10", QA, [QA], "9", [DEP(QA, "grain", "1")]),                                   # one party
    CON("e11", QA, [QA, QB, QB], "9", [DEP(QA, "grain", "1")]),                           # duplicate party
    CON("e12", QA, [QB, QC], "9", [DEP(QB, "grain", "1")]),                               # actor not a party
    CON("e13", QA, [QA, QB, QC, "n/1/0"], "9", [DEP(QA, "grain", "1")]),                  # 4 > maxParties 3
    CON("e14", QA, [QA, QB], "0", [DEP(QA, "grain", "1")]),                               # acceptBy < E
    CON("e15", QA, [QA, QB], "22", [DEP(QA, "grain", "1")]),                              # > E + maxTicks
    CON("e16", QA, [QA, QB], "9", [DEP(QA, "grain", "1")] * 5),                           # 5 > maxTerms 4
    CON("e17", QA, [QA, QB], "9", [DEP(QA, "grain", "0")]),                               # qty 0
    CON("e18", QA, [QA, QB], "9", [DEP(QA, "gold", "1")]),                                # no such resource
    CON("e19", QA, [QA, QB], "9", [DLV(QB, "grain", "1", "0")]),                          # within 0
    CON("e20", QA, [QA, QB], "9", [DLV(QB, "grain", "1", "21")]),                         # within > maxTicks
    CON("e21", QA, [QA, QB], "9", [DLV(QB, "grain", "1", "3"), PAY(QA, "grain", "1", on="0", breach="0")]),
    CON("e22", QA, [QA, QB], "9", [DLV(QB, "grain", "1", "3"), PAY(QA, "grain", "1", after="1", breach="0")]),
    CON("e23", QA, [QA, QB], "9", [DEP(QB, "grain", "1"), PAY(QA, "grain", "1", breach="0")]),   # not a deliver
    CON("e24", QA, [QA, QB], "9", [GRANT(QA, QB, ["work", "command"], "0", "3")]),          # ops order
    CON("e25", QA, [QA, QB], "9", [DEP(QA, "grain", "1"), {k: v for k, v in PAY(QB, "grain", "1").items()
                                                           if k != "onBreach"}]),         # onBreach missing
]
scenario("g2-contract-limits", [acc("pA", b) for b in LIM_BAD] + [
    acc("pA", CON("n1", QA, [QA, QD], "9", [DEP(QA, "grain", "1")])),             # NPC party: NA
    acc("pA", CON("n2", QB, [QA, QB], "9", [DEP(QA, "grain", "1")])),             # B is pB's body: NA
    acc("pA", LIM_OK1),                                                            # k1 offered
    acc("pA", LIM_OK2),                                                            # k2 offered
    acc("pA", CON("k3", QA, [QA, QB], "9", [DEP(QA, "coin", "1"), PAY(QB, "coin", "1")])),   # BUSY: 2 live
    acc("pC", ACCP("a1", QC, cid("pA", "k1"))),                                    # not a party: NA
    acc("pB", ACCP("a2", QB, cid("pA", "k2"))),                                    # not a party: NA
    acc("pB", ACCP("a3", QB, cid("pA", "k1"))),                                    # accepted
    acc("pB", ACCP("a3", QB, cid("pA", "k1"))),                                    # DUPLICATE
    acc("pB", ACCP("a3", QB, cid("pA", "k2"))),                                    # KEY_REUSED
    acc("pB", FUL("f1", QB, cid("pA", "k1"), "1")),                                # offered, not active: NA
    acc("pC", WDR("w1", QC, cid("pA", "k1"))),                                     # not a party: NA
    tick(1),                                                                       # T=1: k1 completes
    acc("pA", CON("k3", QA, [QA, QB], "9", [DEP(QA, "coin", "1"), PAY(QB, "coin", "1")])),   # pA: k2, k3
    acc("pA", REV("r1", QA, cid("pA", "k1"), "0")),                                # completed: NA
    acc("pB", CON("kb1", QB, [QB, QC], "9", [DEP(QB, "coin", "1"), PAY(QC, "coin", "1")])),  # pB: kb1
    acc("pB", CON("kb2", QB, [QA, QB], "9", [DEP(QB, "coin", "1"), PAY(QA, "coin", "1")])),  # pB: kb1, kb2
    acc("pB", ACCP("a4", QB, cid("pA", "k3"))),                                    # pB at 2: BUSY
    acc("pC", CON("k4", QC, [QB, QC], "9", [DEP(QC, "coin", "1"), PAY(QB, "coin", "1")])),   # named only: ok
    acc("pA", ACCP("a5", QA, cid("pB", "kb2"))),                                   # pA at 2: BUSY
    tick(3),                                                                       # T=2..4: k2 expires at 3
], seed=seed_of(P2_SEED), params=c1p(LIM_PRINCIPALS, {"maxParties": "3", "maxTerms": "4", "maxTicks": "20",
                                                     "maxLivePerPrincipal": "2"}))


# ==========================================================================================
# Phase 3 M2 (phase3-rules-m2.md S10): organisations (rules r13, generator g2 version 9)
# ==========================================================================================
# The P2_SEED world of the contract scenarios: A, B, C, D (n/0/0 .. n/0/3) at s/0, owned by pA .. pD; coin 10,
# grain 5, a tool each; no day start.  Organisation and proposal ids are "g/" / "q/" + hex24(H("org-id" /
# "proposal-id", [p, key])) (C2 S4.1).
def oid(p, key):
    return mwref.World.org_id(p, key)


def qid(p, key):
    return mwref.World.proposal_id(p, key)


def b64(text):
    import base64
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def FOUND(key, actor, name, decision="head", voting="5", name_b64=None):
    return {"schema": "org-found-v1", "key": key, "actor": actor, "nameB64": b64(name) if name_b64 is None else name_b64,
            "charter": {"decision": decision, "votingTicks": voting}}


def PROP(key, actor, org, action):
    return {"schema": "org-propose-v1", "key": key, "actor": actor, "org": org, "action": action}


def VOTE(key, actor, proposal, vote):
    return {"schema": "org-vote-v1", "key": key, "actor": actor, "proposal": proposal, "vote": vote}


def ORGX(schema, key, actor, org):
    return {"schema": schema, "key": key, "actor": actor, "org": org}


def A_PAY(to, r, q):
    return {"kind": "pay", "to": to, "resource": r, "qty": q}


def A_ADMIT(a):
    return {"kind": "admit", "actor": a}


def A_WAGE(to, r, q, every, until):
    return {"kind": "wage", "to": to, "resource": r, "qty": q, "everyTicks": every, "untilTick": until}


def A_CHARTER(decision, voting):
    return {"kind": "charter", "decision": decision, "votingTicks": voting}


def A_HEAD(a):
    return {"kind": "head", "actor": a}


def A_OFFER(parties, accept_by, terms):
    return {"kind": "offer", "contract": {"parties": parties, "acceptBy": accept_by, "terms": terms}}


# ---- g2-org-found (C2 S5.2, S5.5 - S5.7, S6.1, S6.2) ----------------------------------------------------------
# A founds "Guild" (head charter): founding at t=0, active at T=1 (the org actor and its five balance rows).  pE
# incarnates m/1 (lifespanTicks 6: its body ends at 6).  t=1: A proposes to admit B, m/1 and C (A is the head:
# passed at once); T=2 the invitations.  t=2: B and m/1 join, C declines.  t=3: A leaves: the head passes to B.
# T=6: m/1's body has ended: it leaves (NO_BODY).  C founds "Gone" and leaves it at once: at T=1 its founder is
# no longer a member, so it is dissolved and gets no actor (C2 S12).
G_F = oid("pA", "f1")
scenario("g2-org-found", [
    acc("pA", FOUND("f1", QA, "Guild")),
    acc("pC", FOUND("f2", QC, "Gone")),
    acc("pC", ORGX("org-leave-v1", "lf", QC, oid("pC", "f2"))),
    inc("pE", "s/0"),                                                              # m/1, end 6
    tick(1),                                                                       # T=1: active
    acc("pA", PROP("p1", QA, G_F, A_ADMIT(QB))),
    acc("pA", PROP("p2", QA, G_F, A_ADMIT("m/1"))),
    acc("pA", PROP("p3", QA, G_F, A_ADMIT(QC))),
    tick(1),                                                                       # T=2: invited
    acc("pB", ORGX("org-join-v1", "j1", QB, G_F)),
    acc("pE", ORGX("org-join-v1", "j2", "m/1", G_F)),
    acc("pC", ORGX("org-decline-v1", "d1", QC, G_F)),
    tick(1),                                                                       # T=3
    acc("pA", ORGX("org-leave-v1", "l1", QA, G_F)),                                # head -> B
    tick(4),                                                                       # T=4..7; T=6 NO_BODY
], seed=seed_of(P2_SEED), params=c1p(muse={"lifespanTicks": "6"}, pop_start="5"))

# ---- g2-org-vote (C2 S5.3, S5.4, S6.3) ---------------------------------------------------------------------------
# "Council" (head, votingTicks 4) of A; B, C, D join (t=2).  t=3, head charter: B's b1 waits for the head's yes
# (A votes yes: passed); C's c1 (to majority) is rejected by the head's no (VOTED_DOWN); C's c2 (majority,
# votingTicks 3) passes by A's yes; B's b2 (head := B) stays open: A does not vote.  T=4: b1 and c2 executed:
# the charter is majority from now on; b2, already open, is judged by it: t=4 C's and D's yes make 3 of 4
# (passed; under head they would not count).  A's a1 meets B's and C's no: 2 x 2 >= 4: rejected at once
# (VOTED_DOWN).  D's d1 gets no other vote; at t=6 every member leaves: with n = 0 nothing is rejected by votes
# (C2 S12) and d1 is rejected at closeTick 5 + 3 = 8 (EXPIRED).
G_V = oid("pA", "v")
scenario("g2-org-vote", [
    acc("pA", FOUND("v", QA, "Council", "head", "4")),
    tick(1),                                                                       # T=1
    acc("pA", PROP("i1", QA, G_V, A_ADMIT(QB))),
    acc("pA", PROP("i2", QA, G_V, A_ADMIT(QC))),
    acc("pA", PROP("i3", QA, G_V, A_ADMIT(QD))),
    tick(1),                                                                       # T=2
    acc("pB", ORGX("org-join-v1", "jb", QB, G_V)),
    acc("pC", ORGX("org-join-v1", "jc", QC, G_V)),
    acc("pD", ORGX("org-join-v1", "jd", QD, G_V)),
    tick(1),                                                                       # T=3
    acc("pB", PROP("b1", QB, G_V, A_ADMIT("n/1/0"))),
    acc("pA", VOTE("v1", QA, qid("pB", "b1"), "yes")),
    acc("pC", PROP("c1", QC, G_V, A_CHARTER("majority", "3"))),
    acc("pA", VOTE("v2", QA, qid("pC", "c1"), "no")),
    acc("pC", PROP("c2", QC, G_V, A_CHARTER("majority", "3"))),
    acc("pA", VOTE("v3", QA, qid("pC", "c2"), "yes")),
    acc("pB", PROP("b2", QB, G_V, A_HEAD(QB))),
    tick(1),                                                                       # T=4: majority
    acc("pC", VOTE("v4", QC, qid("pB", "b2"), "yes")),
    acc("pD", VOTE("v5", QD, qid("pB", "b2"), "yes")),
    acc("pA", PROP("a1", QA, G_V, A_CHARTER("head", "4"))),
    acc("pB", VOTE("v6", QB, qid("pA", "a1"), "no")),
    acc("pC", VOTE("v7", QC, qid("pA", "a1"), "no")),
    acc("pD", PROP("d1", QD, G_V, A_ADMIT("n/1/1"))),
    tick(2),                                                                       # T=5, 6
    acc("pA", ORGX("org-leave-v1", "la", QA, G_V)),
    acc("pB", ORGX("org-leave-v1", "lb", QB, G_V)),
    acc("pC", ORGX("org-leave-v1", "lc", QC, G_V)),
    acc("pD", ORGX("org-leave-v1", "ld", QD, G_V)),                                # 0 members
    tick(2),                                                                       # T=7: n = 0, d1 open; T=8
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-org-treasury (C2 S4.2, S6.4, S6.5, S6.6) ----------------------------------------------------------------
# "Purse" (head A); B and C join.  t=2: A and B TRANSFER 7 and 6 coin into the treasury, the non-member D 2
# grain.  t=3: pay C 4 (executed), pay D 20 (INSUFFICIENT: 9 left), a wage to D of 5 coin every 2 ticks until 9
# (wageId 0, first due T=6).  T=6 paid (9 -> 4); T=8 unpaid (4 < 5); T=10 ended (10 > 9).  t=10: B's pay
# proposal waits for the head; A's dissolution passes: T=11 coin 4 = 1 each + 1 to A, grain 2 = 0 each + 1 to A
# and 1 to B; B's proposal is rejected (DISSOLVED).  Wage 1 (to D, T=7) is stopped (T=8); the next wage gets
# wageId 2 (wageSeq, C2 S12), not 1; neither falls due before the dissolution.
G_T = oid("pA", "t")
scenario("g2-org-treasury", [
    acc("pA", FOUND("t", QA, "Purse")),
    tick(1),                                                                       # T=1
    acc("pA", PROP("i1", QA, G_T, A_ADMIT(QB))),
    acc("pA", PROP("i2", QA, G_T, A_ADMIT(QC))),
    tick(1),                                                                       # T=2
    acc("pB", ORGX("org-join-v1", "jb", QB, G_T)),
    acc("pC", ORGX("org-join-v1", "jc", QC, G_T)),
    acc("pA", one("ta", QA, TRR(G_T, "7", "coin"))),
    acc("pB", one("tb", QB, TRR(G_T, "6", "coin"))),
    acc("pD", one("td", QD, TRR(G_T, "2", "grain"))),
    tick(1),                                                                       # T=3: the treasury
    acc("pA", PROP("y1", QA, G_T, A_PAY(QC, "coin", "4"))),
    acc("pA", PROP("y2", QA, G_T, A_PAY(QD, "coin", "20"))),
    acc("pA", PROP("y3", QA, G_T, A_WAGE(QD, "coin", "5", "2", "9"))),
    tick(3),                                                                       # T=4..6
    acc("pA", PROP("y4", QA, G_T, A_WAGE(QD, "coin", "1", "10", "20"))),           # wageId 1 at T=7
    tick(1),                                                                       # T=7
    acc("pA", PROP("y5", QA, G_T, {"kind": "stopWage", "wageId": "1"})),           # T=8
    tick(1),                                                                       # T=8
    acc("pA", PROP("y6", QA, G_T, A_WAGE(QB, "coin", "1", "10", "30"))),           # wageId 2, not 1, at T=9
    tick(2),                                                                       # T=9, 10
    acc("pB", PROP("w1", QB, G_T, A_PAY(QB, "coin", "1"))),
    acc("pA", PROP("z1", QA, G_T, {"kind": "dissolve"})),
    tick(2),                                                                       # T=11, 12
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-org-contract (C2 S8) ------------------------------------------------------------------------------------
# "Traders" (head A, member B), treasury coin 6 (A's TRANSFER).  t=2 the org offers C a swap (o1: the treasury
# deposits coin 4, C grain 3; pays of 4 coin to C and 3 grain to the org; the org owes 2 coin within 6, paid to C
# on delivery); T=3 executed (offered to C); C accepts; T=4 active: coin 4 leaves the treasury, the 3 grain come
# in.  t=4 the org fulfils (from the treasury: T=6 delivered, C paid, completed) and offers D a second contract
# (o2); t=5 D offers the org kd, the org withdraws o2 and accepts kd: T=7 o2 withdrawn, kd activated, its coin
# paid into the treasury.  Every contract item of the org goes to A and B.  B's o3 (acceptBy 3) waits for the
# head; passed at t=3, it executes at T=4 > acceptBy: failed (C2 S12).  A pay to an escrow or a settlement is
# refused at proposal (C2 S12).
G_K = oid("pA", "k")
C_O1 = "c/" + mwref.H("contract-id", [G_K, qid("pA", "o1")])[:24]
C_O2 = "c/" + mwref.H("contract-id", [G_K, qid("pA", "o2")])[:24]
scenario("g2-org-contract", [
    acc("pA", FOUND("k", QA, "Traders")),
    tick(1),                                                                       # T=1
    acc("pA", PROP("i1", QA, G_K, A_ADMIT(QB))),
    acc("pA", one("ta", QA, TRR(G_K, "6", "coin"))),
    tick(1),                                                                       # T=2
    acc("pB", ORGX("org-join-v1", "jb", QB, G_K)),
    acc("pB", PROP("o3", QB, G_K, A_OFFER([G_K, QD], "3", [DEP(QD, "grain", "1"), PAY(G_K, "grain", "1")]))),
    acc("pA", PROP("o1", QA, G_K, A_OFFER([G_K, QC], "9", [
        DEP(G_K, "coin", "4"), DEP(QC, "grain", "3"), PAY(QC, "coin", "4"), PAY(G_K, "grain", "3"),
        DLV(G_K, "coin", "2", "6"), PAY(QC, "coin", "2", on="4")]))),
    tick(1),                                                                       # T=3: offered
    acc("pC", ACCP("ac", QC, C_O1)),
    acc("pA", VOTE("v3", QA, qid("pB", "o3"), "yes")),                             # passed: executed T=4 > 3
    tick(1),                                                                       # T=4: active
    acc("pA", PROP("f1", QA, G_K, {"kind": "fulfil", "contract": C_O1, "term": "4"})),
    acc("pA", PROP("o2", QA, G_K, A_OFFER([G_K, QD], "9", [DEP(QD, "grain", "1"), PAY(G_K, "grain", "1")]))),
    acc("pA", PROP("pe", QA, G_K, A_PAY("k/" + C_O1[2:], "coin", "1"))),           # an escrow: NA
    acc("pA", PROP("ps", QA, G_K, A_PAY("s/0", "coin", "1"))),                     # a settlement: NA
    tick(1),                                                                       # T=5
    acc("pD", CON("kd", QD, [QD, G_K], "12", [DEP(QD, "coin", "1"), PAY(G_K, "coin", "1")])),
    acc("pA", PROP("w2", QA, G_K, {"kind": "withdraw", "contract": C_O2})),
    acc("pA", PROP("a3", QA, G_K, {"kind": "accept", "contract": cid("pD", "kd")})),
    tick(3),                                                                       # T=6..8
], seed=seed_of(P2_SEED), params=c1p())

# ---- g2-org-limits (C2 S5) ------------------------------------------------------------------------------------
# maxAdmissionsPerPrincipalPerTick 20 (the org limits bind first).  t=0: thirteen structural refusals; A founds
# four organisations (pA's live memberships 4): the fifth is BUSY; B founds gB (majority, votingTicks 20).  t=1:
# B admits A, C, D (n = 1: passed at once); pA cannot propose in gB.  t=2: C and D join; A's join is BUSY (4);
# C cannot decline what it was not invited to; C's contract with a grant to gB is NOT_AVAILABLE (grants name
# bodies).  t=3: sixteen open proposals in gB (B 6, C 5, D 5); B's seventeenth is BUSY; pA cannot vote in gB; A
# dissolves f1.  t=4: B's TRANSFER into the dissolved f1 is NOT_AVAILABLE at T=5; A, now in 3, joins gB.
G_L = [oid("pA", "f%d" % k) for k in range(1, 5)]
G_B = oid("pB", "gB")
OB = [PROP("s8", QA, G_B, {"kind": "bribe"}),
      PROP("s9", QA, G_B, A_PAY(QB, "coin", "0")),
      PROP("s10", QA, G_B, A_WAGE(QB, "coin", "1", "0", "5")),
      PROP("s11", QA, G_B, A_WAGE(QB, "coin", "1", "1", "0")),
      PROP("s12", QA, G_B, A_OFFER([QA, QB], "9", [DEP(QA, "coin", "1")])),
      VOTE("s13", QA, "q/x", "maybe")]
LIM_ORG_BAD = [FOUND("s1", QA, "", name_b64=""), FOUND("s2", QA, "", name_b64="R3VpbGQ"),
               FOUND("s3", QA, "x" * 65), FOUND("s4", QA, "", name_b64="/w=="),
               FOUND("s5", QA, "Guild", "vote"), FOUND("s6", QA, "Guild", "head", "0"),
               FOUND("s7", QA, "Guild", "head", "51841")] + OB
FLOOD = [("pB", QB)] * 6 + [("pC", QC)] * 5 + [("pD", QD)] * 5
scenario("g2-org-limits", [acc("pA", b) for b in LIM_ORG_BAD] + [
    acc("pA", FOUND("f%d" % k, QA, "Org %d" % k)) for k in range(1, 5)] + [
    acc("pA", FOUND("f5", QA, "Org 5")),                                           # BUSY: 4 memberships
    acc("pB", FOUND("gB", QB, "Bee", "majority", "20")),
    tick(1),                                                                       # T=1
    acc("pB", PROP("ia", QB, G_B, A_ADMIT(QA))),
    acc("pB", PROP("ic", QB, G_B, A_ADMIT(QC))),
    acc("pB", PROP("id", QB, G_B, A_ADMIT(QD))),
    acc("pA", PROP("pa", QA, G_B, A_PAY(QA, "coin", "1"))),                        # not a member: NA
    tick(1),                                                                       # T=2: invited
    acc("pC", ORGX("org-join-v1", "jc", QC, G_B)),
    acc("pD", ORGX("org-join-v1", "jd", QD, G_B)),
    acc("pA", ORGX("org-join-v1", "ja", QA, G_B)),                                 # BUSY
    acc("pC", ORGX("org-decline-v1", "dc", QC, G_L[0])),                           # not invited: NA
    acc("pC", CON("kg", QC, [QC, G_B], "9", [GRANT(QC, G_B, ["work"], "0", "3")])),  # NA
    tick(1),                                                                       # T=3
] + [acc(p, PROP("x%d" % k, a, G_B, A_CHARTER("majority", str(20 + k)))) for k, (p, a) in enumerate(FLOOD)] + [
    acc("pB", PROP("x99", QB, G_B, A_CHARTER("head", "5"))),                        # BUSY: 16 open
    acc("pA", VOTE("va", QA, qid("pB", "x0"), "yes")),                             # not a member: NA
    acc("pA", PROP("z1", QA, G_L[0], {"kind": "dissolve"})),
    tick(1),                                                                       # T=4: f1 dissolved
    acc("pB", one("tx", QB, TRR(G_L[0], "1", "coin"))),                            # fails NA at T=5
    acc("pA", ORGX("org-join-v1", "ja2", QA, G_B)),
    tick(2),                                                                       # T=5, 6
], seed=seed_of(P2_SEED), params=c1p(limits={"maxAdmissionsPerPrincipalPerTick": "20"}))


# ==========================================================================================
# Phase 3 M3 (phase3-rules-m3.md S14): laws and inventions (generator g2 version 10, rules r14)
# ==========================================================================================
# ---- g2-law-genesis (C3 S4) ---------------------------------------------------------------------------------
# The G2 Parameters on seed ..3 (lawPerMille 500: 11 of the 16 method x place pairs react), and three 8 x 8 worlds
# of seed ..1 (lattice 3, one settlement, radius 1) with other research Parameters: -a every pair reacts without
# loss (lawPerMille 1000, lawLossPerMille 0, maxLawQty 16); -b lawPerMille 1000, lawLossPerMille 1000, maxLawQty 3:
# grind,field and soak,centre lower oq from 2 to 1 (S4.2 step 6.4) and grind,centre and press,centre lose their
# reaction (step 7); -c lawPerMille 0: no law at all.  selfcheck.py derives the rows a second time (expect_g2.py) and
# walks the lowered and the lost reactions of -b through S4.2 by hand.
scenario("g2-law-genesis", [], seed=seed_of("3"), params=copy.deepcopy(G2_PARAMS))
LAW_SMALL = g2("8", "8", "3", "1", "1", "3")
scenario("g2-law-genesis-a", [], seed=seed_of("1"), params=dict(copy.deepcopy(LAW_SMALL), research=dict(
    G2_RESEARCH, lawPerMille="1000", lawLossPerMille="0", maxLawQty="16")))
scenario("g2-law-genesis-b", [], seed=seed_of("1"), params=dict(copy.deepcopy(LAW_SMALL), research=dict(
    G2_RESEARCH, lawPerMille="1000", lawLossPerMille="1000", maxLawQty="3")))
scenario("g2-law-genesis-c", [], seed=seed_of("1"), params=dict(copy.deepcopy(LAW_SMALL), research=dict(
    G2_RESEARCH, lawPerMille="0")))

# ---- The research world (C3 S6 - S12) --------------------------------------------------------------------------
# Seed R_SEED, 10 x 10, lattice 3: s/0 at (7,4), s/1 at (1,4) (radius 1).  The four persons of s/0, A, B, C, D (n/0/0
# .. n/0/3), belong to pA .. pD; the four of s/1 to pZ and stay idle.  Grain 60, coin 200, a tool each; the market
# holds the fixture's stock (ore 10, wood 20; asks ore 6, wood 4); no day start (ticksPerDay 50), ticksPerStep 1.
# s/0's ring (C3 S4.1 grades): fields (6,3) g2, (7,3) g6, (6,4) g2, (6,5) g0; mines (8,3) g2, (8,4) g5, (8,5) g3;
# woodlot (7,5) g3.  (7,2) north of (7,3) is plains outside every ring: no place (C3 S5).
# research: lawPerMille 750 (12 laws; grind,woodlot, press,centre, press,field and soak,mine have none),
# lawLossPerMille 500, maxLawQty 12, reviewTicks 2, reviewPerStep 1.  The laws the scenarios use (C3 S4.2):
#   heat,centre    {grain 7} -> {ore 2}                     grind,centre  {grain 1, ore 3} -> {tools 1}
#   soak,centre    {grain 2, wood 1} -> {ore 1}             grind,field   {ore 1} -> {wood 1}, minGrade 3
#   heat,field     {ore 1, wood 1} -> {grain 1}, minGrade 8 soak,field    {grain 3, ore 1} -> {wood 2}, minGrade 7
# Definition ids are "d/" + hex24(H("invention-id", [p, key])), invention ids "i/" + the same (C3 S7.5).
R_SEED = "70"
R_RESEARCH = {"lawPerMille": "750", "lawLossPerMille": "500", "maxLawQty": "12", "reviewTicks": "2",
              "reviewPerStep": "1"}
RA, RB, RC, RD = "n/0/0", "n/0/1", "n/0/2", "n/0/3"


def rp(laws=None, muse=None, pop_start="0", limits=None, principals=None):
    return g2("10", "10", "3", "2", "1", "3", npcs="4", calendar=("50", "4", "1"), start=("60", "200", "1"),
              principals=principals or C1_PRINCIPALS, population=dict(P2_POP, start=pop_start), laws=laws,
              muse=muse, limits=limits, research=dict(R_RESEARCH))


def ASSAY():
    return {"kind": "ASSAY"}


def EXP(method, inputs):
    return {"kind": "EXPERIMENT", "method": method, "inputs": inputs}


def APPLY(def_id):
    return {"kind": "APPLY", "def": def_id}


def did(p, key):
    return "d/" + mwref.World.invention_hex(p, key)


def iid(p, key):
    return "i/" + mwref.World.invention_hex(p, key)


def fid(method, place, inputs, outputs):
    return mwref.World.finding_id(method, place, inputs, outputs)


def MSTEP(method, inputs, outputs):
    return {"kind": "method", "method": method, "inputs": inputs, "outputs": outputs}


def USE(def_id, times):
    return {"kind": "use", "def": def_id, "times": times}


def INVENT(key, actor, name, place, inputs, outputs, steps):
    return {"schema": "invent-v1", "key": key, "actor": actor, "nameB64": b64(name), "place": place, "inputs": inputs,
            "outputs": outputs, "steps": steps}


def FORGET(key, actor, def_id=None, finding=None):
    return {"schema": "forget-v1", "key": key, "actor": actor, "def": def_id, "finding": finding}


def TEACH(frm, to, def_id, after, spec=None):
    return {"kind": "teach", "from": frm, "to": to, "def": def_id, "after": after, "spec": spec}


HEAT7 = MSTEP("heat", {"grain": "7"}, {"ore": "2"})                     # heat,centre: one reaction


def heat_def(key, actor, name="heat7"):
    """The one-step centre definition {grain 7} -> {ore 2} (heat)."""
    return INVENT(key, actor, name, "centre", {"grain": "7"}, {"ore": "2"}, [HEAT7])


def fill_known(principal, actor, base, start_key, count):
    """count further definitions of actor, each a byte-distinct composition of base ({grain 7} -> {ore 2}): [use base
    x t] for t = 1 .. 9, then [use base x a, use base x b] for a, b = 1 .. 9 (inputs and outputs n times base's, n the
    sum of the times); in rounds of four (maxOpenInventions), each round decided reviewTicks (2) after its E."""
    shapes = [[t] for t in range(1, 10)] + [[a_, b_] for a_ in range(1, 10) for b_ in range(1, 10)]
    steps, n = [], 0
    for i, shape in enumerate(shapes[:count]):
        tot = sum(shape)
        steps.append(acc(principal, INVENT("%s%d" % (start_key, i), actor, "u%d" % i, "centre", {"grain": str(7 * tot)},
                                           {"ore": str(2 * tot)}, [USE(base, str(t_)) for t_ in shape])))
        n += 1
        if n % 4 == 0:
            steps.append(tick(3))
    if n % 4:
        steps.append(tick(3))
    return steps


# ---- g2-assay (C3 S5, S6.1, S9) --------------------------------------------------------------------------------
# fatigueMax 3.  t=0: A walks to the field (7,3) and assays it at T=2 (field, grade 6); B the mine (8,4) (grade 5),
# C the woodlot (7,5) (grade 3); D's ASSAY at the centre is NOT_AVAILABLE (a centre is no field, mine or woodlot).
# pB's config raises B's research attention to wake.  Refused: ASSAY with a field, ASSAY beside a MOVE in a stage.
# t=2: D's [MOVE 7,3 / MOVE 7,2 / ASSAY] fails in its dry run: (7,2) has no place; A's a2 assays again at T=3
# (fatigue 2) and a3 in the same tick fails PACE (a2 set readyTick 4).  T=4: a4 (fatigue 3); T=5: a5 EXHAUSTED.
ATT_RW = dict(mwref.DEFAULT_ATTENTION, research="wake")
scenario("g2-assay", [
    acc("pA", steps1("a1", RA, MV("7", "3"), ASSAY())),                       # o/1 T=1, 2: field (7,3) g6
    acc("pB", steps1("b1", RB, MV("8", "4"), ASSAY())),                       # o/2 T=1, 2: mine (8,4) g5
    acc("pC", steps1("c1", RC, MV("7", "5"), ASSAY())),                       # o/3 T=1, 2: woodlot (7,5) g3
    acc("pD", one("d1", RD, ASSAY())),                                         # o/4 T=1: the centre: NA
    acc("pB", config("cb", RB, attention=ATT_RW)),                            # B's research items wake
    acc("pA", one("ax1", RA, {"kind": "ASSAY", "site": "7,3"})),              # unknown field: INVALID
    acc("pA", one("ax2", RA, MV("7", "3"), ASSAY())),                         # two body ops: INVALID
    tick(2),                                                                  # T=1, 2
    acc("pD", steps1("d2", RD, MV("7", "3"), MV("7", "2"), ASSAY())),         # o/5 T=3: dry run NA at (7,2)
    acc("pA", one("a2", RA, ASSAY())),                                         # o/6 T=3: fatigue 2
    acc("pA", one("a3", RA, ASSAY())),                                         # o/7 T=3: PACE
    tick(1),                                                                  # T=3
    acc("pA", one("a4", RA, ASSAY())),                                         # o/8 T=4: fatigue 3
    tick(1),                                                                  # T=4
    acc("pA", one("a5", RA, ASSAY())),                                         # o/9 T=5: EXHAUSTED
    acc("pB", steps1("b2", RB, MV("8", "3"), ASSAY())),                       # o/10 T=5, 6: mine (8,3) g2
    tick(2),                                                                  # T=5, 6
], seed=seed_of(R_SEED), params=rp(laws={"fatigueMax": "3"}))

# ---- g2-experiment (C3 S6.1, S6.2, S7.1, S9) -------------------------------------------------------------------
# A at the centre (7,4) buys ore 10 and wood 10 (o/1), then one experiment a tick:
#   T=1 press {grain 1}: no law press,centre: none.          T=2 heat {ore 1}: heat,centre needs grain only: none.
#   T=3 grind {grain 1, ore 2}: partial, took [grain, ore], short [ore] (3 needed).
#   T=4 grind {ore 3}: partial, took [ore], short [] (grain was not put in).
#   T=5 heat {grain 14}: complete, n 2, ore 4 observed (not given): finding F14 (x 7, y 4, tick 5).
#   T=6 heat {grain 14} again: complete, the same finding F14, not rewritten; B's identical experiment makes B's row.
#   T=7 heat {grain 7, wood 1}: complete, n 1 (wood takes no part): another finding (its X differs).
#   T=7 heat {ore 16} (with 4 ore): INSUFFICIENT in its dry run.
#   T=8 / T=10: x9 [TRANSFER 1 coin] / 2 [heat {grain 7}, TRANSFER 60 coin]: its dry run passes (coin 100), but x10
#     takes 50 coin at T=8; at T=10 the experiment succeeds in the working copy and the TRANSFER fails INSUFFICIENT:
#     the stage fails, no finding and no item, the grain stays.
#   T=11 / 12: to the field (7,3) (grade 6): grind {ore 1}: complete (minGrade 3), a field finding.
#   T=13 press {ore 1} at (7,3): no law press,field: none.
#   T=14 / 15: to (6,3) (grade 2): grind {ore 1}: faint (2 < 3).
scenario("g2-experiment", [
    acc("pA", one("x1", RA, BUY("ore", "10"), BUY("wood", "10"))),            # o/1 T=1
    acc("pA", one("x2", RA, EXP("press", {"grain": "1"}))),                   # o/2 T=1: none (no law)
    tick(1),
    acc("pA", one("x3", RA, EXP("heat", {"ore": "1"}))),                      # o/3 T=2: none (active empty)
    acc("pA", one("xx1", RA, EXP("bake", {"ore": "1"}))),                     # no such method: INVALID
    acc("pA", one("xx2", RA, EXP("heat", {"coin": "1"}))),                    # coin is no material: INVALID
    acc("pA", one("xx3", RA, EXP("heat", {"ore": "17"}))),                    # 17 > maxExperimentQty: INVALID
    tick(1),
    acc("pA", one("x4", RA, EXP("grind", {"grain": "1", "ore": "2"}))),       # o/4 T=3: partial, short [ore]
    acc("pA", one("xx4", RA, EXP("heat", {}))),                               # an empty bag: INVALID
    tick(1),
    acc("pA", one("x5", RA, EXP("grind", {"ore": "3"}))),                     # o/5 T=4: partial, short []
    tick(1),
    acc("pA", one("x6", RA, EXP("heat", {"grain": "14"}))),                   # o/6 T=5: complete n 2
    tick(1),
    acc("pA", one("x7", RA, EXP("heat", {"grain": "14"}))),                   # o/7 T=6: the same finding
    acc("pB", one("y1", RB, EXP("heat", {"grain": "14"}))),                   # o/8 T=6: B's own row
    tick(1),
    acc("pA", one("x8", RA, EXP("heat", {"grain": "7", "wood": "1"}))),       # o/9 T=7: complete n 1
    acc("pA", one("x9", RA, EXP("heat", {"ore": "16"}))),                     # o/10 T=7: INSUFFICIENT
    tick(1),
    acc("pA", cmd("x10", RA, "60", ("0", [TRR(RB, "1", "coin")]),
                  ("2", [EXP("heat", {"grain": "7"}), TRR(RB, "60", "coin")]))),   # o/11 T=8, T=10 fails
    acc("pA", one("x11", RA, TRR(RB, "50", "coin"))),                         # o/12 T=8: coin 99 -> 49
    tick(3),                                                                  # T=8..10
    acc("pA", steps1("x12", RA, MV("7", "3"), EXP("grind", {"ore": "1"}))),   # o/13 T=11, 12: complete
    tick(2),
    acc("pA", one("x13", RA, EXP("press", {"ore": "1"}))),                    # o/14 T=13: none (no law)
    tick(1),
    acc("pA", steps1("x14", RA, MV("6", "3"), EXP("grind", {"ore": "1"}))),   # o/15 T=14, 15: faint
    tick(2),
], seed=seed_of(R_SEED), params=rp())


# ---- g2-invent (C3 S8.1 - S8.3) --------------------------------------------------------------------------------
# A, B and C find heat,centre {grain 7} -> {ore 2} at T=1 (each its own finding).  Population 1 at s/0, lifespanTicks
# 6: pX's m/1 (born at t=0 at the centre, body.end 6) proposes a four-step definition at t=0: decideTick 1 + 2 + 4 = 7
# >= 6: abandoned at T=7, with no item.
# t=1 (E 2): A proposes i1 heat7 (accepted at T=5 = 2 + 2 + 1), i2 a step without evidence ({grain 14} -> {ore 4}:
#   NO_EVIDENCE), i3 inputs {grain 5} (FLOW_SHORT: need 7, have 5), i4 inputs {grain 8} (FLOW_END: left {grain 1,
#   ore 2}); C proposes c1, the same as i1 (accepted: C's own definition).  t=2 (E 3): A's fifth is BUSY (four
#   reviewing).
# t=5 (E 6): A's i6 repeats i1 under another name (DUPLICATE of d(i1)), i7 [use d(i1) x 2] (accepted at T=8: flatSteps
#   2, methods [heat]), i8 soak {grain 2, wood 1} -> {ore 1} without a finding yet (decideTick 9) and i9 [use d(i1) x
#   9] (flatSteps 9).  t=6: A finds that soak reaction at T=7, before i8's review: accepted at T=9.
# t=9 (E 10): i10 [use d(c1)] (C's definition: UNKNOWN_DEF), i11 field [use d(i1)] (PLACE), i12 [heat {grain 14}
#   (no finding), use d(c1)] (NO_EVIDENCE at 0 and UNKNOWN_DEF at 1), i13 [use d(i9) x 8] (flatSteps 72 > 64:
#   TOO_COMPLEX).
# B: its own heat7 (t=1, accepted at T=5), then from t=13 sixty-three compositions of it in rounds of four (64
#   definitions known at T=61), then at t=61 one more: LIMIT.
INV_PARAMS = rp(muse={"lifespanTicks": "6"}, pop_start="1")
FOUR = [HEAT7] * 4
scenario("g2-invent", [
    inc("pX", "s/0"),                                                         # m/1, body.end 6
    acc("pA", one("x1", RA, BUY("wood", "2"), EXP("heat", {"grain": "7"}))),  # o/1 T=1: finding
    acc("pB", one("y1", RB, EXP("heat", {"grain": "7"}))),                    # o/2 T=1
    acc("pC", one("z1", RC, EXP("heat", {"grain": "7"}))),                    # o/3 T=1
    acc("pX", INVENT("m1", "m/1", "four", "centre", {"grain": "28"}, {"ore": "8"}, FOUR)),   # decideTick 7
    acc("pA", INVENT("ix1", RA, "", "centre", {"grain": "7"}, {"ore": "2"}, [HEAT7])),       # empty name: INVALID
    acc("pA", INVENT("ix2", RA, "n", "centre", {"grain": "7"}, {"ore": "2"}, [])),           # no step: INVALID
    acc("pA", INVENT("ix3", RA, "n", "centre", {"grain": "7"}, {"ore": "2"},
                     [USE(did("pA", "i1"), "10")])),                                         # times 10: INVALID
    acc("pA", INVENT("ix4", RA, "n", "home", {"grain": "7"}, {"ore": "2"}, [HEAT7])),        # no such place: INVALID
    tick(1),                                                                  # T=1
    acc("pA", heat_def("i1", RA)),                                            # decideTick 5: accepted
    acc("pA", INVENT("i2", RA, "h14", "centre", {"grain": "14"}, {"ore": "4"},
                     [MSTEP("heat", {"grain": "14"}, {"ore": "4"})])),         # NO_EVIDENCE
    acc("pA", INVENT("i3", RA, "short", "centre", {"grain": "5"}, {"ore": "2"}, [HEAT7])),   # FLOW_SHORT
    acc("pA", INVENT("i4", RA, "left", "centre", {"grain": "8"}, {"ore": "2"}, [HEAT7])),    # FLOW_END
    acc("pB", heat_def("b0", RB)),                                            # B's base
    acc("pC", heat_def("c1", RC)),                                            # C's own definition
    tick(1),                                                                  # T=2
    acc("pA", heat_def("i5", RA, "five")),                                    # BUSY: four reviewing
    tick(3),                                                                  # T=3..5: i1..i4, b0, c1
    acc("pA", heat_def("i6", RA, "again")),                                   # DUPLICATE (decideTick 9)
    acc("pA", INVENT("i7", RA, "twice", "centre", {"grain": "14"}, {"ore": "4"}, [USE(did("pA", "i1"), "2")])),
    acc("pA", INVENT("i8", RA, "soak", "centre", {"grain": "2", "wood": "1"}, {"ore": "1"},
                     [MSTEP("soak", {"grain": "2", "wood": "1"}, {"ore": "1"})])),            # decideTick 9
    acc("pA", INVENT("i9", RA, "nine", "centre", {"grain": "63"}, {"ore": "18"}, [USE(did("pA", "i1"), "9")])),
    tick(1),                                                                  # T=6
    acc("pA", one("x2", RA, EXP("soak", {"grain": "2", "wood": "1"}))),       # o/4 T=7: the evidence in review
    tick(3),                                                                  # T=7..9
    acc("pA", heat_def("i10", RA, "theirs") | {"steps": [USE(did("pC", "c1"), "1")]}),       # UNKNOWN_DEF
    acc("pA", INVENT("i11", RA, "field", "field", {"grain": "7"}, {"ore": "2"}, [USE(did("pA", "i1"), "1")])),   # PLACE
    acc("pA", INVENT("i12", RA, "mixed", "centre", {"grain": "21"}, {"ore": "6"},
                     [MSTEP("heat", {"grain": "14"}, {"ore": "4"}), USE(did("pC", "c1"), "1")])),
    acc("pA", INVENT("i13", RA, "deep", "centre", {"grain": "504"}, {"ore": "144"}, [USE(did("pA", "i9"), "8")])),
    tick(4),                                                                  # T=10..13
] + fill_known("pB", RB, did("pB", "b0"), "u", 63) + [
    acc("pB", INVENT("u-last", RB, "last", "centre", {"grain": "70"}, {"ore": "20"},
                     [USE(did("pB", "b0"), "9"), USE(did("pB", "b0"), "1")])),                # LIMIT
    tick(3),
], seed=seed_of(R_SEED), params=INV_PARAMS)

# ---- g2-apply (C3 S6.1, S6.3) ----------------------------------------------------------------------------------
# A finds heat7 at the centre (T=1) and grind {ore 1} -> {wood 1} on the field (7,3) (grade 6, T=3); it invents dA
# (heat7), dS ({grain 9} -> {grain 2, ore 2}: the same material on both sides) and dF (field, grind {ore 1} -> {wood
# 1}).  A grants B ["work"] over A's body (k1, active at T=1, row from T=2): pB's APPLY on A is NOT_AVAILABLE at
# acceptance (not a labour plan), pB's SAY on A is accepted.
# T=6: dA at the field (7,3): NOT_AVAILABLE (place); an unknown id: NOT_AVAILABLE.  T=8: dF at (7,3): ore -1, wood +1.
# T=9 A walks to (6,3) (grade 2); T=10 dF: NO_REACTION (grind,field minGrade 3); T=11 after giving away its ore:
# INSUFFICIENT (before the reaction).  T=12 - 14 back to the centre and dA; T=15 dS (grain -9 +2, ore +2: gross);
# dF at the centre NOT_AVAILABLE; C's dA NOT_AVAILABLE (C does not know it).
DA, DS, DF = did("pA", "dA"), did("pA", "dS"), did("pA", "dF")
scenario("g2-apply", [
    acc("pA", one("x1", RA, BUY("ore", "10"), EXP("heat", {"grain": "7"}))),  # o/1 T=1
    acc("pA", CON("k1", RA, [RA, RB], "5", [GRANT(RA, RB, ["work"], "0", "30")])),
    acc("pB", ACCP("k1b", RB, cid("pA", "k1"))),
    tick(1),                                                                  # T=1: k1 active
    acc("pA", steps1("x2", RA, MV("7", "3"), EXP("grind", {"ore": "1"}))),    # o/2 T=2, 3
    acc("pA", heat_def("dA", RA)),                                            # decideTick 5
    acc("pA", INVENT("dS", RA, "keep2", "centre", {"grain": "9"}, {"grain": "2", "ore": "2"}, [HEAT7])),
    tick(2),                                                                  # T=2, 3
    acc("pA", INVENT("dF", RA, "chip", "field", {"ore": "1"}, {"wood": "1"},
                     [MSTEP("grind", {"ore": "1"}, {"wood": "1"})])),          # decideTick 7
    acc("pB", one("w1", RA, APPLY(DA))),                                      # work only: NOT_AVAILABLE
    acc("pB", one("w2", RA, SAY(HI))),                                        # o/3 T=4: a labour plan
    tick(2),                                                                  # T=4, 5: dA, dS
    acc("pA", one("y1", RA, APPLY(DA))),                                      # o/4 T=6: NA (field)
    acc("pA", one("y2", RA, APPLY("d/" + "0" * 24))),                         # o/5 T=6: NA (unknown)
    acc("pA", one("yx", RA, APPLY("d/xyz"))),                                 # not a DefId: INVALID
    tick(2),                                                                  # T=6, 7: dF
    acc("pA", one("y3", RA, APPLY(DF))),                                      # o/6 T=8: ok
    tick(1),
    acc("pA", one("y4", RA, MV("6", "3"))),                                   # o/7 T=9
    tick(1),
    acc("pA", one("y5", RA, APPLY(DF))),                                      # o/8 T=10: NO_REACTION
    tick(1),
    acc("pA", one("y6", RA, TRR(RB, "8", "ore"))),                            # o/9 T=11
    acc("pA", one("y7", RA, APPLY(DF))),                                      # o/10 T=11: INSUFFICIENT
    tick(1),
    acc("pA", steps1("y8", RA, MV("7", "3"), MV("7", "4"), APPLY(DA))),       # o/11 T=12..14
    tick(3),
    acc("pA", one("y9", RA, APPLY(DS))),                                      # o/12 T=15
    acc("pA", one("y10", RA, APPLY(DF))),                                     # o/13 T=15: NA (centre)
    acc("pC", one("z1", RC, APPLY(DA))),                                      # o/14 T=1x: NA (unknown to C)
    tick(1),
], seed=seed_of(R_SEED), params=rp())

# ---- g2-forget (C3 S8.4) ---------------------------------------------------------------------------------------
# A finds heat7 (T=1), invents dA (T=5), applies it (T=6), forgets it at t=6: its APPLY at T=7 is NOT_AVAILABLE and
# the def row stays; it forgets its finding; forgetting the finding again, an unknown definition or finding is
# NOT_AVAILABLE; both or neither of def and finding, or a short finding id, is INVALID_DECLARATION.
# B fills its 64 known definitions (its heat7 and 63 compositions), its 65th invention is rejected LIMIT (T=56); B
# forgets one composition and proposes the same 65th again under a new key: accepted (T=59).
HEAT7_FINDING = fid("heat", "centre", {"grain": "7"}, {"ore": "2"})
FA = did("pA", "dA")
scenario("g2-forget", [
    acc("pA", one("x1", RA, EXP("heat", {"grain": "7"}))),                   # o/1 T=1
    acc("pB", one("y1", RB, EXP("heat", {"grain": "7"}))),                   # o/2 T=1
    tick(1),
    acc("pA", heat_def("dA", RA)),                                           # decideTick 5
    acc("pB", heat_def("b0", RB)),
    acc("pA", FORGET("f1", RA, def_id=did("pB", "b0"))),                     # not A's: NOT_AVAILABLE
    acc("pA", FORGET("f2", RA, finding="0" * 24)),                           # no such finding: NOT_AVAILABLE
    acc("pC", FORGET("fx1", RC, def_id=FA, finding=HEAT7_FINDING)),          # both: INVALID
    acc("pC", FORGET("fx2", RC)),                                            # neither: INVALID
    acc("pC", FORGET("fx3", RC, finding="0" * 23)),                          # 23 digits: INVALID
    tick(4),                                                                 # T=2..5
    acc("pA", one("x2", RA, APPLY(FA))),                                     # o/3 T=6: ok
    tick(1),
    acc("pA", FORGET("f3", RA, def_id=FA)),                                  # the know row goes
    acc("pA", one("x3", RA, APPLY(FA))),                                     # o/4 T=7: NOT_AVAILABLE
    acc("pA", FORGET("f4", RA, finding=HEAT7_FINDING)),                      # the finding goes
    acc("pA", FORGET("f5", RA, finding=HEAT7_FINDING)),                      # gone: NOT_AVAILABLE
    tick(1),                                                                 # T=7
] + fill_known("pB", RB, did("pB", "b0"), "u", 63) + [
    acc("pB", INVENT("x65", RB, "last", "centre", {"grain": "70"}, {"ore": "20"},
                     [USE(did("pB", "b0"), "9"), USE(did("pB", "b0"), "1")])),               # LIMIT
    tick(3),
    acc("pB", FORGET("g1", RB, def_id=did("pB", "u0"))),                     # 63 known
    acc("pB", INVENT("x65b", RB, "last", "centre", {"grain": "70"}, {"ore": "20"},
                     [USE(did("pB", "b0"), "9"), USE(did("pB", "b0"), "1")])),               # accepted
    tick(3),
], seed=seed_of(R_SEED), params=rp())

# ---- g2-teach (C3 S10) -----------------------------------------------------------------------------------------
# A invents dA (heat7, T=5).  t=5: k1 (A, B): B's deposit of 5 coin paid to A (after 0) and A teaches dA to B with the
# matching spec (after 0): at T=6 B knows dA (via taught, contract k1), completed.  k2 (C, D): C does not know dA:
# failed NOT_AVAILABLE.  k3 (A, C): the spec says grain 8: failed NOT_AVAILABLE.  t=6: k4 (A, B): B already knows:
# taught at T=7 with no row; k5 (A, D) teaches after 5, both withdraw at t=7: cancelled at T=8, the teach void;
# k6 (A, C) teaches after 3: taught at T=10.  Refused at acceptance (INVALID_DECLARATION): from == to, from not a
# party, a malformed def, a spec with an unknown place, a spec bag with coin.  (A teach to an organisation is in
# g2-contract-items-once.)
SPEC_A = {"place": "centre", "inputs": {"grain": "7"}, "outputs": {"ore": "2"}}
TA = did("pA", "dA")
scenario("g2-teach", [
    acc("pA", one("x1", RA, EXP("heat", {"grain": "7"}))),                  # o/1 T=1
    tick(1),
    acc("pA", heat_def("dA", RA)),                                          # decideTick 5
    tick(4),                                                                # T=2..5
    acc("pA", CON("k1", RA, [RA, RB], "8", [DEP(RB, "coin", "5"), PAY(RA, "coin", "5"),
                                            TEACH(RA, RB, TA, "0", SPEC_A)])),
    acc("pB", ACCP("k1b", RB, cid("pA", "k1"))),
    acc("pC", CON("k2", RC, [RC, RD], "8", [TEACH(RC, RD, TA, "0")])),
    acc("pD", ACCP("k2d", RD, cid("pC", "k2"))),
    acc("pA", CON("k3", RA, [RA, RC], "8", [TEACH(RA, RC, TA, "0", dict(SPEC_A, inputs={"grain": "8"}))])),
    acc("pC", ACCP("k3c", RC, cid("pA", "k3"))),
    acc("pB", CON("kx1", RB, [RA, RB], "8", [TEACH(RB, RB, TA, "0")])),                       # from == to
    acc("pB", CON("kx2", RB, [RA, RB], "8", [TEACH(RC, RB, TA, "0")])),                       # C no party
    acc("pB", CON("kx3", RB, [RA, RB], "8", [TEACH(RA, RB, "dA", "0")])),                     # not a DefId
    acc("pD", CON("kx4", RD, [RA, RD], "8", [TEACH(RA, RD, TA, "0", dict(SPEC_A, place="home"))])),
    acc("pD", CON("kx5", RD, [RA, RD], "8", [TEACH(RA, RD, TA, "0", dict(SPEC_A, inputs={"coin": "7"}))])),
    tick(1),                                                                # T=6
    acc("pA", CON("k4", RA, [RA, RB], "9", [TEACH(RA, RB, TA, "0")])),
    acc("pB", ACCP("k4b", RB, cid("pA", "k4"))),
    acc("pA", CON("k5", RA, [RA, RD], "20", [TEACH(RA, RD, TA, "5")])),
    acc("pD", ACCP("k5d", RD, cid("pA", "k5"))),
    acc("pA", CON("k6", RA, [RA, RC], "20", [TEACH(RA, RC, TA, "3")])),
    acc("pC", ACCP("k6c", RC, cid("pA", "k6"))),
    tick(1),                                                                # T=7
    acc("pA", WDR("w5a", RA, cid("pA", "k5"))),
    acc("pD", WDR("w5d", RD, cid("pA", "k5"))),
    tick(3),                                                                # T=8..10
], seed=seed_of(R_SEED), params=rp())

# ---- g2-contract-items-once (C3 S12) ---------------------------------------------------------------------------
# A founds G (head charter) at t=0 (active at T=1); A proposes to admit B (passed at once, executed at T=2), B joins
# at t=2.  G offers kg to (G, A) through a proposal (executed at T=3): A, a party and a member, receives "offered"
# once; B (a member only) none.  A accepts kg at t=3; at T=4 kg activates (A deposits 2 coin, paid to G) and
# completes: A and B each receive every item once.  A offers ka to (A, G) at t=3: "offered" goes to B only (A is
# the proposer); A proposes that G accepts (executed at T=4); at T=5 ka activates and completes, A and B once each.
G_ONCE = oid("pA", "g1")
KG = "c/" + mwref.H("contract-id", [G_ONCE, qid("pA", "p2")])[:24]
KA = cid("pA", "ka")
scenario("g2-contract-items-once", [
    acc("pA", FOUND("g1", RA, "guild")),                                    # active at T=1
    tick(1),
    acc("pA", PROP("p1", RA, G_ONCE, A_ADMIT(RB))),                         # passed at once, executed T=2
    tick(1),
    acc("pB", ORGX("org-join-v1", "j1", RB, G_ONCE)),
    acc("pA", PROP("p2", RA, G_ONCE, A_OFFER([G_ONCE, RA], "9", [DEP(RA, "coin", "2"), PAY(G_ONCE, "coin", "2")]))),
    tick(1),                                                                # T=3: G offers kg
    acc("pA", ACCP("kga", RA, KG)),
    acc("pA", CON("ka", RA, [RA, G_ONCE], "9", [DEP(RA, "coin", "1"), PAY(G_ONCE, "coin", "1")])),
    acc("pA", PROP("p3", RA, G_ONCE, {"kind": "accept", "contract": KA})),
    acc("pB", CON("kt", RB, [RB, G_ONCE], "9", [TEACH(RB, G_ONCE, "d/" + "0" * 24, "0")])),   # to an org: NA
    tick(3),                                                                # T=4..6
], seed=seed_of(R_SEED), params=rp())


def main():
    out_dir = os.path.join(ROOT, "fixtures", "scenarios")
    os.makedirs(out_dir, exist_ok=True)
    for scn in SCENARIOS:
        text = json.dumps(scn, indent=2, ensure_ascii=True) + "\n"
        mwref.strict_parse(text.encode("ascii"))  # must itself be strict C1 JSON
        with open(os.path.join(out_dir, scn["name"] + ".json"), "wb") as f:
            f.write(text.encode("ascii"))
        print("wrote fixtures/scenarios/%s.json" % scn["name"])


if __name__ == "__main__":
    main()
