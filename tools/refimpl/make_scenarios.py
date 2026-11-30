"""Writes the scenario INPUT files fixtures/scenarios/<name>.json (profile S10).

    python tools/refimpl/make_scenarios.py

The scenarios are authored here (as data) so that the nested escaping of the
acceptRaw texts is generated rather than typed by hand.  The files are pure
ASCII, contain no JSON numbers and no duplicate keys, so every JSON parser
(strict or lenient) reads them identically.
"""
import copy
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


def scenario(name, steps, seed=None, params=None):
    SCENARIOS.append({"name": name, "seed": seed or G1_SEED,
                      "params": params or copy.deepcopy(G1_PARAMS), "steps": steps})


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
