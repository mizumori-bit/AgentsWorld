"""Writes the scenario INPUT files fixtures/scenarios/<name>.json (profile S10).

    python tools/refimpl/make_scenarios.py

The scenarios are authored here (as data) so that the nested escaping of the
acceptRaw texts is generated rather than typed by hand.  The files are pure
ASCII, contain no JSON numbers and no duplicate keys, so every JSON parser
(strict or lenient) reads them identically.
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

with open(os.path.join(ROOT, "fixtures", "g1", "params.json"), "rb") as _f:
    G1_PARAMS = mwref.strict_parse(_f.read())
with open(os.path.join(ROOT, "fixtures", "g1", "seed.txt"), "r", encoding="ascii") as _f:
    G1_SEED = _f.read().strip()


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


def cancel(key, order_id):
    return {"schema": "cancel-v1", "key": key, "orderId": order_id}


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
    acc("pA", cancel("ca4", "o/7")),
    tick(3),
], params=S5_PARAMS)

# ---- s6-cancel ----------------------------------------------------------------
scenario("s6-cancel", [
    acc("pA", K1),
    tick(1),
    acc("pB", cancel("x1", "o/1")),      # another principal's order
    acc("pA", cancel("c1", "o/9")),      # no such order
    acc("pA", cancel("c1", "o/1")),      # cancel before stage 1 runs
    acc("pA", cancel("c1", "o/1")),      # identical re-send
    acc("pA", cancel("c1", "o/2")),      # same key, different body
    tick(1),
    acc("pA", cancel("c1", "o/1")),      # identical re-send after execution
    acc("pA", cmd("k2", "A", "9", ("0", [TR("B", "1")]))),
    tick(1),
    acc("pA", cancel("c2", "o/3")),      # cancel after completion
    acc("pA", cancel("c3", "o/1")),      # cancel of an already cancelled order
    tick(3),
    acc("pA", cmd("k3", "A", "20", ("0", [TR("G", "1")]))),
    acc("pA", cancel("c4", "o/6")),      # same tick as its target's acceptance
    tick(1),
])

# ---- s7-move --------------------------------------------------------------------
# Variant: seed ...02 gives cell (1,1) impassable ((0,1) and (2,1) passable);
# principal pG -> G is added; lifespanEnd is 5.
S7_SEED = "0" * 63 + "2"
S7_PARAMS = variant(lifespanEnd="5", principals={"pA": ["A"], "pB": ["B"], "pG": ["G"]})
scenario("s7-move", [
    acc("pA", cmd("m1", "A", "20", ("0", [MV("2", "0")]))),     # straight, distance 2
    acc("pA", cmd("m2", "A", "20", ("0", [MV("-1", "0")]))),    # negative coordinate
    acc("pA", cmd("m3", "A", "20", ("0", [MV("1", "0")]))),     # adjacent: ok
    acc("pA", cmd("m4", "A", "20", ("0", [MV("2", "1")]))),     # diagonal, distance 2
    acc("pA", cmd("m5", "A", "20", ("0", [MV("1", "1")]))),     # impassable cell
    acc("pG", cmd("g1", "G", "20", ("0", [MV("0", "0")]))),     # org has no body
    tick(1),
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

# ---- x1-admission (extra, not one of the eight baseline scenarios) -----------------
X1_PARAMS = variant(principals={"pA": ["A"], "pB": ["B"], "pG": ["G"]},
                    limits={"maxLiveOrdersWorld": "3", "maxLiveOrdersPerPrincipal": "2",
                            "maxAdmissionsPerTick": "4"})


def waiting_order(key, actor, to, qty, expires="60"):
    return cmd(key, actor, expires, ("0", [TR(to, qty)]), ("10", [TR(to, qty)]))


scenario("x1-admission", [
    # structural limits (INVALID_DECLARATION)
    acc("pA", cmd("s9", "A", "100", ("0", [TR("B", "1")]), *[("1", [TR("B", "1")])] * 8)),
    acc("pA", cmd("o9", "A", "100", ("0", [TR("B", "1")] * 9))),
    acc("pA", cmd("sp", "A", "100", ("0", [TR("B", "1")]), ("65", [TR("B", "1")]))),
    acc("pA", cmd("rb", "A", "100", ("0", [TR("B", "1")] * 8), *[("1", [TR("B", "1")] * 8)] * 7)),
    # admission limits
    acc("pA", waiting_order("w1", "A", "B", "1")),
    acc("pA", waiting_order("w2", "A", "B", "1")),
    acc("pA", waiting_order("w3", "A", "B", "1")),                 # per-principal limit
    acc("pA", waiting_order("w3", "A", "B", "1", expires="1")),    # BUSY precedes reachability
    acc("pB", waiting_order("v1", "B", "A", "5")),
    acc("pG", cmd("u1", "G", "60", ("0", [TR("A", "1")]))),        # world limit
    acc("pA", cancel("c1", "o/1")),                                # cancels use admissions only
    acc("pA", cancel("c2", "o/2")),                                # admissions per tick
    acc("pB", cancel("x1", "o/1")),                                # authority precedes BUSY
    acc("pA", waiting_order("w1", "A", "B", "1")),                 # idempotency precedes BUSY
    tick(1),
    acc("pG", cmd("u1", "G", "60", ("0", [TR("A", "1")]))),
    acc("pA", waiting_order("w3", "A", "B", "1")),
    acc("pA", waiting_order("w4", "A", "B", "1")),
    acc("pB", cmd("v2", "B", "60", ("0", [TR("A", "1")]))),
    tick(1),
    acc("pB", cmd("v2", "B", "60", ("0", [TR("A", "1")]))),
    tick(1),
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
    return b'{"schema":"cancel-v1","key":"' + key_bytes + b'","orderId":"o/1"}'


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
    acc("pA", cancel("c9", "o/1\n")),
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


V1 = mwref.RULES_DIGEST
V2 = mwref.RULES_V2_DIGEST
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
    switch(V1),                                                   # already current
    acc("pA", K1),                                                # -> o/2
    switch(V2),                                                   # o/2 is pending
    tick(1),
    switch(V2),                                                   # o/2 is waiting
    tick(4),
    switch(V2),                                                   # quiescent
    switch(V2),
    acc("pA", cmd("k3", "A", "20", ("0", [TR("B", "1")]))),       # -> o/3, runs under v2
    tick(1),
    adopt(envelope("d8", observed="7", deadline="8", allowed="score", result_type="score",
                   value="42")),                                  # t + 1 == deadlineTick
    adopt(envelope("d9", observed="7", deadline="7", allowed="score", result_type="score",
                   value="42")),
    switch(V1),                                                   # back to version 1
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
