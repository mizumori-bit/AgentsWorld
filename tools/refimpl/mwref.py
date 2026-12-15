"""Muse World Phase 0 profile v2 + Phase 1 M1-M5 + Phase 2 M1, M3b, M4 + Phase 3 M1, M1b, M2, M3 -- independent
reference implementation.

Derived from docs/design/phase0-profile-v2.md, docs/design/phase1-rules-m1.md .. -m5.md,
docs/design/phase2-rules-m1.md, -m3.md, -m4.md and docs/design/phase3-rules-m1.md, -m1b.md, -m2.md, -m3.md only.
Python >= 3.10, stdlib only.  Clarity over speed: both hash roots are recomputed at every commit (from per-table
hashes, each cached until its table changes).

Section references (S1 .. S13) are to the profile; "M1 Sn" .. "M5 Sn" are to the
Phase 1 documents; "P2 Sn" is to phase2-rules-m1.md (incarnation, experience, SAY, config-v1,
routines, split tick budgets), "P3 Sn" to phase2-rules-m3.md (the body's pace, the fatigue limit,
the improved routine), "P4 Sn" to phase2-rules-m4.md (the economy calibration) and "C1 Sn" to
phase3-rules-m1.md (contracts and delegation), "C1b Sn" to phase3-rules-m1b.md (work-only authority, collateral,
revocation at acceptance), "C2 Sn" to phase3-rules-m2.md (organisations) and "C3 Sn" to phase3-rules-m3.md
(generator g2 version 10, rule bundle r14: laws, site grades, experiments, inventions, definitions, teaching).
There are no v1 code paths (profile S13.3) and no code path for earlier g2 versions (g2 v1 .. v9 and r3 .. r13
are replaced).  Generator g1 (version 2) with rules r2 is kept unchanged next to generator g2 (version 10) with
rules r14; the generator selects the family.
"""
import base64
import hashlib
import re
import unicodedata
from collections import deque

INT64_MAX = 2 ** 63 - 1
INT64_MIN = -(2 ** 63)
MAX_DEPTH = 16
ZERO64 = "0" * 64

RE_INT = re.compile(r"(0|[1-9][0-9]*)")
RE_SINT = re.compile(r"(0|-?[1-9][0-9]*)")
RE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}")
RE_HEX64 = re.compile(r"[0-9a-f]{64}")
# M1 S6: a WORK site is "x,y" with x and y in decimal (canonical, no sign)
RE_SITE = re.compile(r"(0|[1-9][0-9]*),(0|[1-9][0-9]*)")

INV = "INVALID_DECLARATION"
NA = "NOT_AVAILABLE"
INS = "INSUFFICIENT"


class StrictError(ValueError):
    """Input is outside the C1 domain or fails strict parsing (S1.1 / S1.2)."""


class DeclError(ValueError):
    """Structural / schema / limit violation (S6.4 step 1 or 5, S4.1)."""


class GenesisError(DeclError):
    """M1 S2: g2 Parameters rejected, no world is generated (INVALID_PARAMS).
    stage is "params" (a constraint of M1 S2 is violated) or "settlements"
    (the seed admits fewer than `count` settlements, M1 S3.3)."""

    def __init__(self, stage, message):
        DeclError.__init__(self, "%s: %s" % (stage, message))
        self.stage = stage


# --------------------------------------------------------------------------
# S1.1 scalar types
# --------------------------------------------------------------------------

def is_int_string(s):
    return isinstance(s, str) and RE_INT.fullmatch(s) is not None and int(s) <= INT64_MAX


def is_signed_int_string(s):
    return (isinstance(s, str) and RE_SINT.fullmatch(s) is not None
            and INT64_MIN <= int(s) <= INT64_MAX)


def is_id(s):
    return isinstance(s, str) and RE_ID.fullmatch(s) is not None


def is_hex64(s):
    return isinstance(s, str) and RE_HEX64.fullmatch(s) is not None


def is_site_key(s):
    """M1 S6: "x,y", both decimal IntStrings (the cell / site key form)."""
    if not isinstance(s, str) or RE_SITE.fullmatch(s) is None:
        return False
    return all(int(part) <= INT64_MAX for part in s.split(","))


def istr(n):
    """Range-check a computed non-negative integer and store it as IntString."""
    if not isinstance(n, int) or isinstance(n, bool) or n < 0 or n > INT64_MAX:
        raise OverflowError("value outside IntString range: %r" % (n,))
    return str(n)


def _check_string(s):
    for ch in s:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            raise StrictError("lone surrogate in string")
    if not unicodedata.is_normalized("NFC", s):
        raise StrictError("string is not NFC")


def _check_key(k):
    if not isinstance(k, str):
        raise StrictError("object key is not a string")
    if len(k) < 1:
        raise StrictError("empty object key")
    for ch in k:
        if not 0x20 <= ord(ch) <= 0x7E:
            raise StrictError("object key is not printable ASCII")


def check_value(v, depth=0):
    """Assert that v is inside the C1 value domain (S1.1).

    Depth: a container directly at the top level has depth 1; every enclosing
    container adds 1; scalars add nothing.  Depth > 16 is rejected.
    """
    if v is None or v is True or v is False:
        return
    if isinstance(v, str):
        _check_string(v)
        return
    if isinstance(v, list):
        if depth + 1 > MAX_DEPTH:
            raise StrictError("nesting deeper than %d" % MAX_DEPTH)
        for item in v:
            check_value(item, depth + 1)
        return
    if isinstance(v, dict):
        if depth + 1 > MAX_DEPTH:
            raise StrictError("nesting deeper than %d" % MAX_DEPTH)
        for k, item in v.items():
            _check_key(k)
            check_value(item, depth + 1)
        return
    raise StrictError("value outside the C1 domain: %s" % type(v).__name__)


# --------------------------------------------------------------------------
# S1.3 canonical bytes and H
# --------------------------------------------------------------------------

_ESCAPES = {0x22: '\\"', 0x5C: "\\\\", 0x08: "\\b", 0x09: "\\t",
            0x0A: "\\n", 0x0C: "\\f", 0x0D: "\\r"}


def _ser_string(s, out):
    out.append('"')
    for ch in s:
        o = ord(ch)
        if o in _ESCAPES:
            out.append(_ESCAPES[o])
        elif o < 0x20:
            out.append("\\u%04x" % o)
        else:
            out.append(ch)
    out.append('"')


def _ser(v, out):
    if v is None:
        out.append("null")
    elif v is True:
        out.append("true")
    elif v is False:
        out.append("false")
    elif isinstance(v, str):
        _ser_string(v, out)
    elif isinstance(v, list):
        out.append("[")
        for i, item in enumerate(v):
            if i:
                out.append(",")
            _ser(item, out)
        out.append("]")
    else:
        out.append("{")
        # keys are printable ASCII, so code-unit order == byte order == str order
        for i, k in enumerate(sorted(v)):
            if i:
                out.append(",")
            _ser_string(k, out)
            out.append(":")
            _ser(v[k], out)
        out.append("}")


def c1(v):
    """C1(v): canonical UTF-8 bytes.  Raises StrictError outside the domain."""
    check_value(v)
    out = []
    _ser(v, out)
    return "".join(out).encode("utf-8")


def H(domain, *items):
    return hashlib.sha256(c1([domain] + list(items))).hexdigest()


# --------------------------------------------------------------------------
# S1.2 strict parser for external bytes
# --------------------------------------------------------------------------

_WS = " \t\n\r"
_SIMPLE_ESC = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f",
               "n": "\n", "r": "\r", "t": "\t"}
_HEX = "0123456789abcdefABCDEF"


class _Parser:
    def __init__(self, text):
        self.s = text
        self.i = 0
        self.n = len(text)

    def fail(self, msg):
        raise StrictError("%s at offset %d" % (msg, self.i))

    def ws(self):
        while self.i < self.n and self.s[self.i] in _WS:
            self.i += 1

    def value(self, depth):
        if self.i >= self.n:
            self.fail("unexpected end of input")
        ch = self.s[self.i]
        if ch == "{":
            return self.obj(depth + 1)
        if ch == "[":
            return self.arr(depth + 1)
        if ch == '"':
            return self.string()
        if ch == "-" or ch in "0123456789":
            self.fail("number token")
        for word, val in (("true", True), ("false", False), ("null", None)):
            if self.s.startswith(word, self.i):
                self.i += len(word)
                return val
        self.fail("unexpected character")

    def obj(self, depth):
        if depth > MAX_DEPTH:
            self.fail("nesting deeper than %d" % MAX_DEPTH)
        self.i += 1
        out = {}
        self.ws()
        if self.i < self.n and self.s[self.i] == "}":
            self.i += 1
            return out
        while True:
            self.ws()
            if self.i >= self.n or self.s[self.i] != '"':
                self.fail("expected object key")
            k = self.string()
            try:
                _check_key(k)
            except StrictError as e:
                self.fail(str(e))
            if k in out:
                self.fail("duplicate key")
            self.ws()
            if self.i >= self.n or self.s[self.i] != ":":
                self.fail("expected ':'")
            self.i += 1
            self.ws()
            out[k] = self.value(depth)
            self.ws()
            if self.i < self.n and self.s[self.i] == ",":
                self.i += 1
                continue
            if self.i < self.n and self.s[self.i] == "}":
                self.i += 1
                return out
            self.fail("expected ',' or '}'")

    def arr(self, depth):
        if depth > MAX_DEPTH:
            self.fail("nesting deeper than %d" % MAX_DEPTH)
        self.i += 1
        out = []
        self.ws()
        if self.i < self.n and self.s[self.i] == "]":
            self.i += 1
            return out
        while True:
            self.ws()
            out.append(self.value(depth))
            self.ws()
            if self.i < self.n and self.s[self.i] == ",":
                self.i += 1
                continue
            if self.i < self.n and self.s[self.i] == "]":
                self.i += 1
                return out
            self.fail("expected ',' or ']'")

    def hex4(self):
        h = self.s[self.i:self.i + 4]
        if len(h) != 4 or any(c not in _HEX for c in h):
            self.fail("bad \\u escape")
        self.i += 4
        return int(h, 16)

    def string(self):
        self.i += 1  # opening quote
        out = []
        while True:
            if self.i >= self.n:
                self.fail("unterminated string")
            ch = self.s[self.i]
            if ch == '"':
                self.i += 1
                break
            if ord(ch) < 0x20:
                self.fail("unescaped control character")
            if ch != "\\":
                out.append(ch)
                self.i += 1
                continue
            self.i += 1
            if self.i >= self.n:
                self.fail("unterminated escape")
            e = self.s[self.i]
            self.i += 1
            if e in _SIMPLE_ESC:
                out.append(_SIMPLE_ESC[e])
                continue
            if e != "u":
                self.fail("bad escape")
            cu = self.hex4()
            if 0xD800 <= cu <= 0xDBFF:
                # must be followed immediately by an escaped low surrogate
                if self.s.startswith("\\u", self.i):
                    self.i += 2
                    lo = self.hex4()
                    if 0xDC00 <= lo <= 0xDFFF:
                        out.append(chr(0x10000 + ((cu - 0xD800) << 10) + (lo - 0xDC00)))
                        continue
                self.fail("lone surrogate escape")
            if 0xDC00 <= cu <= 0xDFFF:
                self.fail("lone surrogate escape")
            out.append(chr(cu))
        s = "".join(out)
        if not unicodedata.is_normalized("NFC", s):
            self.fail("string is not NFC")
        return s


def strict_parse(data):
    """Parse external bytes under S1.2.  Raises StrictError; never repairs."""
    if not isinstance(data, (bytes, bytearray)):
        raise TypeError("strict_parse expects bytes")
    data = bytes(data)
    if data.startswith(b"\xef\xbb\xbf"):
        raise StrictError("BOM")
    try:
        text = data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise StrictError("invalid UTF-8")
    p = _Parser(text)
    p.ws()
    v = p.value(0)
    p.ws()
    if p.i != p.n:
        p.fail("trailing data")
    return v


# --------------------------------------------------------------------------
# S2 local randomness R1
# --------------------------------------------------------------------------

def draw_hex(seed_hex, rule_digest, stream, entity, tick, draw_index):
    return H("draw-v1", seed_hex, rule_digest, stream, entity, tick, draw_index)


def draw64(seed_hex, rule_digest, stream, entity, tick, draw_index):
    return int(draw_hex(seed_hex, rule_digest, stream, entity, tick, draw_index)[:16], 16)


def draw_bit(seed_hex, rule_digest, stream, entity, tick, draw_index):
    return draw64(seed_hex, rule_digest, stream, entity, tick, draw_index) & 1


# --------------------------------------------------------------------------
# S3 digests
# --------------------------------------------------------------------------

GEN_DIGEST = H("gen-v1", {"id": "g1", "version": "2"})
RULES_DIGEST = H("rules-v1", {"id": "r2", "version": "1"})
# S11.1 test alias: same semantics as r2 version 1, different digest.  Registered
# only in tests and in the reference implementation (so: in every scenario run).
RULES_ALIAS_DIGEST = H("rules-v1", {"id": "r2", "version": "2"})
DEFAULT_REGISTRY = (RULES_DIGEST, RULES_ALIAS_DIGEST)
# C3 S1: generator g2 version 10 and rule bundle r14 version 1, plus the r14 test
# alias (version 2, same semantics; registered only in tests and here).  The
# registry is chosen by the generator: g1 -> r2 family, g2 version 10 -> r14 family (r13 is gone).
# g2 version 9 and r13 (and everything before them) are replaced without a code path.
GEN2_DIGEST = H("gen-v1", {"id": "g2", "version": "10"})
RULES14_DIGEST = H("rules-v1", {"id": "r14", "version": "1"})
RULES14_ALIAS_DIGEST = H("rules-v1", {"id": "r14", "version": "2"})
G2_REGISTRY = (RULES14_DIGEST, RULES14_ALIAS_DIGEST)
# P3 S3: the body's ops (not SELL, BUY, TRANSFER, SAY); C3 S6 adds ASSAY, EXPERIMENT and APPLY
BODY_OPS = ("MOVE", "WORK", "CRAFT", "ASSAY", "EXPERIMENT", "APPLY")
MIND_PRINCIPAL = "sys/mind"         # M2 S5: issuer[0] of every mind order
ROUTINE_PRINCIPAL = "sys/routine"   # P2 S8: issuer[0] of every routine order
RESERVED_PREFIX = "sys/"            # profile S6: principal ids reserved for system issuers


def is_reserved_principal(principal):
    return isinstance(principal, str) and principal.startswith(RESERVED_PREFIX)


def is_mind_order(order):
    """M2 S11: a mind order is identified by issuer[0] == "sys/mind"."""
    return order["issuer"][0] == MIND_PRINCIPAL


def is_routine_order(order):
    """P2 S8: a routine order is identified by issuer[0] == "sys/routine"."""
    return order["issuer"][0] == ROUTINE_PRINCIPAL


def plan_in_order_row(order):
    """M2 S5 / P2 S8: mind and routine orders carry their plan in the order row; a
    principal's order finds it in its inbox row's body."""
    return is_mind_order(order) or is_routine_order(order)
DEFAULT_WORLD_ID = "w-test"
ROUTER_PRINCIPAL = "sys/router"
DELTA_DOMAIN = "delta-v2"
COMMIT_DOMAIN = "commit-v2"


def params_digest(params):
    return H("params-v1", params)


def payload_digest(payload):
    return H("request-v1", payload)


def row_hash(table, key, row):
    return H("row", table, key, row)


def delta_digest(delta):
    return H(DELTA_DOMAIN, delta)


# --------------------------------------------------------------------------
# S4.1 Parameters g1-params-v2
# --------------------------------------------------------------------------

PARAMS_SCHEMA = "g1-params-v2"
PARAM_KEYS = {"schema", "width", "height", "resource", "balances",
              "lifespanEnd", "principals", "limits"}
LIMIT_KEYS = {"maxStages", "maxOpsPerStage", "maxSpanTicks", "maxCommandBytes",
              "rootBudget", "tickBudget",
              "maxLiveOrdersPerPrincipal", "maxAdmissionsPerPrincipalPerTick"}
ACTORS = ("A", "B", "G")
MAX_CELLS = 65536


def validate_params(p):
    check_value(p)
    if not isinstance(p, dict) or set(p) != PARAM_KEYS:
        raise DeclError("params: field set mismatch")
    if p["schema"] != PARAMS_SCHEMA:
        raise DeclError("params: unknown schema")
    for f in ("width", "height", "lifespanEnd"):
        if not is_int_string(p[f]):
            raise DeclError("params: %s is not an IntString" % f)
    if int(p["width"]) < 2 or int(p["height"]) < 1:
        raise DeclError("params: width >= 2 and height >= 1 required")
    if int(p["width"]) * int(p["height"]) > MAX_CELLS:
        raise DeclError("params: width x height exceeds %d" % MAX_CELLS)
    if int(p["lifespanEnd"]) < 1:
        raise DeclError("params: lifespanEnd >= 1 required")
    if not is_id(p["resource"]):
        raise DeclError("params: resource is not an Id")
    b = p["balances"]
    if not isinstance(b, dict) or set(b) != set(ACTORS):
        raise DeclError("params: balances keys must be exactly A, B, G")
    for a in ACTORS:
        if not is_int_string(b[a]):
            raise DeclError("params: balance is not an IntString")
    if sum(int(b[a]) for a in ACTORS) > INT64_MAX:
        raise DeclError("params: balances sum exceeds 2^63-1")
    pr = p["principals"]
    if not isinstance(pr, dict):
        raise DeclError("params: principals is not an object")
    for pid, actors in pr.items():
        if not is_id(pid):
            raise DeclError("params: principal key is not an Id")
        if is_reserved_principal(pid):
            raise DeclError("params: principal ids starting with sys/ are reserved (INVALID_PARAMS)")
        if not isinstance(actors, list) or len(actors) < 1:
            raise DeclError("params: principal actor list must be a non-empty array")
        if len(set(map(str, actors))) != len(actors):
            raise DeclError("params: duplicate actor in principal list")
        for a in actors:
            if a not in ACTORS:
                raise DeclError("params: principal actor must be A, B or G")
    lim = p["limits"]
    if not isinstance(lim, dict) or set(lim) != LIMIT_KEYS:
        raise DeclError("params: limits field set mismatch")
    for k in LIMIT_KEYS:
        if not is_int_string(lim[k]):
            raise DeclError("params: limit %s is not an IntString" % k)
        if int(lim[k]) < 1:
            raise DeclError("params: limit %s must be >= 1" % k)


# --------------------------------------------------------------------------
# M2 S2 Parameters g2-params-v2 (M1 S2 plus four laws)
# --------------------------------------------------------------------------

G2_PARAMS_SCHEMA = "g2-params-v10"
G2_KEYS = {"schema", "map", "calendar", "settlements", "npcsPerSettlement", "start",
           "laws", "principals", "limits", "market", "keep", "population", "tax", "rumour", "muse", "contract",
           "research"}                                                                # C3 S2
G2_LIMIT_KEYS = LIMIT_KEYS | {"mindBudget"}                              # P2 S2
G2_MUSE_KEYS = ("lifespanTicks", "hearRadius", "maxSpeechBytes", "maxRoutineRuns")   # P2 S2
G2_CONTRACT_KEYS = ("maxParties", "maxTerms", "maxTicks", "maxLivePerPrincipal")   # C1 S2
G2_RESEARCH_KEYS = ("lawPerMille", "lawLossPerMille", "maxLawQty", "reviewTicks", "reviewPerStep")   # C3 S2
MAX_SPEECH_BYTES_CAP = 4096                                              # P2 S2
G2_POPULATION_KEYS = ("start", "max", "grainPerMille", "workPerMille", "toolWearPerMille", "woodPerBirth", "birthPerMille", "birthEveryDays", "starveDays",
                      "deathPerMille", "migrateDays", "migratePerMille")      # M4 S2
G2_RUMOUR_KEYS = ("cellsPerDay",)
G2_TAX_KEYS = ("head", "wealthPerMille")
TRADE_RESOURCES = ("grain", "ore", "tools", "wood")     # M3 S2 / S5: coin is not traded
G2_MARKET_KEYS = {"coin", "stock", "target", "price", "priceMin", "priceMax", "bidPerMille",
                  "maxTradeQty"}
G2_MAP_KEYS = {"width", "height", "lattice"}
G2_CALENDAR_KEYS = {"ticksPerDay", "daysPerYear", "daysPerSeason"}
G2_SETTLEMENT_KEYS = {"count", "radius", "minSpacing"}
G2_START_KEYS = {"grain", "coin", "toolsEvery"}
G2_LAW_INT_KEYS = {"fieldCap", "fieldGrowth", "timberCap", "timberGrowth", "oreMin", "oreSpan",
                   "yieldField", "yieldWood", "yieldOre", "toolBonus", "toolLife", "hungerMax",
                   "sightRadius", "ticksPerStep", "restTicks", "fatigueRecovery", "stepCost",
                   "fatigueMax"}                                           # P3 S2
G2_LAW_KEYS = G2_LAW_INT_KEYS | {"growingSeasons"}
RESOURCES = ("coin", "grain", "ore", "tools", "wood")     # byte order
KEEP_RESOURCES = ("coin", "grain", "ore", "tools", "wood")  # P4 S2: keep.coin is new (spendable only)
PERSON_CAPABILITIES = ["craft", "move", "trade", "transfer", "work"]     # M3 S3
ORG_CAPABILITIES = ["trade", "transfer"]                                    # M3 S3
BODY_END_G2 = "1000000000"                               # M1 S3.5
# C3 S3: the rule bundle's research constants (public)
MATERIALS = ("grain", "ore", "tools", "wood")            # byte order; coin is no material
WORTH = {"grain": 1, "ore": 3, "tools": 7, "wood": 2}
METHODS = ("grind", "heat", "press", "soak")
PLACES = ("centre", "field", "mine", "woodlot")
MAX_EXPERIMENT_QTY, MAX_BAG_QTY, MAX_STEPS, MAX_TIMES, MAX_FLAT_STEPS = 16, 999, 8, 9, 64
MAX_KNOWN, MAX_FINDINGS, MAX_OPEN_INVENTIONS, MAX_NAME_BYTES = 64, 256, 4, 64
RE_DEF_ID = re.compile(r"d/[0-9a-f]{24}")
RE_HEX24 = re.compile(r"[0-9a-f]{24}")
TRAIT_NAMES = ("caution", "diligence", "thrift")         # M2 S3.2


def is_g2_params(params):
    """Any g2 Parameters schema selects the g2 path; only g2-params-v2 validates
    (g2-params-v1 is rejected there with stage "params": M2 S1, no M1 code path)."""
    return (isinstance(params, dict) and isinstance(params.get("schema"), str)
            and params["schema"].startswith("g2-params-"))


def g2_person_ids(params):
    """Every generated person actor id n/k/i of M1 S3.5 (params assumed valid)."""
    count = int(params["settlements"]["count"])
    npcs = int(params["npcsPerSettlement"])
    return ["n/%d/%d" % (k, i) for k in range(count) for i in range(npcs)]


def _ints(obj, keys, what):
    if not isinstance(obj, dict) or set(obj) != set(keys):
        raise GenesisError("params", "%s: field set mismatch" % what)
    for k in keys:
        if not is_int_string(obj[k]):
            raise GenesisError("params", "%s.%s is not an IntString" % (what, k))
    return {k: int(obj[k]) for k in keys}


def validate_params_g2(p):
    """M3 S2 (= M2 S2 = M1 S2 and M1 S10, plus sightRadius, ticksPerStep, restTicks >= 1,
    fatigueRecovery >= 0, and the market, keep and stepCost of M3).  Every violation
    raises GenesisError("params", ...).

    Readings where the text is silent (listed in the README): daysPerYear >= 1
    (0 is a multiple of daysPerSeason but makes season() undefined); oreSpan >= 1
    (`mod oreSpan` is undefined for 0); the genesis totals and the largest ore
    stock must be IntStrings (N x start.grain, N x start.coin, oreMin+oreSpan-1
    <= 2^63-1, N = count x npcsPerSettlement); growingSeasons ascending by value."""
    try:
        check_value(p)
    except StrictError as e:
        raise GenesisError("params", str(e))
    if not isinstance(p, dict) or set(p) != G2_KEYS:
        raise GenesisError("params", "field set mismatch")
    if p["schema"] != G2_PARAMS_SCHEMA:
        raise GenesisError("params", "unknown schema")
    mp = _ints(p["map"], G2_MAP_KEYS, "map")
    if mp["width"] < 8 or mp["height"] < 8:
        raise GenesisError("params", "width >= 8 and height >= 8 required")
    if mp["width"] * mp["height"] > MAX_CELLS:
        raise GenesisError("params", "width x height exceeds %d" % MAX_CELLS)
    if not 1 <= mp["lattice"] <= 64:
        raise GenesisError("params", "1 <= lattice <= 64 required")
    cal = _ints(p["calendar"], G2_CALENDAR_KEYS, "calendar")
    if cal["ticksPerDay"] < 1 or cal["daysPerSeason"] < 1:
        raise GenesisError("params", "ticksPerDay >= 1 and daysPerSeason >= 1 required")
    if cal["daysPerYear"] < 1 or cal["daysPerYear"] % cal["daysPerSeason"] != 0:
        raise GenesisError("params", "daysPerYear must be a positive multiple of daysPerSeason")
    seasons_per_year = cal["daysPerYear"] // cal["daysPerSeason"]
    st = _ints(p["settlements"], G2_SETTLEMENT_KEYS, "settlements")
    if st["count"] < 1 or st["radius"] < 1:
        raise GenesisError("params", "count >= 1 and radius >= 1 required")
    if st["minSpacing"] < 2 * st["radius"] + 1:
        raise GenesisError("params", "minSpacing >= 2 x radius + 1 required")
    if not is_int_string(p["npcsPerSettlement"]) or int(p["npcsPerSettlement"]) < 1:
        raise GenesisError("params", "npcsPerSettlement must be an IntString >= 1")
    n_persons = st["count"] * int(p["npcsPerSettlement"])
    if n_persons > 1000:
        raise GenesisError("params", "count x npcsPerSettlement exceeds 1000")
    start = _ints(p["start"], G2_START_KEYS, "start")
    if start["toolsEvery"] < 1:
        raise GenesisError("params", "toolsEvery >= 1 required")
    if n_persons * start["grain"] > INT64_MAX or n_persons * start["coin"] > INT64_MAX:
        raise GenesisError("params", "genesis total exceeds 2^63-1")
    laws = p["laws"]
    if not isinstance(laws, dict) or set(laws) != G2_LAW_KEYS:
        raise GenesisError("params", "laws: field set mismatch")
    lw = _ints({k: laws[k] for k in G2_LAW_INT_KEYS}, G2_LAW_INT_KEYS, "laws")
    if lw["fatigueMax"] < 1:
        raise GenesisError("params", "laws.fatigueMax >= 1 required (P3 S2)")
    if lw["toolLife"] < 1 or lw["hungerMax"] < 1:
        raise GenesisError("params", "toolLife >= 1 and hungerMax >= 1 required")
    if lw["sightRadius"] < 1 or lw["ticksPerStep"] < 1 or lw["restTicks"] < 1:
        raise GenesisError("params", "sightRadius, ticksPerStep, restTicks >= 1 required (M2 S2)")
    if lw["oreSpan"] < 1:
        raise GenesisError("params", "oreSpan >= 1 required (mod oreSpan)")
    if lw["oreMin"] + lw["oreSpan"] - 1 > INT64_MAX:
        raise GenesisError("params", "largest ore stock exceeds 2^63-1")
    gs = laws["growingSeasons"]
    if not isinstance(gs, list) or not all(is_int_string(s) for s in gs):
        raise GenesisError("params", "growingSeasons must be an array of IntString")
    values = [int(s) for s in gs]
    if any(v >= seasons_per_year for v in values):
        raise GenesisError("params", "growing season out of range")
    if any(values[i] >= values[i + 1] for i in range(len(values) - 1)):
        raise GenesisError("params", "growingSeasons must be strictly ascending")
    pr = p["principals"]
    if not isinstance(pr, dict):
        raise GenesisError("params", "principals is not an object")
    persons = set(g2_person_ids(p))
    for pid, actors in pr.items():
        if not is_id(pid):
            raise GenesisError("params", "principal key is not an Id")
        if is_reserved_principal(pid):
            raise GenesisError("params", "principal ids starting with sys/ are reserved")
        if not isinstance(actors, list) or len(actors) < 1:
            raise GenesisError("params", "principal actor list must be a non-empty array")
        if not all(isinstance(a, str) for a in actors) or len(set(actors)) != len(actors):
            raise GenesisError("params", "principal actor list has a duplicate or non-string")
        for a in actors:
            if a not in persons:
                raise GenesisError("params", "principal names no generated person actor")
    lim = p["limits"]
    if not isinstance(lim, dict) or set(lim) != G2_LIMIT_KEYS:
        raise GenesisError("params", "limits field set mismatch")
    for k in G2_LIMIT_KEYS:               # P2 S2: mindBudget >= 1 like every other limit
        if not is_int_string(lim[k]) or int(lim[k]) < 1:
            raise GenesisError("params", "limit %s must be an IntString >= 1" % k)
    # P2 S2: muse {lifespanTicks >= 1, hearRadius >= 0, 1 <= maxSpeechBytes <= 4096, maxRoutineRuns >= 1}
    mu = _ints(p["muse"], G2_MUSE_KEYS, "muse")
    if mu["lifespanTicks"] < 1 or mu["maxRoutineRuns"] < 1:
        raise GenesisError("params", "muse.lifespanTicks >= 1 and muse.maxRoutineRuns >= 1 required (P2 S2)")
    if not 1 <= mu["maxSpeechBytes"] <= MAX_SPEECH_BYTES_CAP:
        raise GenesisError("params", "1 <= muse.maxSpeechBytes <= 4096 required (P2 S2)")
    # C1 S2: contract {2 <= maxParties <= 16, 1 <= maxTerms <= 64, maxTicks >= 1, maxLivePerPrincipal >= 1}
    co = _ints(p["contract"], G2_CONTRACT_KEYS, "contract")
    if not (2 <= co["maxParties"] <= 16 and 1 <= co["maxTerms"] <= 64 and co["maxTicks"] >= 1
            and co["maxLivePerPrincipal"] >= 1):
        raise GenesisError("params", "contract limits out of range (C1 S2)")
    # C3 S2: research {0 <= lawPerMille <= 1000, 0 <= lawLossPerMille <= 1000, 1 <= maxLawQty <= maxExperimentQty,
    # 1 <= reviewTicks <= contract.maxTicks, 0 <= reviewPerStep <= contract.maxTicks}
    rs = _ints(p["research"], G2_RESEARCH_KEYS, "research")
    if not (rs["lawPerMille"] <= 1000 and rs["lawLossPerMille"] <= 1000
            and 1 <= rs["maxLawQty"] <= MAX_EXPERIMENT_QTY
            and 1 <= rs["reviewTicks"] <= co["maxTicks"] and rs["reviewPerStep"] <= co["maxTicks"]):
        raise GenesisError("params", "research values out of range (C3 S2)")
    # M3 S2: market, keep, laws.stepCost (IntString >= 0 by the laws rule above)
    mk = p["market"]
    if not isinstance(mk, dict) or set(mk) != G2_MARKET_KEYS:
        raise GenesisError("params", "market: field set mismatch")
    for k in ("coin", "priceMin", "priceMax", "bidPerMille", "maxTradeQty"):
        if not is_int_string(mk[k]):
            raise GenesisError("params", "market.%s is not an IntString" % k)
    stock = _ints(mk["stock"], TRADE_RESOURCES, "market.stock")
    target = _ints(mk["target"], TRADE_RESOURCES, "market.target")
    price = _ints(mk["price"], TRADE_RESOURCES, "market.price")
    keep = _ints(p["keep"], KEEP_RESOURCES, "keep")                        # P4 S2: keep.coin >= 0
    pmin, pmax = int(mk["priceMin"]), int(mk["priceMax"])
    if any(target[r] < 1 for r in TRADE_RESOURCES):
        raise GenesisError("params", "market.target >= 1 required")
    if not (1 <= pmin and all(pmin <= price[r] <= pmax for r in TRADE_RESOURCES)):
        raise GenesisError("params", "1 <= priceMin <= price <= priceMax required")
    if not 1 <= int(mk["bidPerMille"]) <= 1000 or int(mk["maxTradeQty"]) < 1:
        raise GenesisError("params", "1 <= bidPerMille <= 1000 and maxTradeQty >= 1 required")
    del keep
    # genesis total per resource, settlement stock and coin included, within IntString
    count, npcs = st["count"], int(p["npcsPerSettlement"])
    with_tool = sum(1 for i in range(npcs) if i % start["toolsEvery"] == 0)
    totals = {"coin": n_persons * start["coin"] + count * int(mk["coin"]),
              "grain": n_persons * start["grain"] + count * stock["grain"],
              "ore": count * stock["ore"], "wood": count * stock["wood"],
              "tools": count * (with_tool + stock["tools"])}
    if any(v > INT64_MAX for v in totals.values()):
        raise GenesisError("params", "a genesis total exceeds 2^63-1 (M3 S2)")
    # M4 S2: population, tax, rumour; all IntString; three day counts >= 1; death and migration
    # per mille <= 1000; start <= max; cellsPerDay 0 switches rumours off
    pop = _ints(p["population"], G2_POPULATION_KEYS, "population")
    if pop["birthEveryDays"] < 1 or pop["starveDays"] < 1 or pop["migrateDays"] < 1:
        raise GenesisError("params", "birthEveryDays, starveDays, migrateDays >= 1 required (M4 S2)")
    if pop["deathPerMille"] > 1000 or pop["migratePerMille"] > 1000:
        raise GenesisError("params", "deathPerMille, migratePerMille <= 1000 required (M4 S2)")
    if pop["start"] > pop["max"]:
        raise GenesisError("params", "population.start <= population.max required (M4 S2)")
    # M5 S2: tax {head, wealthPerMille}, head >= 0, 0 <= wealthPerMille <= 1000
    tax = _ints(p["tax"], G2_TAX_KEYS, "tax")
    if tax["wealthPerMille"] > 1000:
        raise GenesisError("params", "tax.wealthPerMille <= 1000 required (M5 S2)")
    _ints(p["rumour"], G2_RUMOUR_KEYS, "rumour")
    if count * pop["max"] * pop["workPerMille"] > INT64_MAX:
        raise GenesisError("params", "count x max x workPerMille exceeds 2^63-1 (M5 S2)")
    if count * pop["max"] * max(pop["grainPerMille"], pop["birthPerMille"], 1000) > INT64_MAX:
        raise GenesisError("params", "count x max x max(grainPerMille, birthPerMille, 1000) exceeds "
                                     "2^63-1 (M4 S2)")


# --------------------------------------------------------------------------
# M1 S3.1 terrain, S3.3 settlement placement (pure functions of seed + params)
# --------------------------------------------------------------------------

TERRAIN_CHAR = {"water": "w", "plains": "p", "forest": "f", "hills": "h", "mountain": "m"}
PASSABLE_TERRAIN = ("plains", "forest", "hills")
SITE_KIND = {"plains": "field", "forest": "woodlot", "hills": "mine"}
SITE_RESOURCE = {"field": "grain", "woodlot": "wood", "mine": "ore"}
SITE_YIELD = {"field": "yieldField", "woodlot": "yieldWood", "mine": "yieldOre"}


def cell_key(x, y):
    return "%d,%d" % (x, y)


def g2_draw64(seed, stream, entity):
    return draw64(seed, GEN2_DIGEST, stream, entity, "0", "0")


def g2_lattice(seed, params):
    """E[i][j], M[i][j] for 0 <= i < nx, 0 <= j < ny (M1 S3.1)."""
    w, h = int(params["map"]["width"]), int(params["map"]["height"])
    L = int(params["map"]["lattice"])
    nx, ny = (w - 1) // L + 2, (h - 1) // L + 2
    E = [[g2_draw64(seed, "elev", "%d,%d" % (i, j)) % 1000 for j in range(ny)] for i in range(nx)]
    M = [[g2_draw64(seed, "moist", "%d,%d" % (i, j)) % 1000 for j in range(ny)] for i in range(nx)]
    return E, M


def bilinear(V, x, y, L):
    i, j, fx, fy = x // L, y // L, x % L, y % L
    return ((L - fx) * (L - fy) * V[i][j] + fx * (L - fy) * V[i + 1][j]
            + (L - fx) * fy * V[i][j + 1] + fx * fy * V[i + 1][j + 1]) // (L * L)


def terrain_of(e, m):
    if e < 250:
        return "water"
    if e >= 800:
        return "mountain"
    if e >= 650:
        return "hills"
    return "forest" if m >= 550 else "plains"


def g2_terrain(seed, params):
    """{(x, y): terrain name} for every cell."""
    w, h = int(params["map"]["width"]), int(params["map"]["height"])
    L = int(params["map"]["lattice"])
    E, M = g2_lattice(seed, params)
    return {(x, y): terrain_of(bilinear(E, x, y, L), bilinear(M, x, y, L))
            for y in range(h) for x in range(w)}


def g2_settlements(seed, params, terrain):
    """Settlement centres in settlement-number order (M1 S3.3); GenesisError
    ("settlements") when fewer than `count` can be placed."""
    w, h = int(params["map"]["width"]), int(params["map"]["height"])
    count = int(params["settlements"]["count"])
    r = int(params["settlements"]["radius"])
    spacing = int(params["settlements"]["minSpacing"])
    candidates = [(x, y) for (x, y), t in terrain.items()
                  if t == "plains" and r <= x < w - r and r <= y < h - r]
    candidates.sort(key=lambda c: (g2_draw64(seed, "settle", cell_key(*c)), c1(cell_key(*c))))
    chosen = []
    for c in candidates:
        if all(max(abs(c[0] - o[0]), abs(c[1] - o[1])) >= spacing for o in chosen):
            chosen.append(c)
            if len(chosen) == count:
                return chosen
    raise GenesisError("settlements", "only %d of %d settlements can be placed"
                       % (len(chosen), count))


def ceil_div(a, b):
    """ceil(a / b) for a > 0, b > 0 (C3 S4: never used with a <= 0)."""
    return (a + b - 1) // b


def worth(bag):
    """C3 S3: worth(B) = sum of worth(r) x B[r] (IntString or int values)."""
    return sum(WORTH[r] * int(q) for r, q in bag.items())


def g2_laws(seed, research):
    """C3 S4.2: the law rows {(m, k): row} of a world, methods and places in byte order.  research holds the
    Parameters' research values as ints."""
    d = lambda stream, entity: g2_draw64(seed, stream, entity)          # noqa: E731
    out = {}
    for m in METHODS:
        for k in PLACES:
            e = m + "," + k
            if d("law", e) % 1000 >= research["lawPerMille"]:                        # 1
                continue
            o = sorted(MATERIALS, key=lambda r: (d("law-out", e + "," + r), r.encode("utf-8")))[0]   # 2
            oq = 1 + d("law-oq", e) % 2                                              # 3
            loss = d("law-loss", e) % (research["lawLossPerMille"] + 1)              # 4
            cand = sorted((r for r in ("grain", "ore", "wood") if r != o),
                          key=lambda r: (d("law-in", e + "," + r), r.encode("utf-8")))   # 5
            c = 1 + d("law-n", e) % 2
            while True:                                                              # 6
                W = ceil_div(WORTH[o] * oq * (1000 + loss), 1000)
                if c == 1:
                    inputs = {cand[0]: ceil_div(W, WORTH[cand[0]])}
                else:
                    r1, r2 = cand[0], cand[1]
                    share = ceil_div(W * (1 + d("law-split", e) % 3), 4)
                    q1 = max(1, ceil_div(share, WORTH[r1]))
                    rem = W - q1 * WORTH[r1]
                    q2 = 1 if rem <= 0 else max(1, ceil_div(rem, WORTH[r2]))
                    inputs = {r1: q1, r2: q2}
                if all(q <= research["maxLawQty"] for q in inputs.values()) or oq == 1:
                    break
                oq -= 1
            if any(q > research["maxLawQty"] for q in inputs.values()):              # 7
                continue
            min_grade = 0 if k == "centre" else d("law-grade", e) % 10               # 8
            out[m, k] = {"method": m, "place": k, "inputs": {r: istr(q) for r, q in inputs.items()},
                         "outputs": {o: istr(oq)}, "minGrade": istr(min_grade)}
    return out


class Calendar:
    """M1 S4.  All arithmetic on Python integers."""

    def __init__(self, params):
        cal = params["calendar"]
        self.ticks_per_day = int(cal["ticksPerDay"])
        self.days_per_year = int(cal["daysPerYear"])
        self.days_per_season = int(cal["daysPerSeason"])
        self.growing = frozenset(int(s) for s in params["laws"]["growingSeasons"])
        self.growing_per_year = len(self.growing) * self.days_per_season

    def day(self, T):
        return T // self.ticks_per_day

    def season(self, d):
        return (d % self.days_per_year) // self.days_per_season

    def year(self, d):
        return d // self.days_per_year

    def is_day_start(self, T):
        return T >= 1 and T % self.ticks_per_day == 0

    def _growing_below(self, n):
        """Number of growing days d with 0 <= d < n (n >= 0), by the year cycle."""
        full, rest = divmod(n, self.days_per_year)
        out = full * self.growing_per_year
        for s in self.growing:
            lo = s * self.days_per_season
            out += max(0, min(rest, lo + self.days_per_season) - lo)
        return out

    def growing_days(self, a, b):
        """G(a, b): days d with a < d <= b whose season is a growing season."""
        if a > b:
            raise ValueError("G(a, b) needs a <= b")
        return self._growing_below(b + 1) - self._growing_below(a + 1)


# --------------------------------------------------------------------------
# Tables, S5 hash tree, S8.0 change items
# --------------------------------------------------------------------------

STATE_TABLES = ("actor", "balance", "body", "cell")
CONTROL_TABLES = ("authority", "clock", "counters", "decision",
                  "inbox", "job", "order", "principal", "rules")
# M2 S3.5 + M3 S3 + M4 S3 + P2 S9: the table sets of generator g2 version 6 (M5 adds none;
# Phase 2 M1 adds the control tables muse and exp)
STATE_TABLES_G2 = ("actor", "balance", "body", "cell", "law", "ledger", "market", "npc", "population",
                   "settlement", "site", "vital")                 # C3 S4.5: law
CONTROL_TABLES_G2 = ("authority", "belief", "board", "clock", "contract", "counters", "decision", "def", "exp",
                     "finding", "inbox", "invention", "job", "know", "mind", "muse", "order", "org", "principal",
                     "proposal", "rules")     # C1 S3.3: contract; C2 S4.5: org, proposal; C3 S4.5: def, finding,
                                              # invention, know


class Tables:
    """One hash domain: {table: {C1(key) bytes: (key, row)}}.

    Rows are treated as immutable values: every update stores a new dict.  The hash of
    each table (S5) is cached until the table's next put (a cache only: domain_root gives
    the same root with or without it; the selfcheck recomputes every root from scratch).
    """

    def __init__(self, names):
        self.t = {n: {} for n in names}
        self._hashes = {}

    def get(self, table, key):
        e = self.t[table].get(c1(key))
        return e[1] if e is not None else None

    def put(self, table, key, row):
        c1(row)  # domain check before storing
        self.t[table][c1(key)] = (key, row)
        self._hashes.pop(table, None)

    def delete(self, table, key):
        self.t[table].pop(c1(key), None)
        self._hashes.pop(table, None)

    def rows(self, table):
        """(key, row) pairs in C1(key) byte order."""
        return [self.t[table][kb] for kb in sorted(self.t[table])]

    def copy(self):
        other = Tables(())
        other.t = {n: dict(rows) for n, rows in self.t.items()}
        other._hashes = dict(self._hashes)
        return other


def bucket_index(table, key):
    return H("bucket", table, key)[:2]


def table_hash(table, rows):
    """rows: {C1(key) bytes: (key, row)}; result independent of dict order."""
    buckets = {}
    for kb, (key, row) in rows.items():
        buckets.setdefault(bucket_index(table, key), []).append(
            (kb, key, row_hash(table, key, row)))
    bucket_hashes = []
    for i in range(256):
        b = "%02x" % i
        members = sorted(buckets.get(b, []), key=lambda m: m[0])
        bucket_hashes.append(
            H("bucket-v1", table, b, [[key, rh] for _, key, rh in members]))
    return H("table-v1", table, bucket_hashes)


def domain_root(domain, tables):
    cache = getattr(tables, "_hashes", None)
    pairs = []
    for name in sorted(tables.t):
        h = cache.get(name) if cache is not None else None
        if h is None:
            h = table_hash(name, tables.t[name])
            if cache is not None:
                cache[name] = h
        pairs.append([name, h])
    return H("root-v1", domain, pairs)


def change_items(before, after):
    """S8.0 change items {table, key, before, after} between two snapshots of one
    domain: sorted by (table bytes, C1(key) bytes), one item per row (the first
    before and the final after), rows whose before and after are equal (as C1
    bytes, absent == absent) omitted.  before is the full row before the change,
    or null when there was no row; after is the row after it, or null."""
    out = []
    for name in sorted(after.t):
        b_rows = before.t[name]
        a_rows = after.t[name]
        for kb in sorted(set(b_rows) | set(a_rows)):
            b = b_rows.get(kb)
            a = a_rows.get(kb)
            b_row = b[1] if b is not None else None
            a_row = a[1] if a is not None else None
            if b_row is None and a_row is None:
                continue
            if b_row is not None and a_row is not None and c1(b_row) == c1(a_row):
                continue
            key = (a if a is not None else b)[0]
            out.append({"table": name, "key": key, "before": b_row, "after": a_row})
    return out


# --------------------------------------------------------------------------
# S6 envelopes, cost
# --------------------------------------------------------------------------

def stage_cost(plan, i):
    n = len(plan)
    c = 1 + len(plan[i]["ops"]) + (1 if i < n - 1 else 0)
    if i == 0:
        c += sum(len(st["ops"]) for st in plan) + n
    return c


def root_cost(plan):
    return sum(stage_cost(plan, i) for i in range(len(plan)))


def _exact(obj, keys, what):
    if not isinstance(obj, dict) or set(obj) != set(keys):
        raise DeclError("%s: field set mismatch" % what)


B64_FORM = re.compile(r"(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?")
ATTENTION_KEYS = ("contract", "daily", "heard", "hungerWake", "orderDone", "orderFailed", "org",
                  "research", "routineStopped")                           # P2 S4.1, C1 S7, C2 S7, C3 S9
ATTENTION_LEVELS = ("low", "notify", "wake")
ROUTINE_KEYS = ("plan", "maxRuns", "untilTick", "stopIfHungerAtLeast", "everyTicks",
                "stopAfterFailures")                                                          # P3 S5.1
DEFAULT_ATTENTION = {"contract": "notify", "daily": "low", "heard": "notify", "hungerWake": "3",
                     "orderDone": "notify", "orderFailed": "wake", "org": "notify", "research": "notify",
                     "routineStopped": "wake"}


def decode_b64_canonical(text):
    """P2 S6: RFC 4648 S4 Base64 (the standard alphabet, "=" padding, no whitespace or other
    character) whose decoded bytes re-encode to the very same string (so the padding bits are
    zero and the padding is exactly what the length needs).  Returns the bytes or None."""
    if not isinstance(text, str) or B64_FORM.fullmatch(text) is None:
        return None
    data = base64.b64decode(text.encode("ascii"), validate=True)
    if base64.b64encode(data).decode("ascii") != text:
        return None
    return data


def is_well_formed_utf8(data):
    """P2 S6: well-formed UTF-8 by the Unicode table of well-formed byte sequences: no overlong
    form (C0, C1, E0 80..9F, F0 80..8F), no surrogate (ED A0..BF), nothing above U+10FFFF
    (F4 90..BF, F5..FF), no stray continuation byte and no truncated sequence."""
    i, n = 0, len(data)
    while i < n:
        b = data[i]
        if b <= 0x7F:
            i += 1
            continue
        if 0xC2 <= b <= 0xDF:
            need, lo, hi = 1, 0x80, 0xBF
        elif b == 0xE0:
            need, lo, hi = 2, 0xA0, 0xBF
        elif 0xE1 <= b <= 0xEC or 0xEE <= b <= 0xEF:
            need, lo, hi = 2, 0x80, 0xBF
        elif b == 0xED:
            need, lo, hi = 2, 0x80, 0x9F
        elif b == 0xF0:
            need, lo, hi = 3, 0x90, 0xBF
        elif 0xF1 <= b <= 0xF3:
            need, lo, hi = 3, 0x80, 0xBF
        elif b == 0xF4:
            need, lo, hi = 3, 0x80, 0x8F
        else:
            return False                      # 80..C1 and F5..FF never start a sequence
        if i + need >= n:
            return False                      # truncated
        if not lo <= data[i + 1] <= hi:
            return False
        for k in range(2, need + 1):
            if not 0x80 <= data[i + k] <= 0xBF:
                return False
        i += need + 1
    return True


def check_bag(bag, cap, what):
    """C3 S3: a bag is a non-empty object material -> IntString in 1..cap (cap maxExperimentQty for an experiment,
    maxBagQty for a definition)."""
    if not isinstance(bag, dict) or len(bag) < 1:
        raise DeclError("%s: a bag must be a non-empty object" % what)
    for r, q in bag.items():
        if r not in MATERIALS:
            raise DeclError("%s: %s is not a material" % (what, r))
        if not is_int_string(q) or not 1 <= int(q) <= cap:
            raise DeclError("%s: %s must be an IntString in 1..%d" % (what, r, cap))


def is_def_id(v):
    """C3 S6: DefId is "d/" followed by 24 lowercase hex digits."""
    return isinstance(v, str) and RE_DEF_ID.fullmatch(v) is not None


def check_op(op, family="r2", max_trade=None, max_speech=None):
    """family is the rule-bundle family of the world: "r2" knows MOVE and TRANSFER,
    "r14" adds WORK and CRAFT (M1 S6), SELL and BUY (M3 S5; max_trade is the Parameters'
    market.maxTradeQty), SAY (P2 S6; max_speech is muse.maxSpeechBytes) and ASSAY, EXPERIMENT, APPLY (C3 S6)."""
    if not isinstance(op, dict) or not isinstance(op.get("kind"), str):
        raise DeclError("op: not an object with kind")
    if family == "r14" and op["kind"] in ("SELL", "BUY"):
        _exact(op, ("kind", "resource", "qty"), op["kind"])
        if not (isinstance(op["resource"], str) and op["resource"] in TRADE_RESOURCES):
            raise DeclError("%s: resource must be grain, ore, tools or wood" % op["kind"])
        if not is_int_string(op["qty"]) or not 1 <= int(op["qty"]) <= max_trade:
            raise DeclError("%s: qty must be an IntString in 1..maxTradeQty" % op["kind"])
    elif family == "r14" and op["kind"] == "WORK":
        _exact(op, ("kind", "site"), "WORK")
        if not is_site_key(op["site"]):
            raise DeclError("WORK: site must be \"x,y\" with decimal IntStrings")
    elif family == "r14" and op["kind"] == "CRAFT":
        _exact(op, ("kind", "recipe"), "CRAFT")
        if op["recipe"] != "tools":
            raise DeclError("CRAFT: unknown recipe")
    elif family == "r14" and op["kind"] == "ASSAY":                              # C3 S6
        _exact(op, ("kind",), "ASSAY")
    elif family == "r14" and op["kind"] == "EXPERIMENT":
        _exact(op, ("kind", "method", "inputs"), "EXPERIMENT")
        if not (isinstance(op["method"], str) and op["method"] in METHODS):
            raise DeclError("EXPERIMENT: unknown method")
        check_bag(op["inputs"], MAX_EXPERIMENT_QTY, "EXPERIMENT inputs")
    elif family == "r14" and op["kind"] == "APPLY":
        _exact(op, ("kind", "def"), "APPLY")
        if not is_def_id(op["def"]):
            raise DeclError("APPLY: def must be a DefId")
    elif family == "r14" and op["kind"] == "SAY":
        _exact(op, ("kind", "textB64"), "SAY")
        data = decode_b64_canonical(op["textB64"])
        if data is None:
            raise DeclError("SAY: textB64 is not canonical RFC 4648 Base64")
        if not 1 <= len(data) <= max_speech:
            raise DeclError("SAY: the text must be 1..maxSpeechBytes bytes")
        if not is_well_formed_utf8(data):
            raise DeclError("SAY: the text is not well-formed UTF-8")
    elif op["kind"] == "MOVE":
        _exact(op, ("kind", "toX", "toY"), "MOVE")
        if not (is_signed_int_string(op["toX"]) and is_signed_int_string(op["toY"])):
            raise DeclError("MOVE: coordinates must be SignedIntString")
    elif op["kind"] == "TRANSFER":
        _exact(op, ("kind", "to", "resource", "qty"), "TRANSFER")
        if not (is_id(op["to"]) and is_id(op["resource"])):
            raise DeclError("TRANSFER: to/resource must be Id")
        if not is_int_string(op["qty"]) or int(op["qty"]) < 1:
            raise DeclError("TRANSFER: qty must be an IntString >= 1")
    else:
        raise DeclError("op: unknown kind")


def check_plan(plan, limits, family, max_trade, max_speech, what, step=None):
    """S6.4 step 1 for a plan (a command's, or a routine's: P2 S7 checks it the same way).  For
    the r14 family step is laws.ticksPerStep: P3 S3.4 adds at most one body op per stage and, after
    a stage holding a MOVE, after >= ticksPerStep (the detail names the stage)."""
    if not isinstance(plan, list):
        raise DeclError("%s: plan must be an array" % what)
    n = len(plan)
    if not 1 <= n <= int(limits["maxStages"]):
        raise DeclError("%s: stage count out of range" % what)
    span = 0
    for i, st in enumerate(plan):
        _exact(st, ("after", "ops"), "stage")
        if not is_int_string(st["after"]):
            raise DeclError("stage: after must be IntString")
        after = int(st["after"])
        if i == 0 and st["after"] != "0":
            raise DeclError("stage 0: after must be \"0\"")
        if i >= 1 and after < 1:
            raise DeclError("stage: after must be >= 1")
        span += after
        ops = st["ops"]
        if not isinstance(ops, list):
            raise DeclError("stage: ops must be an array")
        if not 1 <= len(ops) <= int(limits["maxOpsPerStage"]):
            raise DeclError("stage: op count out of range")
        for op in ops:
            check_op(op, family, max_trade, max_speech)
        if step is not None:                                                  # P3 S3.4
            if sum(1 for op in ops if op["kind"] in BODY_OPS) > 1:
                raise DeclError("%s: stage %d holds more than one body op (MOVE, WORK, CRAFT, ASSAY, EXPERIMENT, "
                                "APPLY)" % (what, i))
            if i >= 1 and any(op["kind"] == "MOVE" for op in plan[i - 1]["ops"]) and after < step:
                raise DeclError("%s: stage %d follows a MOVE with after < ticksPerStep" % (what, i))
    if span > int(limits["maxSpanTicks"]):
        raise DeclError("%s: span exceeds maxSpanTicks" % what)
    if root_cost(plan) > int(limits["rootBudget"]):
        raise DeclError("%s: rootCost exceeds rootBudget" % what)
    if stage_cost(plan, 0) > int(limits["tickBudget"]):
        raise DeclError("%s: cost(0) exceeds tickBudget" % what)


def check_attention(att):
    """P2 S4.1 / S7 with C1 S7, C2 S7, C3 S9: all nine fields; levels low / notify / wake, hungerWake an IntString
    >= 1."""
    _exact(att, ATTENTION_KEYS, "attention")
    for k in ATTENTION_KEYS:
        if k == "hungerWake":
            if not is_int_string(att[k]) or int(att[k]) < 1:
                raise DeclError("attention: hungerWake must be an IntString >= 1")
        elif not (isinstance(att[k], str) and att[k] in ATTENTION_LEVELS):
            raise DeclError("attention: %s must be low, notify or wake" % k)


CONTRACT_SCHEMAS = {"contract-v1": "contract", "accept-v1": "accept", "fulfil-v1": "fulfil",
                    "revoke-v1": "revoke", "withdraw-v1": "withdraw"}           # C1 S4
TERM_KEYS = {"deposit": ("kind", "party", "resource", "qty"),
             "deliver": ("kind", "party", "resource", "qty", "within"),
             "pay": ("kind", "to", "resource", "qty", "after", "onDelivery", "onBreach"),
             "grant": ("kind", "from", "to", "ops", "after", "until"),
             "teach": ("kind", "from", "to", "def", "after", "spec")}                 # C3 S10


def check_contract_body(parties, accept_by, terms, proposer, cl, E):
    """C1 S4.2 structure of a contract's body (parties, acceptBy, terms) with its proposer: contract-v1's actor,
    or the organisation of an org offer (C2 S5.3)."""
    def int_in(v, lo, hi, what):
        if not is_int_string(v) or not lo <= int(v) <= hi:
            raise DeclError("%s must be an IntString in %d..%d" % (what, lo, hi))
    if not (isinstance(parties, list) and all(is_id(x) for x in parties)):
        raise DeclError("contract-v1: parties must be an array of Id")
    if not 2 <= len(parties) <= cl["maxParties"] or len(set(parties)) != len(parties):
        raise DeclError("contract-v1: 2 <= |parties| <= maxParties, no duplicate")
    if proposer not in parties:
        raise DeclError("contract-v1: the proposer must be a party")
    int_in(accept_by, E, E + cl["maxTicks"], "contract-v1: acceptBy")
    if not isinstance(terms, list) or not 1 <= len(terms) <= cl["maxTerms"]:
        raise DeclError("contract-v1: 1 <= |terms| <= maxTerms")
    for i, t in enumerate(terms):
        if not isinstance(t, dict) or t.get("kind") not in TERM_KEYS:
            raise DeclError("term %d: unknown kind" % i)
        _exact(t, TERM_KEYS[t["kind"]], "term %d" % i)
        for f in ("party", "to", "from"):
            if f in t and (not isinstance(t[f], str) or t[f] not in parties):
                raise DeclError("term %d: %s must be a party" % (i, f))
        if "resource" in t and not (isinstance(t["resource"], str) and t["resource"] in RESOURCES):
            raise DeclError("term %d: unknown resource" % i)
        if "qty" in t:
            int_in(t["qty"], 1, INT64_MAX, "term %d: qty" % i)
        if t["kind"] == "deliver":
            int_in(t["within"], 1, cl["maxTicks"], "term %d: within" % i)
        elif t["kind"] == "pay":
            int_in(t["after"], 0, cl["maxTicks"], "term %d: after" % i)
        elif t["kind"] == "grant":
            if t["from"] == t["to"]:
                raise DeclError("term %d: grant from == to" % i)
            ops = t["ops"]
            if not (isinstance(ops, list) and 1 <= len(ops)
                    and all(isinstance(o, str) and o in ("cancel", "command", "work") for o in ops)
                    and all(ops[k].encode("utf-8") < ops[k + 1].encode("utf-8") for k in range(len(ops) - 1))):
                raise DeclError("term %d: ops must be a non-empty byte-ordered subset of [cancel, command, work]"
                                % i)
            int_in(t["after"], 0, cl["maxTicks"], "term %d: after" % i)
            int_in(t["until"], 0, cl["maxTicks"], "term %d: until" % i)
            if not int(t["after"]) < int(t["until"]):
                raise DeclError("term %d: after < until required" % i)
        elif t["kind"] == "teach":                                     # C3 S10
            if t["from"] == t["to"]:
                raise DeclError("term %d: teach from == to" % i)
            if not is_def_id(t["def"]):
                raise DeclError("term %d: def must be a DefId" % i)
            int_in(t["after"], 0, cl["maxTicks"], "term %d: after" % i)
            if t["spec"] is not None:
                _exact(t["spec"], ("place", "inputs", "outputs"), "term %d: spec" % i)
                if not (isinstance(t["spec"]["place"], str) and t["spec"]["place"] in PLACES):
                    raise DeclError("term %d: spec.place must be a place kind" % i)
                check_bag(t["spec"]["inputs"], MAX_BAG_QTY, "term %d: spec.inputs" % i)
                check_bag(t["spec"]["outputs"], MAX_BAG_QTY, "term %d: spec.outputs" % i)
    for i, t in enumerate(terms):
        if t["kind"] != "pay":
            continue
        for f in ("onDelivery", "onBreach"):                       # C1b S3.1: onBreach like onDelivery
            od = t[f]
            if od is not None and not (is_int_string(od) and int(od) < len(terms)
                                       and terms[int(od)]["kind"] == "deliver"):
                raise DeclError("terms[%d]: %s must name a deliver term" % (i, f))
        if t["onDelivery"] is not None and t["onBreach"] is not None:
            raise DeclError("terms[%d]: onDelivery and onBreach cannot both be set" % i)
        if (t["onDelivery"] is not None or t["onBreach"] is not None) and t["after"] != "0":
            raise DeclError("terms[%d]: onDelivery / onBreach require after 0" % i)
    for r in RESOURCES:                      # the conservation of every resource
        dep = sum(int(t["qty"]) for t in terms if t["kind"] == "deposit" and t["resource"] == r)
        dlv = sum(int(t["qty"]) for t in terms if t["kind"] == "deliver" and t["resource"] == r)
        pay = sum(int(t["qty"]) for t in terms if t["kind"] == "pay" and t["resource"] == r)
        pay0 = sum(int(t["qty"]) for t in terms if t["kind"] == "pay" and t["resource"] == r
                   and t["onDelivery"] is None and t["onBreach"] is None)          # C1b S3.1
        if pay > dep + dlv:
            raise DeclError("conservation: %s pays %d > deposits %d + delivers %d" % (r, pay, dep, dlv))
        if pay0 > dep:
            raise DeclError("conservation: %s unconditional pays %d > deposits %d" % (r, pay0, dep))
    return "contract"


def check_charter(ch, cl, what):
    """C2 S5.2: {decision head | majority, 1 <= votingTicks <= maxTicks}."""
    _exact(ch, ("decision", "votingTicks"), what)
    if not (isinstance(ch["decision"], str) and ch["decision"] in ("head", "majority")):
        raise DeclError("%s: decision must be head or majority" % what)
    if not is_int_string(ch["votingTicks"]) or not 1 <= int(ch["votingTicks"]) <= cl["maxTicks"]:
        raise DeclError("%s: votingTicks must be an IntString in 1..maxTicks" % what)


ORG_SCHEMAS = {"org-found-v1": "org-found", "org-propose-v1": "org-propose", "org-vote-v1": "org-vote",
               "org-join-v1": "org-join", "org-leave-v1": "org-leave", "org-decline-v1": "org-decline"}   # C2 S5
ACTION_KEYS = {"pay": ("kind", "to", "resource", "qty"), "admit": ("kind", "actor"), "expel": ("kind", "actor"),
               "wage": ("kind", "to", "resource", "qty", "everyTicks", "untilTick"), "stopWage": ("kind", "wageId"),
               "charter": ("kind", "decision", "votingTicks"), "head": ("kind", "actor"), "dissolve": ("kind",),
               "offer": ("kind", "contract"), "accept": ("kind", "contract"),
               "fulfil": ("kind", "contract", "term"), "withdraw": ("kind", "contract")}


def check_org_envelope(payload, schema, cl, E):
    """C2 S5.2 - S5.7 structure (S6.4 step 1)."""
    def int_in(v, lo, hi, what):
        if not is_int_string(v) or not lo <= int(v) <= hi:
            raise DeclError("%s must be an IntString in %d..%d" % (what, lo, hi))
    if schema == "org-found-v1":
        _exact(payload, ("schema", "key", "actor", "nameB64", "charter"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"])):
            raise DeclError("org-found-v1: key/actor must be Id")
        name = decode_b64_canonical(payload["nameB64"])
        if name is None or not is_well_formed_utf8(name) or not 1 <= len(name) <= ORG_MAX_NAME_BYTES:
            raise DeclError("org-found-v1: nameB64 must be canonical Base64 of 1..64 bytes of UTF-8")
        check_charter(payload["charter"], cl, "org-found-v1: charter")
    elif schema == "org-propose-v1":
        _exact(payload, ("schema", "key", "actor", "org", "action"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"]) and is_id(payload["org"])):
            raise DeclError("org-propose-v1: key/actor/org must be Id")
        a = payload["action"]
        if not isinstance(a, dict) or a.get("kind") not in ACTION_KEYS:
            raise DeclError("action: unknown kind")
        _exact(a, ACTION_KEYS[a["kind"]], "action " + a["kind"])
        for f in ("to", "actor", "contract"):
            if f in a and a["kind"] != "offer" and not is_id(a[f]):
                raise DeclError("action: %s must be Id" % f)
        if "resource" in a and not (isinstance(a["resource"], str) and a["resource"] in RESOURCES):
            raise DeclError("action: unknown resource")
        if "qty" in a:
            int_in(a["qty"], 1, INT64_MAX, "action: qty")
        if a["kind"] == "wage":
            int_in(a["everyTicks"], 1, cl["maxTicks"], "action: everyTicks")
            int_in(a["untilTick"], E, E + cl["maxTicks"], "action: untilTick")
        elif a["kind"] == "stopWage":
            int_in(a["wageId"], 0, INT64_MAX, "action: wageId")
        elif a["kind"] == "charter":
            check_charter({"decision": a["decision"], "votingTicks": a["votingTicks"]}, cl, "action charter")
        elif a["kind"] == "fulfil":
            int_in(a["term"], 0, INT64_MAX, "action: term")
        elif a["kind"] == "offer":
            b = a["contract"]
            _exact(b, ("parties", "acceptBy", "terms"), "action offer: contract")
            parties = b["parties"]
            if not (isinstance(parties, list) and all(is_id(x) for x in parties)):
                raise DeclError("action offer: parties must be an array of Id")
            check_contract_body(parties, b["acceptBy"], b["terms"], payload["org"], cl, E)
    elif schema == "org-vote-v1":
        _exact(payload, ("schema", "key", "actor", "proposal", "vote"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"]) and is_id(payload["proposal"])):
            raise DeclError("org-vote-v1: key/actor/proposal must be Id")
        if not (isinstance(payload["vote"], str) and payload["vote"] in ("yes", "no")):
            raise DeclError("org-vote-v1: vote must be yes or no")
    else:
        _exact(payload, ("schema", "key", "actor", "org"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"]) and is_id(payload["org"])):
            raise DeclError("%s: key/actor/org must be Id" % schema)
    return ORG_SCHEMAS[schema]


RESEARCH_SCHEMAS = {"invent-v1": "invent", "forget-v1": "forget"}                 # C3 S8.1, S8.4


def check_research_envelope(payload, schema):
    """C3 S8.1 / S8.4 structure (S6.4 step 1)."""
    if schema == "invent-v1":
        _exact(payload, ("schema", "key", "actor", "nameB64", "place", "inputs", "outputs", "steps"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"])):
            raise DeclError("invent-v1: key/actor must be Id")
        name = decode_b64_canonical(payload["nameB64"])
        if name is None or not is_well_formed_utf8(name) or not 1 <= len(name) <= MAX_NAME_BYTES:
            raise DeclError("invent-v1: nameB64 must be canonical Base64 of 1..64 bytes of UTF-8")
        if not (isinstance(payload["place"], str) and payload["place"] in PLACES):
            raise DeclError("invent-v1: place must be a place kind")
        check_bag(payload["inputs"], MAX_BAG_QTY, "invent-v1 inputs")
        check_bag(payload["outputs"], MAX_BAG_QTY, "invent-v1 outputs")
        steps = payload["steps"]
        if not isinstance(steps, list) or not 1 <= len(steps) <= MAX_STEPS:
            raise DeclError("invent-v1: 1 <= |steps| <= maxSteps")
        for i, st in enumerate(steps):
            if not isinstance(st, dict) or st.get("kind") not in ("method", "use"):
                raise DeclError("steps[%d]: unknown kind" % i)
            if st["kind"] == "method":
                _exact(st, ("kind", "method", "inputs", "outputs"), "steps[%d]" % i)
                if not (isinstance(st["method"], str) and st["method"] in METHODS):
                    raise DeclError("steps[%d]: unknown method" % i)
                check_bag(st["inputs"], MAX_BAG_QTY, "steps[%d] inputs" % i)
                check_bag(st["outputs"], MAX_BAG_QTY, "steps[%d] outputs" % i)
            else:
                _exact(st, ("kind", "def", "times"), "steps[%d]" % i)
                if not is_def_id(st["def"]):
                    raise DeclError("steps[%d]: def must be a DefId" % i)
                if not is_int_string(st["times"]) or not 1 <= int(st["times"]) <= MAX_TIMES:
                    raise DeclError("steps[%d]: times must be an IntString in 1..maxTimes" % i)
    else:
        _exact(payload, ("schema", "key", "actor", "def", "finding"), schema)
        if not (is_id(payload["key"]) and is_id(payload["actor"])):
            raise DeclError("forget-v1: key/actor must be Id")
        if (payload["def"] is None) == (payload["finding"] is None):
            raise DeclError("forget-v1: exactly one of def and finding must be set")
        if payload["def"] is not None and not is_def_id(payload["def"]):
            raise DeclError("forget-v1: def must be a DefId")
        if payload["finding"] is not None and not (isinstance(payload["finding"], str)
                                                   and RE_HEX24.fullmatch(payload["finding"])):
            raise DeclError("forget-v1: finding must be 24 lowercase hex digits")
    return RESEARCH_SCHEMAS[schema]


def check_contract_envelope(payload, schema, cl, E):
    """C1 S4.2 - S4.6 structure (S6.4 step 1): INVALID_DECLARATION on any violation.  cl holds the
    Parameters' contract limits (ints), E the eligible tick."""
    def int_in(v, lo, hi, what):
        if not is_int_string(v) or not lo <= int(v) <= hi:
            raise DeclError("%s must be an IntString in %d..%d" % (what, lo, hi))
    if schema == "contract-v1":
        _exact(payload, ("schema", "key", "actor", "parties", "acceptBy", "terms"), "contract-v1")
        if not (is_id(payload["key"]) and is_id(payload["actor"])):
            raise DeclError("contract-v1: key/actor must be Id")
        return check_contract_body(payload["parties"], payload["acceptBy"], payload["terms"], payload["actor"], cl, E)
    fields = {"accept-v1": ("schema", "key", "actor", "contract"),
              "fulfil-v1": ("schema", "key", "actor", "contract", "term"),
              "revoke-v1": ("schema", "key", "actor", "contract", "term"),
              "withdraw-v1": ("schema", "key", "actor", "contract")}[schema]
    _exact(payload, fields, schema)
    if not (is_id(payload["key"]) and is_id(payload["actor"]) and is_id(payload["contract"])):
        raise DeclError("%s: key/actor/contract must be Id" % schema)
    if "term" in payload and not is_int_string(payload["term"]):
        raise DeclError("%s: term must be an IntString" % schema)
    return CONTRACT_SCHEMAS[schema]


def check_structure(payload, limits, family="r2", max_trade=None, max_speech=None, max_runs=None, E=None,
                    step=None, contract_limits=None):
    """S6.4 step 1 after strict parsing.  Returns "command", "cancel" or (family r8, P2 S7)
    "config".  For a config, max_runs is muse.maxRoutineRuns and E the eligible tick t + 1
    (a routine's untilTick must exceed it)."""
    if not isinstance(payload, dict) or not isinstance(payload.get("schema"), str):
        raise DeclError("payload is not an object with a schema")
    if len(c1(payload)) > int(limits["maxCommandBytes"]):
        raise DeclError("payload exceeds maxCommandBytes")
    schema = payload["schema"]
    if schema == "cancel-v2":
        _exact(payload, ("schema", "key", "targetKey"), "cancel-v2")
        if not (is_id(payload["key"]) and is_id(payload["targetKey"])):
            raise DeclError("cancel-v2: key/targetKey must be Id")
        return "cancel"
    if family == "r14" and schema == "config-v1":
        keys = set(payload)
        if not ({"schema", "key", "actor"} <= keys <= {"schema", "key", "actor", "attention", "routine"}
                and keys & {"attention", "routine"}):
            raise DeclError("config-v1: field set mismatch (attention and/or routine required)")
        if not (is_id(payload["key"]) and is_id(payload["actor"])):
            raise DeclError("config-v1: key/actor must be Id")
        if "attention" in payload:
            check_attention(payload["attention"])
        routine = payload.get("routine")
        if routine is not None:
            _exact(routine, ROUTINE_KEYS, "routine")
            check_plan(routine["plan"], limits, family, max_trade, max_speech, "routine", step)
            if not is_int_string(routine["maxRuns"]) or not 1 <= int(routine["maxRuns"]) <= max_runs:
                raise DeclError("routine: maxRuns must be an IntString in 1..maxRoutineRuns")
            if not is_int_string(routine["everyTicks"]) or int(routine["everyTicks"]) < 1:
                raise DeclError("routine: everyTicks must be an IntString >= 1 (P3 S5.1)")
            if (not is_int_string(routine["stopAfterFailures"])
                    or not 1 <= int(routine["stopAfterFailures"]) <= int(routine["maxRuns"])):
                raise DeclError("routine: stopAfterFailures must be an IntString in 1..maxRuns (P3 S5.1)")
            if not is_int_string(routine["untilTick"]) or not int(routine["untilTick"]) > E:
                raise DeclError("routine: untilTick must be an IntString > E")
            if not is_int_string(routine["stopIfHungerAtLeast"]) or int(routine["stopIfHungerAtLeast"]) < 1:
                raise DeclError("routine: stopIfHungerAtLeast must be an IntString >= 1")
        return "config"
    if family == "r14" and schema in CONTRACT_SCHEMAS:
        return check_contract_envelope(payload, schema, contract_limits, E)
    if family == "r14" and schema in ORG_SCHEMAS:
        return check_org_envelope(payload, schema, contract_limits, E)
    if family == "r14" and schema in RESEARCH_SCHEMAS:
        return check_research_envelope(payload, schema)
    if schema != "command-v1":
        # cancel-v1 included (S6.2): an unknown schema in v2
        raise DeclError("unknown schema")
    _exact(payload, ("schema", "key", "actor", "expiresTick", "plan"), "command-v1")
    if not (is_id(payload["key"]) and is_id(payload["actor"])):
        raise DeclError("command-v1: key/actor must be Id")
    if not is_int_string(payload["expiresTick"]):
        raise DeclError("command-v1: expiresTick must be IntString")
    check_plan(payload["plan"], limits, family, max_trade, max_speech, "command-v1", step)
    return "command"


USES = ("exec-condition", "npc-choice", "precedent", "nli", "classification")
RESULT_TYPES = ("boolean", "choice", "score", "nli")
STATUSES = ("resolved", "abstained", "needs_revision", "unsupported", "unavailable")
NLI_VALUES = ("entailment", "neutral", "contradiction")
ADOPTION_KEYS = ("schema", "request", "result")
REQUEST_KEYS = ("schemaVersion", "worldId", "requestId", "use", "role", "subject",
                "observedTick", "input", "inputDigest", "allowedResultType", "deadlineTick")
RESULT_KEYS = ("worldId", "requestId", "inputDigest", "providerId", "providerVersion",
               "policyVersion", "status", "resultType", "value", "evidenceRefs")


def _one_of(value, allowed):
    return isinstance(value, str) and value in allowed


def _value_matches(result_type, value):
    if result_type == "boolean":
        return value is True or value is False
    if result_type == "choice":
        return is_id(value)
    if result_type == "score":
        return is_int_string(value)
    return _one_of(value, NLI_VALUES)


def _printable_ascii(s):
    return all(0x20 <= ord(ch) <= 0x7E for ch in s)


def check_adoption_ascii(v):
    """S11.2: every string and every object key anywhere in an adoption
    envelope, request.input included, is printable ASCII 0x20..0x7E.
    Applied to the parsed value, i.e. after escapes are resolved ("\\u0007"
    is seven ASCII bytes on the wire but a control character in the string)."""
    if isinstance(v, str):
        if not _printable_ascii(v):
            raise DeclError("adoption: string is not printable ASCII")
    elif isinstance(v, list):
        for item in v:
            check_adoption_ascii(item)
    elif isinstance(v, dict):
        for k, item in v.items():
            if not _printable_ascii(k):
                raise DeclError("adoption: object key is not printable ASCII")
            check_adoption_ascii(item)


def check_adoption(env):
    """S11.2 step 1 after strict parsing: the printable-ASCII rule over the
    whole envelope (first, schema-independent), then schema and the type of
    value.  Every violation is INVALID_DECLARATION, so the order inside step 1
    is not observable."""
    check_adoption_ascii(env)
    _exact(env, ADOPTION_KEYS, "decision-adoption-v1")
    if env["schema"] != "decision-adoption-v1":
        raise DeclError("adoption: unknown schema")
    req, res = env["request"], env["result"]
    _exact(req, REQUEST_KEYS, "adoption request")
    _exact(res, RESULT_KEYS, "adoption result")
    if req["schemaVersion"] != "1":
        raise DeclError("adoption request: unknown schemaVersion")
    for f in ("worldId", "requestId", "role", "subject"):
        if not is_id(req[f]):
            raise DeclError("adoption request: %s must be an Id" % f)
    if not _one_of(req["use"], USES):
        raise DeclError("adoption request: unknown use")
    for f in ("observedTick", "deadlineTick"):
        if not is_int_string(req[f]):
            raise DeclError("adoption request: %s must be an IntString" % f)
    if not is_hex64(req["inputDigest"]):
        raise DeclError("adoption request: inputDigest must be Hex64")
    if not _one_of(req["allowedResultType"], RESULT_TYPES):
        raise DeclError("adoption request: unknown allowedResultType")
    for f in ("worldId", "requestId", "providerId", "providerVersion", "policyVersion"):
        if not is_id(res[f]):
            raise DeclError("adoption result: %s must be an Id" % f)
    if not is_hex64(res["inputDigest"]):
        raise DeclError("adoption result: inputDigest must be Hex64")
    if not _one_of(res["status"], STATUSES):
        raise DeclError("adoption result: unknown status")
    if not _one_of(res["resultType"], RESULT_TYPES):
        raise DeclError("adoption result: unknown resultType")
    refs = res["evidenceRefs"]
    if not isinstance(refs, list) or not all(is_id(r) for r in refs):
        raise DeclError("adoption result: evidenceRefs must be an array of Id")
    if res["status"] != "resolved":
        if res["value"] is not None:
            raise DeclError("adoption result: value must be null unless resolved")
    elif not _value_matches(res["resultType"], res["value"]):
        raise DeclError("adoption result: value does not match resultType")


LABOUR_OPS = ("CRAFT", "MOVE", "SAY", "WORK")                       # C1b S2.1


def is_labour_plan(plan):
    """C1b S2.1: every op of every stage is MOVE, WORK, CRAFT or SAY."""
    return all(op["kind"] in LABOUR_OPS for st in plan for op in st["ops"])


def command_ok(row, plan, at_tick):
    """C1b S2.2: in place of holding "command": "command", or "work" with a labour plan; the ticks as before."""
    if row is None or not ("command" in row["ops"] or ("work" in row["ops"] and is_labour_plan(plan))):
        return False
    if not int(row["fromTick"]) <= at_tick:
        return False
    return row["untilTick"] is None or at_tick < int(row["untilTick"])


def authority_ok(row, op_name, at_tick):
    """S6.4 step 3 / S7: row exists, has op, fromTick <= at < untilTick."""
    if row is None or op_name not in row["ops"]:
        return False
    if not int(row["fromTick"]) <= at_tick:
        return False
    return row["untilTick"] is None or at_tick < int(row["untilTick"])


LIVE = ("pending", "waiting")
# C2 S2: the rules' organisation constants
ORG_MAX_MEMBERS, ORG_MAX_PER_PRINCIPAL, ORG_MAX_OPEN_PROPOSALS = 16, 4, 16
ORG_MAX_WAGES, ORG_MAX_NAME_BYTES, ORG_MAX_LIVE_CONTRACTS = 16, 64, 8
CONTRACT_KINDS = ("contract", "accept", "fulfil", "revoke", "withdraw")
RESEARCH_KINDS = ("invent", "forget")                                                # C3 S8
ORG_KINDS = ("org-found", "org-propose", "org-vote", "org-join", "org-leave", "org-decline")

# S8.3: the public receipt, in this field order.  Never carries acceptSeq,
# orderId, jobId, enqueueSeq or deltaSeq(s).
PUBLIC_RECEIPT_KEYS = ("principalId", "key", "kind", "payloadDigest", "principalSeq",
                       "eligibleTick", "status", "reason", "resultTick", "pc", "stageCount",
                       "deltaCount", "targetKey", "outcome")


# --------------------------------------------------------------------------
# World: S4 genesis, S6.4 accept, S7 tick, S8 records
# --------------------------------------------------------------------------

class World:
    def __init__(self, seed, params, cell_order=None, world_id=DEFAULT_WORLD_ID,
                 registry=None):
        """Create a world.  Parameters with a g2-params-* schema select generator g2
        version 10 (M1 .. M5, P2, P3, P4, C1, C1b, C2 and C3, rules r14; only g2-params-v10 validates); anything else is
        generator g1 version 2 (rules r2).
        cell_order (optional) is only a test hook: a permutation of the (x, y)
        generation order; it must not change any digest.  world_id is outside both
        hash domains; registry is the set of rule-bundle digests this engine can
        evaluate (S11.1), by default the family of the generator (M1 S1).

        g2 rejections raise GenesisError (stage "params" or "settlements")."""
        g2 = is_g2_params(params)
        if not is_hex64(seed):
            if g2:
                raise GenesisError("params", "seed must be 64 lowercase hex characters")
            raise DeclError("seed must be 64 lowercase hex characters")
        if g2:
            validate_params_g2(params)
        else:
            validate_params(params)
        if not is_id(world_id):
            raise DeclError("worldId must be an Id")
        self.world_id = world_id
        self.seed = seed
        self.params = params
        self.limits = params["limits"]
        self.gen_id = "g2" if g2 else "g1"
        self.family = "r14" if g2 else "r2"
        if registry is None:
            registry = G2_REGISTRY if g2 else DEFAULT_REGISTRY
        self.registry = tuple(registry)
        self.gen = GEN2_DIGEST if g2 else GEN_DIGEST
        # always equal to the rules row's "rules" field
        self.rules = RULES14_DIGEST if g2 else RULES_DIGEST
        self.contract_limits = ({k: int(params["contract"][k]) for k in G2_CONTRACT_KEYS} if g2 else None)
        self._last_mind_order = {}   # actorId -> newest mind orderId (an index, not state)
        self._centre_dist = {}       # (host, about) -> whole-map steps (cells never change)
        self.params_digest = params_digest(params)
        self.state = Tables(STATE_TABLES_G2 if g2 else STATE_TABLES)
        self.control = Tables(CONTROL_TABLES_G2 if g2 else CONTROL_TABLES)
        self.commits = []       # commitRecord list
        self.commit_hashes = []
        self.deltas = []        # deltaRecord list
        self.log_head = ZERO64  # prevHash for genesis
        if g2:
            self._genesis_g2(cell_order)
        else:
            self._genesis(cell_order)

    # ---- S4.2 / S4.3 -------------------------------------------------------

    def _genesis(self, cell_order):
        p = self.params
        w, h = int(p["width"]), int(p["height"])
        coords = [(x, y) for y in range(h) for x in range(w)]  # row-major
        if cell_order is not None:
            coords = list(cell_order)
        for x, y in coords:
            key = "%d,%d" % (x, y)
            if y == 0:
                passable = True
            else:
                passable = draw_bit(self.seed, self.gen, "terrain", key, "0", "0") == 0
            self.state.put("cell", key, {"x": istr(x), "y": istr(y), "passable": passable})
        for a in ("A", "B"):
            self.state.put("actor", a, {"actorId": a, "kind": "person", "status": "active",
                                        "capabilities": ["move", "transfer"]})
        self.state.put("actor", "G", {"actorId": "G", "kind": "org", "status": "active",
                                      "capabilities": ["transfer"]})
        self.state.put("body", "A", {"actorId": "A", "x": "0", "y": "0", "born": "0",
                                     "end": p["lifespanEnd"]})
        self.state.put("body", "B", {"actorId": "B", "x": "1", "y": "0", "born": "0",
                                     "end": p["lifespanEnd"]})
        res = p["resource"]
        for a in ACTORS:
            self.state.put("balance", [a, res],
                           {"actorId": a, "resource": res, "qty": p["balances"][a]})
        self._genesis_control_and_commit()

    def _genesis_control_and_commit(self):
        """S4.2 control rows (unchanged by M1 S3.7) and the S4.3 genesis commit."""
        p = self.params
        for pid, actors in p["principals"].items():
            for a in actors:
                row = {"principalId": pid, "actorId": a, "ops": ["cancel", "command"],
                       "fromTick": "0", "untilTick": None, "revision": "0"}
                if self.gen_id == "g2":
                    row["grant"] = None                                  # C1 S3.2
                self.control.put("authority", [pid, a], row)
            self.control.put("principal", pid, {"principalId": pid, "seq": "0"})
        self.control.put("clock", "clock", {"id": "clock", "tick": "0"})
        counters = {"id": "counters", "acceptSeq": "0", "enqueueSeq": "0", "deltaSeq": "0"}
        if self.gen_id == "g2":
            counters["incarnations"] = "0"                       # P2 S5
            # P2 S4.1: one muse row per person made external by the principals; its owner is
            # the first principal (key byte order) whose list holds the actor
            owners = {}
            for pid in sorted(p["principals"], key=lambda k: k.encode("utf-8")):
                for a in p["principals"][pid]:
                    owners.setdefault(a, pid)
            for a, pid in owners.items():
                self.control.put("muse", a, {"actorId": a, "owner": pid, "expSeq": "0", "routine": None,
                                             "attention": dict(DEFAULT_ATTENTION)})
        self.control.put("counters", "counters", counters)
        self.control.put("rules", "rules", {
            "id": "rules", "gen": self.gen, "rules": self.rules,
            "params": self.params_digest, "canon": "c1", "rng": "r1",
            "effectiveTick": "0"})
        record = {
            "commitNo": "0", "kind": "genesis",
            "tickBefore": "0", "tickAfter": "0", "cutoff": "0",
            "input": {"seed": self.seed, "params": p, "gen": self.gen, "rules": self.rules},
            "executed": [], "deltas": [], "control": [],
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)

    # ---- M1 S3 genesis of generator g2 -------------------------------------

    def _genesis_g2(self, cell_order):
        p = self.params
        w, h = int(p["map"]["width"]), int(p["map"]["height"])
        self.calendar = Calendar(p)
        self.laws = {k: int(p["laws"][k]) for k in G2_LAW_INT_KEYS}
        mk = p["market"]                                         # M3 S2
        self.market = {k: int(mk[k]) for k in ("priceMin", "priceMax", "bidPerMille", "maxTradeQty")}
        self.market["target"] = {r: int(mk["target"][r]) for r in TRADE_RESOURCES}
        self.keep = {r: int(p["keep"][r]) for r in KEEP_RESOURCES}
        self.population = {k: int(p["population"][k]) for k in G2_POPULATION_KEYS}   # M4 S2
        self.tax_head = int(p["tax"]["head"])                           # M5 S2
        self.tax_wealth = int(p["tax"]["wealthPerMille"])
        self.cells_per_day = int(p["rumour"]["cellsPerDay"])
        self.muse = {k: int(p["muse"][k]) for k in G2_MUSE_KEYS}        # P2 S2
        self.mind_budget = int(p["limits"]["mindBudget"])
        self.research = {k: int(p["research"][k]) for k in G2_RESEARCH_KEYS}      # C3 S2
        terrain = g2_terrain(self.seed, p)                       # S3.1
        centres = g2_settlements(self.seed, p, terrain)          # S3.3 (may raise)
        self.centres = [(x, y) for x, y in centres]
        self.terrain_rows = ["".join(TERRAIN_CHAR[terrain[x, y]] for x in range(w))
                             for y in range(h)]
        coords = [(x, y) for y in range(h) for x in range(w)]
        if cell_order is not None:
            coords = list(cell_order)
        for x, y in coords:                                      # S3.2
            t = terrain[x, y]
            self.state.put("cell", cell_key(x, y), {"x": istr(x), "y": istr(y), "terrain": t,
                                                    "passable": t in PASSABLE_TERRAIN})
        r = int(p["settlements"]["radius"])
        lw = self.laws
        for k, (cx, cy) in enumerate(self.centres):              # S3.4
            for y in range(cy - r, cy + r + 1):
                for x in range(cx - r, cx + r + 1):
                    t = terrain[x, y]
                    if t not in SITE_KIND or (x, y) == (cx, cy):
                        continue
                    kind = SITE_KIND[t]
                    if kind == "field":
                        stock = lw["fieldCap"] // 2
                    elif kind == "woodlot":
                        stock = lw["timberCap"]
                    else:
                        stock = lw["oreMin"] + g2_draw64(self.seed, "ore", cell_key(x, y)) % lw["oreSpan"]
                    self.state.put("site", cell_key(x, y), {
                        "x": istr(x), "y": istr(y), "kind": kind, "settlement": "s/%d" % k,
                        "stock": istr(stock), "asOfDay": "0",
                        "grade": istr(g2_draw64(self.seed, "grade", cell_key(x, y)) % 10)})   # C3 S4.1
        self.genesis_sites = {kb: c1(row) for kb, (_, row) in self.state.t["site"].items()}
        npcs = int(p["npcsPerSettlement"])
        start = {k: int(v) for k, v in p["start"].items()}
        external = {a for actors in p["principals"].values() for a in actors}
        totals = {res: 0 for res in RESOURCES}
        for k, (cx, cy) in enumerate(self.centres):              # S3.5
            org = "s/%d" % k
            self.state.put("settlement", org, {"settlementId": org, "x": istr(cx), "y": istr(cy),
                                               "radius": p["settlements"]["radius"]})   # M2 S3.1
            self.state.put("actor", org, {"actorId": org, "kind": "org", "status": "active",
                                          "capabilities": list(ORG_CAPABILITIES)})   # M3 S3
            mk = p["market"]
            org_held = dict(mk["stock"], coin=mk["coin"])                        # M3 S3
            for res in RESOURCES:
                self.state.put("balance", [org, res], {"actorId": org, "resource": res,
                                                        "qty": org_held[res]})
                totals[res] += int(org_held[res])
            self.state.put("market", org, {"settlementId": org,                 # M3 S3
                                           "prices": dict(mk["price"])})
            self.state.put("population", org, {                                 # M4 S3
                "settlementId": org, "count": p["population"]["start"], "hungerDays": "0", "birthAcc": "0",
                "toolAcc": "0",
                "births": "0", "deaths": "0", "migratedIn": "0", "migratedOut": "0",
                "incarnated": "0"})                                              # P2 S5
            for i in range(npcs):
                aid = "n/%d/%d" % (k, i)
                self.state.put("actor", aid, {"actorId": aid, "kind": "person", "status": "active",
                                              "capabilities": list(PERSON_CAPABILITIES)})
                self.state.put("body", aid, {"actorId": aid, "x": istr(cx), "y": istr(cy),
                                             "born": "0", "end": BODY_END_G2, "readyTick": "0"})   # P3 S3.1
                held = {"coin": start["coin"], "grain": start["grain"], "ore": 0,
                        "tools": 1 if i % start["toolsEvery"] == 0 else 0, "wood": 0}
                for res in RESOURCES:
                    self.state.put("balance", [aid, res],
                                   {"actorId": aid, "resource": res, "qty": istr(held[res])})
                    totals[res] += held[res]
                self.state.put("vital", aid, {"actorId": aid, "fatigue": "0", "hunger": "0",
                                              "toolWear": "0"})          # M2 S3.3
                controller = "external" if aid in external else "internal"
                self.state.put("npc", aid, {                             # M2 S3.2
                    "actorId": aid, "home": org, "controller": controller,
                    "traits": {name: istr(g2_draw64(self.seed, "trait", aid + ":" + name) % 10)
                               for name in TRAIT_NAMES}})
                if controller == "internal":                             # M2 S3.4, M3 S7.5
                    self.control.put("mind", aid, {"actorId": aid, "thinkAt": "1", "intent": None,
                                                   "lastOrder": None})
                    prices = {r: int(v) for r, v in mk["price"].items()}
                    stock = {r: int(v) for r, v in mk["stock"].items()}
                    self.control.put("belief", [aid, org], {                # M3 S3, S7.2: home belief
                        "actorId": aid, "settlementId": org, "x": istr(cx), "y": istr(cy),
                        "prices": dict(mk["price"]),
                        "bidDepth": {r: istr(min(int(mk["coin"]) // self.bid_of(prices[r]),        # M5 S4
                                                 max(0, 2 * int(mk["target"][r]) - stock[r])))
                                     for r in TRADE_RESOURCES},
                        "askDepth": {r: istr(stock[r]) for r in TRADE_RESOURCES},
                        "seenAt": "0"})
        for res in RESOURCES:                                    # S3.6
            self.state.put("ledger", res, {
                "resource": res, "genesis": istr(totals[res]),
                "sources": {"craft": "0", "harvest": "0", "transform": "0"},                 # C3 S4.4: transform
                "sinks": {"build": "0", "craft": "0", "eat": "0", "experiment": "0", "transform": "0",
                          "wear": "0"}})       # M5 S4b: build; C3 S4.4: experiment, transform
        for (m, k), row in g2_laws(self.seed, self.research).items():          # C3 S4.2
            self.state.put("law", [m, k], row)
        self._genesis_control_and_commit()                       # S3.7

    def genesis_view_g2(self):
        """M1 S8 golden genesis additions: terrain letters per row, centres; C3 S14: laws ("m,k" -> the law row) and
        grades ("x,y" -> grade of every site)."""
        return {"cells": list(self.terrain_rows),
                "settlements": [[istr(x), istr(y)] for x, y in self.centres],
                "laws": {m + "," + k: row for (m, k), row in self.state.rows("law")},
                "grades": {key: row["grade"] for key, row in self.state.rows("site")}}

    # ---- accessors ---------------------------------------------------------

    @property
    def tick_now(self):
        return int(self.control.get("clock", "clock")["tick"])

    def counters(self):
        return self.control.get("counters", "counters")

    def state_root(self):
        return domain_root("state", self.state)

    def control_root(self):
        return domain_root("control", self.control)

    def head(self):
        """S8.2 Head (outside both hash domains)."""
        c = self.counters()
        return {"worldId": self.world_id,
                "commitNo": str(len(self.commits) - 1),
                "tick": str(self.tick_now),
                "lastAccept": c["acceptSeq"], "lastDelta": c["deltaSeq"],
                "enqueueSeq": c["enqueueSeq"],
                "rules": self.control.get("rules", "rules")["rules"],
                "stateRoot": self.state_root(), "controlRoot": self.control_root(),
                "logHead": self.log_head}

    def _append_commit(self, record):
        self.log_head = H(COMMIT_DOMAIN, self.log_head, record)
        self.commits.append(record)
        self.commit_hashes.append(self.log_head)

    def _bump(self, *names):
        """++counters.<name> for each name, in order; returns the new values."""
        c = dict(self.counters())
        out = []
        for name in names:
            c[name] = istr(int(c[name]) + 1)
            out.append(c[name])
        self.control.put("counters", "counters", c)
        return out

    # ---- S6.4 accept -------------------------------------------------------

    def accept(self, principal, payload):
        """Accept an already-parsed C1 value: identical to receiving C1(payload)."""
        try:
            data = c1(payload)
        except StrictError:
            return {"code": INV, "detail": "payload is outside the C1 domain"}
        return self.accept_raw(principal, data)

    def live_orders(self, principal):
        """S6.4 step 4 (commands only): p's orders that are pending/waiting.
        Only p's own rows are counted; cancels are not counted.  (A principal never
        starts with "sys/" (profile S6), so mind orders are never counted.)"""
        return sum(1 for _, o in self.control.rows("order")
                   if o["issuer"][0] == principal and o["status"] in LIVE)

    def pending_cancels(self, principal):
        """p's cancel jobs that have not run yet (not a limit; used by the checks)."""
        return sum(1 for _, j in self.control.rows("job")
                   if j["kind"] == "cancel" and j["issuer"][0] == principal
                   and j["status"] == "pending")

    def deferred_cancels(self, principal, t):
        """S6.4 step 4(b): p's cancel jobs still pending with dueTick <= t (deferred)."""
        return sum(1 for _, j in self.control.rows("job")
                   if j["kind"] == "cancel" and j["issuer"][0] == principal
                   and j["status"] == "pending" and int(j["dueTick"]) <= t)

    def _cancel_pending_for(self, order_id):
        """S6.4 step 3: is there a pending cancel job whose target is order_id?"""
        return any(j["kind"] == "cancel" and j["orderId"] == order_id and j["status"] == "pending"
                   for _, j in self.control.rows("job"))

    # ---- C1 S4: the contract envelopes -------------------------------------------------------

    @staticmethod
    def contract_id(principal, key):
        """C1 S3.1: "c/" + the first 24 hex digits of H("contract-id", [p, key]); the escrow actor is "k/" + the same."""
        return "c/" + H("contract-id", [principal, key])[:24]

    def live_contracts(self, principal):
        """C1 S4.1 step 4 with the C1 S12 ruling: p's live contracts are those offered with one of p's bodies in
        accepted, and those active with one of p's bodies a party (being named in an offer does not count)."""
        def owned(actors):
            return any((self.control.get("muse", a) or {}).get("owner") == principal for a in actors)
        n = 0
        for _, c in self.control.rows("contract"):
            if (c["status"] == "offered" and owned(c["accepted"])) or (c["status"] == "active" and owned(c["parties"])):
                n += 1
        return n

    def _parties_ok(self, parties, terms):
        """C1 S4.2 with C2 S8: every party is an active person with a muse row and a body, or an active
        organisation; a grant's from and to are bodies (C2 S8.3)."""
        for a in parties:
            if self._org_of(a) is not None:
                if self._org_of(a)["status"] != "active":
                    return False
                continue
            ar = self.state.get("actor", a)
            if (self.control.get("muse", a) is None or ar is None or ar["kind"] != "person"
                    or ar["status"] != "active" or self.state.get("body", a) is None):
                return False
        return not any(t_["kind"] in ("grant", "teach") and (self.control.get("muse", t_["from"]) is None
                                                             or self.control.get("muse", t_["to"]) is None)
                       for t_ in terms)                                  # C3 S10: teach from / to are bodies too

    def _org_of(self, a):
        """The org row of an organisation id (C2 S4.3), else None (a body, a settlement, an escrow)."""
        return self.control.get("org", a) if isinstance(a, str) and a.startswith("g/") else None

    def _recipients(self, a):
        """C2 S8.3: a contract item for an organisation party goes to its members' bodies, in members order."""
        org = self._org_of(a)
        return [m_["actor"] for m_ in org["members"]] if org is not None else [a]

    def _write_list(self, parties, proposer=None):
        """C3 S12: the bodies an all-parties contract item goes to, once each: parties in order, a body as itself, an
        organisation as its members at that moment (members order), a body already listed not added again.  For
        "offered" (proposer given): the list of parties without the proposer, then the proposer removed when it
        is a body."""
        out = []
        for a in parties:
            if a == proposer:
                continue
            for b in self._recipients(a):
                if b not in out:
                    out.append(b)
        if proposer is not None and self._org_of(proposer) is None:
            out = [b for b in out if b != proposer]
        return out

    def org_live_contracts(self, oid):
        """C2 S8.1: the organisation's live contracts, counted as p's are (C1 S12): offered with the org in
        accepted, or active with the org a party."""
        return sum(1 for _, c in self.control.rows("contract")
                   if (c["status"] == "offered" and oid in c["accepted"]) or (c["status"] == "active" and oid in c["parties"]))

    def _body_alive(self, a, at):
        actor = self.state.get("actor", a)
        body = self.state.get("body", a)
        return actor is not None and actor["status"] == "active" and body is not None and at < int(body["end"])

    def _accept_contract_envelope(self, principal, payload, kind, key, digest, t, E):
        """C1 S4.1 steps 3 .. 5 for contract-v1, accept-v1, fulfil-v1, revoke-v1, withdraw-v1."""
        lim = self.limits
        actor_id = payload["actor"]
        # 3. machine authority: the common conditions, then the envelope's own
        muse = self.control.get("muse", actor_id)
        if muse is None or muse["owner"] != principal or not self._body_alive(actor_id, E):
            return {"code": NA}
        if kind == "contract":
            cid = self.contract_id(principal, key)
            if self.control.get("contract", cid) is not None:
                return {"code": NA}
            if not self._parties_ok(payload["parties"], payload["terms"]):
                return {"code": NA}
            c = None
        else:
            cid = payload["contract"]
            c = self.control.get("contract", cid)
            if c is None:
                return {"code": NA}
            if kind == "accept":
                if not (c["status"] == "offered" and E <= int(c["acceptBy"]) and actor_id in c["parties"]
                        and actor_id not in c["accepted"]):
                    return {"code": NA}
            elif kind == "fulfil":
                i = int(payload["term"])
                if not (c["status"] == "active" and i < len(c["terms"]) and c["terms"][i]["kind"] == "deliver"
                        and c["terms"][i]["party"] == actor_id and c["termState"][i] == "open"
                        and payload["term"] not in c["fulfil"]):
                    return {"code": NA}
            elif kind == "revoke":
                i = int(payload["term"])                                              # C1b S4: no revoke list
                if not (c["status"] == "active" and i < len(c["terms"]) and c["terms"][i]["kind"] == "grant"
                        and c["terms"][i]["from"] == actor_id and c["termState"][i] in ("open", "granted")):
                    return {"code": NA}
            else:
                if not (c["status"] in ("offered", "active") and actor_id in c["parties"]
                        and actor_id not in c["withdraw"]):
                    return {"code": NA}
        # 4. admission limits: the v2 count of admissions for E, and for contract-v1 and accept-v1
        # the live contracts of p
        if self.admissions(principal, E) >= int(lim["maxAdmissionsPerPrincipalPerTick"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind in ("contract", "accept") and \
                self.live_contracts(principal) >= self.contract_limits["maxLivePerPrincipal"]:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        # 5. accept: acceptSeq and principalSeq as v2 issues them (C1 S4.1 step 5 names these two; no order and
        # no job, so no enqueueSeq is drawn, unlike a config: P2 S12 names all three for config-v1); the inbox
        # row; the contract row in the same commit
        before = self.control.copy()
        (accept_seq,) = self._bump("acceptSeq")
        prow = self.control.get("principal", principal) or {"principalId": principal, "seq": "0"}
        principal_seq = istr(int(prow["seq"]) + 1)
        self.control.put("principal", principal, dict(prow, seq=principal_seq))
        self.control.put("inbox", [principal, key], {
            "principalId": principal, "key": key, "kind": kind,
            "payloadDigest": digest, "principalSeq": principal_seq,
            "acceptSeq": accept_seq, "eligibleTick": istr(E), "body": payload})
        if kind == "contract":
            parties = payload["parties"]
            c = {"contractId": cid, "proposer": actor_id, "parties": parties, "terms": payload["terms"],
                 "acceptBy": payload["acceptBy"], "status": "offered", "reason": None, "accepted": [actor_id],
                 "activeTick": None, "endTick": None, "termState": ["open"] * len(payload["terms"]),
                 "lots": [], "fulfil": [], "withdraw": []}                                  # C1b S4: no revoke
            detail = {"proposer": actor_id, "parties": parties, "acceptBy": payload["acceptBy"],
                      "terms": payload["terms"]}
            for b in self._write_list(parties, actor_id):               # C1 S7: offered, to the others; C3 S12
                self._contract_exp(b, cid, "offered", None, detail, t)
        elif kind == "accept":
            c = dict(c, accepted=sorted(c["accepted"] + [actor_id], key=lambda x: x.encode("utf-8")))
            for b in self._write_list(c["parties"]):                                # C2 S8.3, C3 S12
                self._contract_exp(b, cid, "accepted", None, actor_id, t)
        elif kind == "fulfil":
            c = dict(c, fulfil=sorted(c["fulfil"] + [payload["term"]], key=int))
        elif kind == "revoke":
            # C1b S4: in this commit: a granted term loses its authority row; open or granted -> revoked; the
            # revoked item to every party (tick t)
            i = int(payload["term"])
            t_ = c["terms"][i]
            states = list(c["termState"])
            if states[i] == "granted":
                self.control.delete("authority", [self.control.get("muse", t_["to"])["owner"], t_["from"]])
            states[i] = "revoked"
            c = dict(c, termState=states)
            for b in self._write_list(c["parties"]):                                # C2 S8.3, C3 S12
                self._contract_exp(b, cid, "revoked", payload["term"], None, t)
        else:
            c = dict(c, withdraw=sorted(c["withdraw"] + [actor_id], key=lambda x: x.encode("utf-8")))
        self.control.put("contract", cid, c)
        record = {
            "commitNo": str(len(self.commits)), "kind": "accept",
            "tickBefore": str(t), "tickAfter": str(t), "cutoff": accept_seq,
            "input": {"principalId": principal, "payloadDigest": digest},
            "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "ACCEPTED", "receipt": self.receipt(principal, key)}

    def _contract_exp(self, a, cid, event, term, detail, T):
        """C1 S7: the contract item, level attention.contract."""
        self._append_exp(a, {"kind": "contract", "contract": cid, "event": event, "term": term,
                             "detail": detail}, T)

    # ---- C2: organisations ----------------------------------------------------------------------------

    @staticmethod
    def org_id(principal, key):
        """C2 S4.1: "g/" + hex24(H("org-id", [p, key]))."""
        return "g/" + H("org-id", [principal, key])[:24]

    @staticmethod
    def proposal_id(principal, key):
        """C2 S4.1: "q/" + hex24(H("proposal-id", [p, key]))."""
        return "q/" + H("proposal-id", [principal, key])[:24]

    def _payee_kind_ok(self, state, to):
        """C2 S12: a pay or wage goes to an actor of kind person or to an organisation with an org row."""
        row = state.get("actor", to)
        return (row is not None and row["kind"] == "person") or self._org_of(to) is not None

    def live_memberships(self, principal):
        """C2 S5.9: founding or active organisations with a member body whose owner is p."""
        n = 0
        for _, o in self.control.rows("org"):
            if o["status"] in ("founding", "active") and any(
                    (self.control.get("muse", m_["actor"]) or {}).get("owner") == principal for m_ in o["members"]):
                n += 1
        return n

    def _org_exp(self, a, oid, event, pid, detail, T, raise_level=False):
        """C2 S7: the org item, level attention.org (one up for invited and a vote-needing proposed)."""
        self._append_exp(a, {"kind": "org", "org": oid, "event": event, "proposal": pid, "detail": detail}, T,
                         raise_level)

    def _org_all(self, org, event, pid, detail, T):
        for m_ in org["members"]:                                               # C2 S7: members order
            self._org_exp(m_["actor"], org["orgId"], event, pid, detail, T)

    @staticmethod
    def _member_ids(org):
        return [m_["actor"] for m_ in org["members"]]

    @staticmethod
    def _drop_member(org, a):
        """C2 S5.6: remove a member; a leaving head passes to the first remaining member, else null."""
        members = [m_ for m_ in org["members"] if m_["actor"] != a]
        head = org["head"]
        if head == a:
            head = members[0]["actor"] if members else None
        return dict(org, members=members, head=head)

    def _decide(self, org, prop):
        """C2 S6.3 by votes: "passed", "rejected" (VOTED_DOWN) or None."""
        members = self._member_ids(org)
        n = len(members)
        y = sum(1 for a, v in prop["votes"].items() if a in members and v == "yes")
        x = sum(1 for a, v in prop["votes"].items() if a in members and v == "no")
        if org["charter"]["decision"] == "head":
            hv = prop["votes"].get(org["head"]) if org["head"] is not None else None
            return "passed" if hv == "yes" else ("rejected" if hv == "no" else None)
        if 2 * y > n:
            return "passed"
        if n > 0 and 2 * x >= n:                                   # C2 S12: n = 0 rejects nothing by votes
            return "rejected"
        return None

    def _settle_vote(self, org, prop, at, T):
        """Apply C2 S6.3 by votes to one open proposal at tick `at` (E at acceptance, T in the phase); items at T."""
        d = self._decide(org, prop)
        if d == "passed":
            prop = dict(prop, status="passed", passedTick=istr(at))
            self._org_all(org, "passed", prop["proposalId"], None, T)
        elif d == "rejected":
            prop = dict(prop, status="rejected", reason="VOTED_DOWN")                       # C2 S12
            self._org_all(org, "rejected", prop["proposalId"], "VOTED_DOWN", T)
        self.control.put("proposal", prop["proposalId"], prop)
        return prop

    def _accept_org_envelope(self, principal, payload, kind, key, digest, t, E):
        """C2 S5: steps 3 .. 5 of the six org envelopes."""
        lim = self.limits
        actor_id = payload["actor"]
        muse = self.control.get("muse", actor_id)
        if muse is None or muse["owner"] != principal or not self._body_alive(actor_id, E):
            return {"code": NA}
        org = prop = None
        if kind == "org-found":
            oid = self.org_id(principal, key)
            if self.control.get("org", oid) is not None:
                return {"code": NA}
        elif kind == "org-vote":
            prop = self.control.get("proposal", payload["proposal"])
            if prop is None or prop["status"] != "open":
                return {"code": NA}
            org = self.control.get("org", prop["org"])
            if actor_id not in self._member_ids(org) or actor_id in prop["votes"]:
                return {"code": NA}
        else:
            org = self._org_of(payload["org"])
            if org is None:
                return {"code": NA}
            members = self._member_ids(org)
            if kind == "org-propose":
                if org["status"] != "active" or actor_id not in members:
                    return {"code": NA}
                a = payload["action"]
                k = a["kind"]
                if k in ("pay", "wage") and not self._payee_kind_ok(self.state, a["to"]):
                    return {"code": NA}                                            # C2 S12
                if k == "admit":
                    ar = self.state.get("actor", a["actor"])
                    if (self.control.get("muse", a["actor"]) is None or ar is None or ar["kind"] != "person"
                            or ar["status"] != "active" or a["actor"] in members or a["actor"] in org["invited"]):
                        return {"code": NA}
                if k in ("expel", "head") and a["actor"] not in members:
                    return {"code": NA}
                if k == "stopWage" and a["wageId"] not in [w["wageId"] for w in org["wages"]]:
                    return {"code": NA}
            elif kind == "org-join":
                if org["status"] != "active" or actor_id not in org["invited"] or len(members) + 1 > ORG_MAX_MEMBERS:
                    return {"code": NA}
            elif kind == "org-leave":
                if org["status"] not in ("active", "founding") or actor_id not in members:
                    return {"code": NA}
            else:                                                                       # org-decline
                if actor_id not in org["invited"]:
                    return {"code": NA}
        # 4. admission limits
        if self.admissions(principal, E) >= int(lim["maxAdmissionsPerPrincipalPerTick"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind in ("org-found", "org-join") and self.live_memberships(principal) >= ORG_MAX_PER_PRINCIPAL:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind == "org-propose" and sum(1 for _, q in self.control.rows("proposal") if q["org"] == org["orgId"]
                                         and q["status"] in ("open", "passed")) >= ORG_MAX_OPEN_PROPOSALS:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        # 5. accept
        before = self.control.copy()
        (accept_seq,) = self._bump("acceptSeq")
        prow = self.control.get("principal", principal) or {"principalId": principal, "seq": "0"}
        principal_seq = istr(int(prow["seq"]) + 1)
        self.control.put("principal", principal, dict(prow, seq=principal_seq))
        self.control.put("inbox", [principal, key], {
            "principalId": principal, "key": key, "kind": kind,
            "payloadDigest": digest, "principalSeq": principal_seq,
            "acceptSeq": accept_seq, "eligibleTick": istr(E), "body": payload})
        if kind == "org-found":
            org = {"orgId": oid, "nameB64": payload["nameB64"], "founder": actor_id, "status": "founding",
                   "charter": dict(payload["charter"]), "head": actor_id,
                   "members": [{"actor": actor_id, "joinedTick": istr(E)}], "invited": [], "wages": [],
                   "wageSeq": "0", "createdTick": None, "endTick": None}                  # C2 S12: wageSeq
            self.control.put("org", oid, org)
            self._org_exp(actor_id, oid, "founded", None, None, t)                     # C2 S5.8, S7
        elif kind == "org-propose":
            pid = self.proposal_id(principal, key)
            prop = {"proposalId": pid, "org": org["orgId"], "proposer": actor_id, "action": payload["action"],
                    "openedTick": istr(E), "closeTick": istr(E + int(org["charter"]["votingTicks"])),
                    "status": "open", "reason": None, "votes": {actor_id: "yes"}, "passedTick": None}
            majority = org["charter"]["decision"] == "majority"
            for m_ in org["members"]:
                self._org_exp(m_["actor"], org["orgId"], "proposed", pid, payload["action"], t,
                              raise_level=majority and m_["actor"] != actor_id)
            self._settle_vote(org, prop, E, t)
        elif kind == "org-vote":
            votes = dict(prop["votes"], **{actor_id: payload["vote"]})
            prop = dict(prop, votes={a: votes[a] for a in sorted(votes, key=lambda x: x.encode("utf-8"))})
            self._org_all(org, "voted", prop["proposalId"], {"actor": actor_id, "vote": payload["vote"]}, t)
            self._settle_vote(org, prop, E, t)
        elif kind == "org-join":
            org = dict(org, invited=[a for a in org["invited"] if a != actor_id],
                       members=org["members"] + [{"actor": actor_id, "joinedTick": istr(E)}])
            self.control.put("org", org["orgId"], org)
            self._org_all(org, "joined", None, {"actor": actor_id}, t)
        elif kind == "org-leave":
            org = self._drop_member(org, actor_id)
            self.control.put("org", org["orgId"], org)
            for b in self._member_ids(org) + [actor_id]:
                self._org_exp(b, org["orgId"], "left", None, {"actor": actor_id, "reason": "LEFT"}, t)
        else:
            org = dict(org, invited=[a for a in org["invited"] if a != actor_id])
            self.control.put("org", org["orgId"], org)
            self._org_all(org, "declined", None, {"actor": actor_id}, t)
        record = {
            "commitNo": str(len(self.commits)), "kind": "accept",
            "tickBefore": str(t), "tickAfter": str(t), "cutoff": accept_seq,
            "input": {"principalId": principal, "payloadDigest": digest},
            "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "ACCEPTED", "receipt": self.receipt(principal, key)}

    def _org_phase(self, T, executed, delta_digests):
        """C2 S6: founding organisations in orgId byte order (S6.1), then the active ones (S6.2 - S6.5), each on
        a working copy of the state; one delta per organisation that changed the state, the deltas listed in
        orgId order after the contract deltas (their rows are disjoint: a founding org's rows are new)."""
        rows = [r for _, r in self.control.rows("org")]
        founding = sorted((r["orgId"] for r in rows if r["status"] == "founding"), key=lambda x: x.encode("utf-8"))
        active = sorted((r["orgId"] for r in rows if r["status"] == "active"), key=lambda x: x.encode("utf-8"))
        made = []
        for oid in founding:
            work = self.state.copy()
            self._org_found_phase(oid, work, T)
            made.append((oid, change_items(self.state, work)))
            self.state = work
        for oid in active:
            work = self.state.copy()
            self._org_active_phase(oid, work, T)
            made.append((oid, change_items(self.state, work)))
            self.state = work
        for oid, changes in sorted(made, key=lambda oc: oc[0].encode("utf-8")):
            if not changes:
                continue
            (delta_seq,) = self._bump("deltaSeq")
            delta = {
                "deltaSeq": delta_seq, "tick": istr(T), "execIndex": istr(len(executed)), "class": "V",
                "cause": {"jobId": "sys/org/" + oid, "orderId": None, "stage": None},
                "rules": self.rules, "ops": [], "changes": changes, "rng": []}
            self.deltas.append(delta)
            delta_digests.append(delta_digest(delta))

    def _org_found_phase(self, oid, work, T):
        """C2 S6.1."""
        org = self.control.get("org", oid)
        f = org["founder"]
        actor = work.get("actor", f)
        body = work.get("body", f)
        if (f in self._member_ids(org) and actor is not None and actor["status"] == "active" and body is not None
                and T < int(body["end"])):                                    # C2 S12: the founder still a member
            work.put("actor", oid, {"actorId": oid, "capabilities": [], "kind": "org", "status": "active"})
            for r in RESOURCES:
                work.put("balance", [oid, r], {"actorId": oid, "resource": r, "qty": "0"})
            self.control.put("org", oid, dict(org, status="active", createdTick=istr(T)))
        else:
            self.control.put("org", oid, dict(org, status="dissolved", endTick=istr(T)))

    def _alive_in(self, work, a, T):
        actor = work.get("actor", a)
        body = work.get("body", a)
        return actor is not None and actor["status"] == "active" and body is not None and T < int(body["end"])

    def _org_active_phase(self, oid, work, T):
        """C2 S6.2 - S6.5 for one active organisation."""
        org = self.control.get("org", oid)
        for a in self._member_ids(org):                                                  # 6.2
            if not self._alive_in(work, a, T):
                org = self._drop_member(org, a)
                for b in self._member_ids(org) + [a]:
                    self._org_exp(b, oid, "left", None, {"actor": a, "reason": "NO_BODY"}, T)
        self.control.put("org", oid, org)
        props = sorted((q for _, q in self.control.rows("proposal") if q["org"] == oid),
                       key=lambda q: q["proposalId"].encode("utf-8"))
        for q in props:                                                                   # 6.3
            if q["status"] != "open":
                continue
            q = self._settle_vote(org, q, T, T)
            if q["status"] == "open" and T >= int(q["closeTick"]):
                q = dict(q, status="rejected", reason="EXPIRED")
                self.control.put("proposal", q["proposalId"], q)
                self._org_all(org, "rejected", q["proposalId"], "EXPIRED", T)
        passed = sorted((q for _, q in self.control.rows("proposal") if q["org"] == oid and q["status"] == "passed"),
                        key=lambda q: (int(q["passedTick"]), q["proposalId"].encode("utf-8")))
        for q in passed:                                                                  # 6.4
            org = self.control.get("org", oid)
            if org["status"] != "active":
                # after a dissolution in this pass: the remaining passed proposals cannot be carried out
                self.control.put("proposal", q["proposalId"], dict(q, status="failed", reason=NA))
                self._org_all(org, "failed", q["proposalId"], NA, T)
                continue
            reason = self._org_execute(oid, q, work, T)
            org = self.control.get("org", oid)
            if reason is None:
                self.control.put("proposal", q["proposalId"], dict(q, status="executed"))
                self._org_all(org, "executed", q["proposalId"], None, T)
            else:
                self.control.put("proposal", q["proposalId"], dict(q, status="failed", reason=reason))
                self._org_all(org, "failed", q["proposalId"], reason, T)
        org = self.control.get("org", oid)
        if org["status"] != "active":
            return
        wages = []                                                                        # 6.5
        for w in sorted(org["wages"], key=lambda w_: int(w_["wageId"])):
            if int(w["nextTick"]) > T:
                wages.append(w)
                continue
            detail = {"wageId": w["wageId"], "to": w["to"], "resource": w["resource"], "qty": w["qty"]}
            if T > int(w["untilTick"]):
                event = "wageEnded"
            else:
                to_row = work.get("actor", w["to"])
                q_, r = int(w["qty"]), w["resource"]
                if self._payee_kind_ok(work, w["to"]) and to_row is not None and to_row["status"] == "active" \
                        and self._qty(work, oid, r) >= q_:
                    self._set_qty(work, oid, r, self._qty(work, oid, r) - q_)
                    self._set_qty(work, w["to"], r, self._qty(work, w["to"], r) + q_)
                    event = "wagePaid"
                else:
                    event = "wageUnpaid"
                wages.append(dict(w, nextTick=istr(int(w["nextTick"]) + int(w["everyTicks"]))))
            members = self._member_ids(org)
            for b in members + ([w["to"]] if w["to"] not in members and self.control.get("muse", w["to"]) else []):
                self._org_exp(b, oid, event, None, detail, T)
        self.control.put("org", oid, dict(org, wages=wages))

    def _org_execute(self, oid, q, work, T):
        """C2 S6.4 / S8: carry out a passed proposal; None or the failure reason."""
        org = self.control.get("org", oid)
        a = q["action"]
        k = a["kind"]
        members = self._member_ids(org)
        if k == "pay":
            to_row = work.get("actor", a["to"])
            if not self._payee_kind_ok(work, a["to"]) or to_row is None or to_row["status"] != "active":
                return NA
            q_, r = int(a["qty"]), a["resource"]
            if self._qty(work, oid, r) < q_:
                return INS
            self._set_qty(work, oid, r, self._qty(work, oid, r) - q_)
            self._set_qty(work, a["to"], r, self._qty(work, a["to"], r) + q_)
        elif k == "admit":
            t_ = a["actor"]
            ar = work.get("actor", t_)
            if (self.control.get("muse", t_) is None or ar is None or ar["kind"] != "person" or ar["status"] != "active"
                    or t_ in members or t_ in org["invited"]):
                return NA
            org = dict(org, invited=sorted(org["invited"] + [t_], key=lambda x: x.encode("utf-8")))
            self.control.put("org", oid, org)
            self._org_exp(t_, oid, "invited", None, {"nameB64": org["nameB64"], "charter": org["charter"],
                                                     "members": members}, T, raise_level=True)
        elif k == "expel":
            if a["actor"] not in members:
                return NA
            org = self._drop_member(org, a["actor"])
            self.control.put("org", oid, org)
            for b in self._member_ids(org) + [a["actor"]]:
                self._org_exp(b, oid, "left", None, {"actor": a["actor"], "reason": "EXPELLED"}, T)
        elif k == "wage":
            if len(org["wages"]) >= ORG_MAX_WAGES:
                return NA
            w = {"wageId": org["wageSeq"], "to": a["to"], "resource": a["resource"], "qty": a["qty"],
                 "everyTicks": a["everyTicks"], "nextTick": istr(T + int(a["everyTicks"])), "untilTick": a["untilTick"]}
            self.control.put("org", oid, dict(org, wages=sorted(org["wages"] + [w], key=lambda w_: int(w_["wageId"])),
                                              wageSeq=istr(int(org["wageSeq"]) + 1)))        # C2 S12: never reused
        elif k == "stopWage":
            if a["wageId"] not in [w["wageId"] for w in org["wages"]]:
                return NA
            self.control.put("org", oid, dict(org, wages=[w for w in org["wages"] if w["wageId"] != a["wageId"]]))
        elif k == "charter":
            self.control.put("org", oid, dict(org, charter={"decision": a["decision"], "votingTicks": a["votingTicks"]}))
        elif k == "head":
            if a["actor"] not in members:
                return NA
            self.control.put("org", oid, dict(org, head=a["actor"]))
        elif k == "dissolve":
            self._org_dissolve(oid, work, T)
        else:
            return self._org_contract_act(oid, q, T)
        return None

    def _org_dissolve(self, oid, work, T):
        """C2 S6.6: share the treasury among the members (div n each, the remainder one each in members order),
        then dissolved; the open proposals rejected DISSOLVED."""
        org = self.control.get("org", oid)
        members = self._member_ids(org)
        n = len(members)
        got = {b: {} for b in members}
        if n:
            for r in RESOURCES:
                q_ = self._qty(work, oid, r)
                for idx, b in enumerate(members):
                    give = q_ // n + (1 if idx < q_ % n else 0)
                    if give:
                        self._set_qty(work, oid, r, self._qty(work, oid, r) - give)
                        self._set_qty(work, b, r, self._qty(work, b, r) + give)
                        got[b][r] = istr(give)
        for b in members:
            self._org_exp(b, oid, "dissolved", None, got[b], T)
        org = dict(org, status="dissolved", endTick=istr(T))
        self.control.put("org", oid, org)
        work.put("actor", oid, dict(work.get("actor", oid), status="dissolved"))
        for _, q in sorted(self.control.rows("proposal"), key=lambda kq: kq[1]["proposalId"].encode("utf-8")):
            if q["org"] == oid and q["status"] == "open":
                self.control.put("proposal", q["proposalId"], dict(q, status="rejected", reason="DISSOLVED"))
                self._org_all(org, "rejected", q["proposalId"], "DISSOLVED", T)

    def _org_contract_act(self, oid, q, T):
        """C2 S8.1, S8.2: offer, accept, fulfil, withdraw by the organisation."""
        a = q["action"]
        k = a["kind"]
        if k == "offer":
            b = a["contract"]
            cid = "c/" + H("contract-id", [oid, q["proposalId"]])[:24]
            if (self.control.get("contract", cid) is not None or not self._parties_ok(b["parties"], b["terms"])
                    or self.org_live_contracts(oid) >= ORG_MAX_LIVE_CONTRACTS
                    or T > int(b["acceptBy"])):                                   # C2 S12: T <= acceptBy
                return NA
            c = {"contractId": cid, "proposer": oid, "parties": b["parties"], "terms": b["terms"],
                 "acceptBy": b["acceptBy"], "status": "offered", "reason": None, "accepted": [oid],
                 "activeTick": None, "endTick": None, "termState": ["open"] * len(b["terms"]),
                 "lots": [], "fulfil": [], "withdraw": []}
            self.control.put("contract", cid, c)
            detail = {"proposer": oid, "parties": b["parties"], "acceptBy": b["acceptBy"], "terms": b["terms"]}
            for r in self._write_list(b["parties"], oid):                           # C3 S12
                self._contract_exp(r, cid, "offered", None, detail, T)
            return None
        c = self.control.get("contract", a["contract"])
        if c is None:
            return NA
        cid = c["contractId"]
        if k == "accept":
            if not (c["status"] == "offered" and oid in c["parties"] and oid not in c["accepted"]
                    and T <= int(c["acceptBy"]) and self.org_live_contracts(oid) < ORG_MAX_LIVE_CONTRACTS):
                return NA
            c = dict(c, accepted=sorted(c["accepted"] + [oid], key=lambda x: x.encode("utf-8")))
            self.control.put("contract", cid, c)
            self._all_parties(c, "accepted", None, oid, T)
        elif k == "fulfil":
            i = int(a["term"])
            if not (c["status"] == "active" and i < len(c["terms"]) and c["terms"][i]["kind"] == "deliver"
                    and c["terms"][i]["party"] == oid and c["termState"][i] == "open" and a["term"] not in c["fulfil"]):
                return NA
            self.control.put("contract", cid, dict(c, fulfil=sorted(c["fulfil"] + [a["term"]], key=int)))
        else:
            if not (c["status"] in ("offered", "active") and oid in c["parties"] and oid not in c["withdraw"]):
                return NA
            self.control.put("contract", cid, dict(c, withdraw=sorted(c["withdraw"] + [oid],
                                                                      key=lambda x: x.encode("utf-8"))))
        return None

    # ---- C3: research (inventions, definitions, knowledge) -----------------------------------------------------

    @staticmethod
    def invention_hex(principal, key):
        """C3 S7.5: h = hex24(H("invention-id", [p, key])); inventionId "i/" + h, defId "d/" + h."""
        return H("invention-id", [principal, key])[:24]

    @staticmethod
    def finding_id(method, place, inputs, outputs):
        """C3 S7.1: findingId = hex24(H("finding", [m, k, X, outputs]))."""
        return H("finding", [method, place, inputs, outputs])[:24]

    def open_inventions(self, principal, E):
        """C3 S8.1: invention rows reviewing whose proposing body b has muse[b].owner == p and is active with a body
        and E < body.end (a dead body's proposals are not counted)."""
        n = 0
        for _, inv in self.control.rows("invention"):
            b = inv["actor"]
            if (inv["status"] == "reviewing" and (self.control.get("muse", b) or {}).get("owner") == principal
                    and self._body_alive(b, E)):
                n += 1
        return n

    def knows_of(self, a):
        """The know rows of body a {defId: row} (C3 S7.4)."""
        return {d_: row for (x, d_), row in self.control.rows("know") if x == a}

    def findings_of(self, a):
        """The finding rows of body a {findingId: row} (C3 S7.1)."""
        return {f_: row for (x, f_), row in self.control.rows("finding") if x == a}

    def _research_exp(self, a, event, invention, def_id, detail, T, raise_level=False):
        """C3 S9: the research item, level attention.research (one up for accepted and rejected)."""
        self._append_exp(a, {"kind": "research", "event": event, "invention": invention, "def": def_id,
                             "detail": detail}, T, raise_level)

    def _accept_research_envelope(self, principal, payload, kind, key, digest, t, E):
        """C3 S8.1 / S8.4: steps 3 .. 5 of invent-v1 and forget-v1 (as C2 S5.1)."""
        lim = self.limits
        actor_id = payload["actor"]
        muse = self.control.get("muse", actor_id)
        if muse is None or muse["owner"] != principal or not self._body_alive(actor_id, E):
            return {"code": NA}
        h = self.invention_hex(principal, key)
        if kind == "invent":
            if self.control.get("invention", "i/" + h) is not None:
                return {"code": NA}
        elif payload["def"] is not None:
            if self.control.get("know", [actor_id, payload["def"]]) is None:
                return {"code": NA}
        elif self.control.get("finding", [actor_id, payload["finding"]]) is None:
            return {"code": NA}
        # 4. admission limits: the v2 count of tick E, then (invent-v1) the open inventions of p
        if self.admissions(principal, E) >= int(lim["maxAdmissionsPerPrincipalPerTick"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind == "invent" and self.open_inventions(principal, E) >= MAX_OPEN_INVENTIONS:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        # 5. accept: acceptSeq and principalSeq (no enqueueSeq), the inbox row, the effect in this commit
        before = self.control.copy()
        (accept_seq,) = self._bump("acceptSeq")
        prow = self.control.get("principal", principal) or {"principalId": principal, "seq": "0"}
        principal_seq = istr(int(prow["seq"]) + 1)
        self.control.put("principal", principal, dict(prow, seq=principal_seq))
        self.control.put("inbox", [principal, key], {
            "principalId": principal, "key": key, "kind": kind,
            "payloadDigest": digest, "principalSeq": principal_seq,
            "acceptSeq": accept_seq, "eligibleTick": istr(E), "body": payload})
        if kind == "invent":
            n_method = sum(1 for st in payload["steps"] if st["kind"] == "method")
            decide = E + self.research["reviewTicks"] + self.research["reviewPerStep"] * n_method
            iid = "i/" + h
            self.control.put("invention", iid, {
                "inventionId": iid, "actor": actor_id, "nameB64": payload["nameB64"], "place": payload["place"],
                "inputs": payload["inputs"], "outputs": payload["outputs"], "steps": payload["steps"],
                "openedTick": istr(E), "decideTick": istr(decide), "status": "reviewing", "reasons": [],
                "def": None})
            self._research_exp(actor_id, "submitted", iid, None, {"decideTick": istr(decide)}, t)
        elif payload["def"] is not None:
            self.control.delete("know", [actor_id, payload["def"]])
        else:
            self.control.delete("finding", [actor_id, payload["finding"]])
        record = {
            "commitNo": str(len(self.commits)), "kind": "accept",
            "tickBefore": str(t), "tickAfter": str(t), "cutoff": accept_seq,
            "input": {"principalId": principal, "payloadDigest": digest},
            "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "ACCEPTED", "receipt": self.receipt(principal, key)}

    def review(self, inv, findings, knows, defs, max_known=MAX_KNOWN):
        """C3 S8.2 decision table for one invention row: the reasons, in order (empty: accepted), the methods and the
        flatSteps of the definition.  findings and knows are the proposing body's rows ({id: row}), defs the
        definition rows it knows ({defId: row}); nothing else is read (C3 S8.3)."""
        reasons = []
        place = inv["place"]
        for i, st in enumerate(inv["steps"]):                                            # 1
            if st["kind"] == "method":
                if not any(f["method"] == st["method"] and f["place"] == place and f["inputs"] == st["inputs"]
                           and f["outputs"] == st["outputs"] for f in findings.values()):
                    reasons.append({"code": "NO_EVIDENCE", "step": istr(i), "detail": None})
            elif st["def"] not in knows:
                reasons.append({"code": "UNKNOWN_DEF", "step": istr(i), "detail": None})
            elif defs[st["def"]]["place"] != place:
                reasons.append({"code": "PLACE", "step": istr(i), "detail": None})
        if reasons:                                                                      # 2
            return reasons, None, None
        pool = {r: int(q) for r, q in inv["inputs"].items()}                            # 3
        for i, st in enumerate(inv["steps"]):
            if st["kind"] == "method":
                need = {r: int(q) for r, q in st["inputs"].items()}
                make = {r: int(q) for r, q in st["outputs"].items()}
            else:
                times = int(st["times"])
                need = {r: int(q) * times for r, q in defs[st["def"]]["inputs"].items()}
                make = {r: int(q) * times for r, q in defs[st["def"]]["outputs"].items()}
            short = [r for r in MATERIALS if r in need and pool.get(r, 0) < need[r]]
            if short:
                r = short[0]
                return ([{"code": "FLOW_SHORT", "step": istr(i),
                          "detail": {"resource": r, "need": istr(need[r]), "have": istr(pool.get(r, 0))}}],
                        None, None)
            for r, q in need.items():
                pool[r] = pool.get(r, 0) - q
            for r, q in make.items():
                pool[r] = pool.get(r, 0) + q
        left = {r: istr(q) for r, q in sorted(pool.items()) if q != 0}
        if left != inv["outputs"]:
            return [{"code": "FLOW_END", "step": None, "detail": {"left": left}}], None, None   # 3, 4
        flat = sum(1 if st["kind"] == "method" else int(st["times"]) * int(defs[st["def"]]["flatSteps"])
                   for st in inv["steps"])
        methods = set()
        for st in inv["steps"]:
            if st["kind"] == "method":
                methods.add(st["method"])
            else:
                methods.update(defs[st["def"]]["methods"])
        if flat > MAX_FLAT_STEPS:                                                        # 5
            reasons.append({"code": "TOO_COMPLEX", "step": None, "detail": None})
        mine = c1({"place": place, "inputs": inv["inputs"], "outputs": inv["outputs"], "steps": inv["steps"]})
        for d_id in sorted(knows, key=lambda x: x.encode("utf-8")):                      # 6
            row = defs[d_id]
            if c1({"place": row["place"], "inputs": row["inputs"], "outputs": row["outputs"],
                   "steps": row["steps"]}) == mine:
                reasons.append({"code": "DUPLICATE", "step": None, "detail": {"def": d_id}})
                break
        if len(knows) >= max_known:                                                      # 7
            reasons.append({"code": "LIMIT", "step": None, "detail": None})
        return reasons, sorted(methods, key=lambda x: x.encode("utf-8")), flat

    def _research_phase(self, T):
        """C3 S8.2: inventions reviewing with decideTick <= T in (decideTick, inventionId) order; control rows only (no
        delta), no tick budget."""
        due = sorted((r for _, r in self.control.rows("invention")
                      if r["status"] == "reviewing" and int(r["decideTick"]) <= T),
                     key=lambda r: (int(r["decideTick"]), r["inventionId"].encode("utf-8")))
        for inv in due:
            a = inv["actor"]
            if not self._alive_in(self.state, a, T):
                self.control.put("invention", inv["inventionId"], dict(inv, status="abandoned"))
                continue
            knows = self.knows_of(a)
            defs = {d_: self.control.get("def", d_) for d_ in knows}
            reasons, methods, flat = self.review(inv, self.findings_of(a), knows, defs)
            iid = inv["inventionId"]
            if reasons:
                self.control.put("invention", iid, dict(inv, status="rejected", reasons=reasons))
                self._research_exp(a, "rejected", iid, None, reasons, T, raise_level=True)
                continue
            d_id = "d/" + iid[2:]
            self.control.put("def", d_id, {
                "defId": d_id, "inventor": a, "nameB64": inv["nameB64"], "place": inv["place"],
                "inputs": inv["inputs"], "outputs": inv["outputs"], "steps": inv["steps"], "methods": methods,
                "flatSteps": istr(flat), "createdTick": istr(T), "invention": iid})
            self.control.put("know", [a, d_id], {"actorId": a, "defId": d_id, "tick": istr(T), "via": "invented",
                                                 "contract": None})
            self.control.put("invention", iid, dict(inv, status="accepted", **{"def": d_id}))
            self._research_exp(a, "accepted", iid, d_id, None, T, raise_level=True)

    def admissions(self, principal, eligible_tick):
        """S6.4 step 4: p's inbox rows with eligibleTick == E (commands and cancels)."""
        return sum(1 for _, r in self.control.rows("inbox")
                   if r["principalId"] == principal and int(r["eligibleTick"]) == eligible_tick)

    def accept_raw(self, principal, data):
        """S6.4 (with P2 S7 for config-v1).  The response carries only the code, a detail
        about the input itself (INVALID_DECLARATION), retryAfterTick (BUSY) and the requester's
        own public receipt (ACCEPTED / DUPLICATE): never another principal's
        name or activity and never an internal identifier (S9)."""
        t = self.tick_now
        E = t + 1
        lim = self.limits
        # 1. structure (the raw length is checked before parsing)
        if len(data) > int(lim["maxCommandBytes"]):
            return {"code": INV, "detail": "raw input exceeds maxCommandBytes"}
        try:
            payload = strict_parse(data)
            if self.family == "r14":
                kind = check_structure(payload, lim, self.family, int(self.params["market"]["maxTradeQty"]),
                                       self.muse["maxSpeechBytes"], self.muse["maxRoutineRuns"], E,
                                       self.laws["ticksPerStep"], self.contract_limits)
            else:
                kind = check_structure(payload, lim, self.family)
        except (StrictError, DeclError) as e:
            return {"code": INV, "detail": str(e)}
        if not is_id(principal) or is_reserved_principal(principal):
            # a malformed principal owns no inbox row and no authority row (S12); sys/ ids
            # are reserved for system issuers (profile S6): NOT_AVAILABLE as well
            return {"code": NA}
        key = payload["key"]
        digest = payload_digest(payload)
        # 2. idempotency
        existing = self.control.get("inbox", [principal, key])
        if existing is not None:
            if existing["payloadDigest"] == digest:
                return {"code": "DUPLICATE", "receipt": self.receipt(principal, key)}
            return {"code": "KEY_REUSED"}
        if kind in ORG_KINDS:                                            # C2 S5
            return self._accept_org_envelope(principal, payload, kind, key, digest, t, E)
        if kind in RESEARCH_KINDS:                                       # C3 S8.1, S8.4
            return self._accept_research_envelope(principal, payload, kind, key, digest, t, E)
        if kind in CONTRACT_KINDS:                                       # C1 S4
            return self._accept_contract_envelope(principal, payload, kind, key, digest, t, E)
        # 3. machine authority.  A cancel names a command of the same principal whose
        # order is still pending/waiting and has no pending cancel job yet; not found,
        # no authority and "cannot be cancelled" are one and the same answer.  A config
        # (P2 S7) needs "command" over the actor at E and p must own its muse row.
        if kind in ("command", "config"):
            actor_id, op_name, target_order_id = payload["actor"], "command", None
        else:
            target = self.control.get("inbox", [principal, payload["targetKey"]])
            if target is None or target["kind"] != "command":
                return {"code": NA}
            target_order_id = "o/" + target["acceptSeq"]
            order = self.control.get("order", target_order_id)
            if order["status"] not in LIVE or self._cancel_pending_for(target_order_id):
                return {"code": NA}
            actor_id = order["actorId"]
            op_name = "cancel"
        auth_row = self.control.get("authority", [principal, actor_id])
        if self.family == "r14" and kind == "command":
            if not command_ok(auth_row, payload["plan"], E):                     # C1b S2.2
                return {"code": NA}
        elif not authority_ok(auth_row, op_name, E):
            return {"code": NA}
        if kind == "config":
            muse = self.control.get("muse", actor_id)
            if muse is None or muse["owner"] != principal:
                return {"code": NA}
        # 4. admission limits, p's own rows only, in this order: (a) live orders (commands
        # only; cancels and configs never count), (b) a deferred cancel of p (cancels only),
        # (c) admissions for tick E (commands, cancels and configs)
        if kind == "command" and self.live_orders(principal) >= int(lim["maxLiveOrdersPerPrincipal"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind == "cancel" and self.deferred_cancels(principal, t) >= 1:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if self.admissions(principal, E) >= int(lim["maxAdmissionsPerPrincipalPerTick"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        # 5. reachability (commands only; P2 S7: none for a config).  P3 S10: the first stage job is
        # due at max(E, body.readyTick) (P3 S3.3), and that tick + span must come before expiresTick
        due = self.first_due(payload["actor"], E) if kind == "command" else E
        if kind == "command":
            span = sum(int(st["after"]) for st in payload["plan"])
            if not due + span < int(payload["expiresTick"]):
                return {"code": INV, "detail": "unreachable before expiresTick"}
        # 6. accept: acceptSeq and enqueueSeq are drawn for every accepted input (S6.4 step 6,
        # which P2 S7 leaves as it is: a config consumes an enqueueSeq without making a job).
        # P3 S10: the inbox row keeps eligibleTick E (the admission count of step 4 is unchanged);
        # only the first stage job's dueTick moves (and the public receipt shows it)
        before = self.control.copy()
        accept_seq, enqueue_seq = self._bump("acceptSeq", "enqueueSeq")
        prow = self.control.get("principal", principal)
        if prow is None:
            prow = {"principalId": principal, "seq": "0"}
        principal_seq = istr(int(prow["seq"]) + 1)
        self.control.put("principal", principal, dict(prow, seq=principal_seq))
        issuer = [principal, key]
        self.control.put("inbox", issuer, {
            "principalId": principal, "key": key, "kind": kind,
            "payloadDigest": digest, "principalSeq": principal_seq,
            "acceptSeq": accept_seq, "eligibleTick": istr(E), "body": payload})
        if kind == "command":
            order_id = "o/" + accept_seq
            self.control.put("order", order_id, {
                "orderId": order_id, "issuer": issuer, "actorId": payload["actor"],
                "pc": "0", "stageCount": istr(len(payload["plan"])),
                "status": "pending", "reason": None,
                "expiresTick": payload["expiresTick"], "budgetUsed": "0",
                "resultTick": None, "deltaSeqs": []})
            job_id = "j/" + accept_seq + "/0"
            self.control.put("job", job_id, {
                "jobId": job_id, "kind": "stage", "orderId": order_id, "stage": "0",
                "issuer": issuer, "dueTick": istr(due), "enqueueSeq": enqueue_seq,
                "status": "pending", "outcome": None})
        elif kind == "cancel":
            job_id = "c/" + accept_seq
            self.control.put("job", job_id, {
                "jobId": job_id, "kind": "cancel", "orderId": target_order_id,
                "stage": None, "issuer": issuer, "dueTick": istr(E),
                "enqueueSeq": enqueue_seq, "status": "pending", "outcome": None})
        else:
            # P2 S7: the same commit rewrites the muse row; no order, no job
            muse = dict(self.control.get("muse", actor_id))
            if "attention" in payload:
                muse["attention"] = {k: payload["attention"][k] for k in ATTENTION_KEYS}
            if "routine" in payload:
                r = payload["routine"]
                muse["routine"] = None if r is None else dict({k: r[k] for k in ROUTINE_KEYS}, runs="0",
                                                              failures="0", lastRunTick=None,
                                                              lastOrder=None)          # P3 S5.1
            self.control.put("muse", actor_id, muse)
        record = {
            "commitNo": str(len(self.commits)), "kind": "accept",
            "tickBefore": str(t), "tickAfter": str(t), "cutoff": accept_seq,
            # S8.2: the body travels in the new inbox row's after-image only
            "input": {"principalId": principal, "payloadDigest": digest},
            "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "ACCEPTED", "receipt": self.receipt(principal, key)}

    # ---- P2 S4.2 experience ---------------------------------------------------

    def _append_exp(self, actor_id, item, T, raise_level=False):
        """P2 S4.2 append(a, item): nothing without a muse row; else expSeq += 1 and the row
        exp[a, s] = item + {actorId, seq, tick, attention}.  The level is read from the muse
        row's attention at that moment (P2 S4.2 table).  g1 has no muse table."""
        if self.gen_id != "g2":
            return
        muse = self.control.get("muse", actor_id)
        if muse is None:
            return
        att = muse["attention"]
        kind = item["kind"]
        if kind == "born":
            level = "notify"
        elif kind == "org":
            level = att["org"]                                               # C2 S7
            if raise_level:
                level = {"low": "notify", "notify": "wake", "wake": "wake"}[level]
        elif kind == "contract":
            level = att["contract"]                                          # C1 S7
            if item["event"] == "offered":                                   # C1b S6: one level up
                level = {"low": "notify", "notify": "wake", "wake": "wake"}[level]
        elif kind == "order":
            level = att["orderDone"] if item["status"] == "completed" else att["orderFailed"]
            if item["routine"] and level == "wake":        # P3 S6: a routine order never wakes
                level = "notify"
        elif kind == "daily":
            level = "wake" if int(item["hunger"]) >= int(att["hungerWake"]) else att["daily"]
        elif kind == "heard":
            level = att["heard"]
        elif kind == "research":
            level = att["research"]                                          # C3 S9
            if raise_level:
                level = {"low": "notify", "notify": "wake", "wake": "wake"}[level]
        else:
            level = att["routineStopped"]
        s = istr(int(muse["expSeq"]) + 1)
        self.control.put("muse", actor_id, dict(muse, expSeq=s))
        self.control.put("exp", [actor_id, s], dict(item, actorId=actor_id, seq=s, tick=istr(T), attention=level))

    def _append_order_exp(self, order, T):
        """P2 S4.3: an order of an actor with a muse row has ended (completed, failed, expired
        or cancelled).  P2 S12: orderKey is issuer[1] only when issuer[0] is the body's owner
        (another principal's key is never written into the owner's experience), else null."""
        if self.gen_id != "g2":
            return
        muse = self.control.get("muse", order["actorId"])
        if muse is None:
            return
        own = order["issuer"][0] == muse["owner"]
        a = order["actorId"]
        self._append_exp(a, {
            "kind": "order", "actor": a, "orderKey": order["issuer"][1] if own else None,       # C1b S5.1
            "routine": is_routine_order(order),
            "status": order["status"], "reason": order["reason"], "pc": order["pc"]}, T)
        q = order["issuer"][0]
        if not q.startswith("sys/") and q != muse["owner"]:                                   # C1b S5.2
            for b in sorted((r["actorId"] for _, r in self.control.rows("muse") if r["owner"] == q),
                            key=lambda x: x.encode("utf-8")):
                self._append_exp(b, {"kind": "order", "actor": a, "orderKey": order["issuer"][1], "routine": False,
                                     "status": order["status"], "reason": order["reason"], "pc": order["pc"]}, T)

    # ---- P2 S5 incarnate (admin op) ---------------------------------------------

    def incarnate(self, principal, settlement):
        """P2 S5: makes one person of a settlement's background population a body of
        principal.  Checks in order; a rejection records nothing.  The tick does not advance."""
        if self.gen_id != "g2":
            return {"code": NA}                      # P2 S12: a g1 world has no settlement
        t = self.tick_now
        if not (is_id(principal) and not is_reserved_principal(principal) and is_id(settlement)):   # 1
            return {"code": INV}
        if self.state.get("settlement", settlement) is None:                                          # 2
            return {"code": NA}
        for _, row in self.control.rows("muse"):                                                     # 3
            actor = self.state.get("actor", row["actorId"])
            if row["owner"] == principal and actor is not None and actor["status"] == "active":
                return {"code": "ALREADY_INCARNATE"}
        prow = self.state.get("population", settlement)
        if int(prow["count"]) == 0:                                                                  # 4
            return {"code": "NO_POPULATION"}
        before = self.control.copy()                                                                 # 5
        work = self.state.copy()
        (n,) = self._bump("incarnations")
        a = "m/" + n
        work.put("population", settlement, dict(prow, count=istr(int(prow["count"]) - 1),
                                                incarnated=istr(int(prow["incarnated"]) + 1)))
        work.put("actor", a, {"actorId": a, "kind": "person", "status": "active",
                              "capabilities": list(PERSON_CAPABILITIES)})
        srow = work.get("settlement", settlement)
        work.put("body", a, {"actorId": a, "x": srow["x"], "y": srow["y"], "born": istr(t),
                             "end": istr(min(t + self.muse["lifespanTicks"], INT64_MAX)),   # P2 S12
                             "readyTick": "0"})                                              # P3 S3.1
        for res in RESOURCES:
            work.put("balance", [a, res], {"actorId": a, "resource": res, "qty": "0"})
        work.put("vital", a, {"actorId": a, "fatigue": "0", "hunger": "0", "toolWear": "0"})
        work.put("npc", a, {"actorId": a, "home": settlement, "controller": "external",
                            "traits": {name: istr(g2_draw64(self.seed, "trait", a + ":" + name) % 10)
                                       for name in TRAIT_NAMES}})          # M2 S3.2 draw (M2 S12 ruling)
        self.control.put("authority", [principal, a], {
            "principalId": principal, "actorId": a, "ops": ["cancel", "command"],
            "fromTick": istr(t + 1), "untilTick": None, "revision": "0", "grant": None})   # C1 S3.2
        if self.control.get("principal", principal) is None:
            self.control.put("principal", principal, {"principalId": principal, "seq": "0"})
        self.control.put("muse", a, {"actorId": a, "owner": principal, "expSeq": "0", "routine": None,
                                     "attention": dict(DEFAULT_ATTENTION)})
        self._append_exp(a, {"kind": "born", "settlementId": settlement, "x": srow["x"], "y": srow["y"]}, t)
        job_id = "sys/incarnate/" + n
        (delta_seq,) = self._bump("deltaSeq")
        delta = {
            "deltaSeq": delta_seq, "tick": istr(t), "execIndex": "0", "class": "S",
            "cause": {"jobId": job_id, "orderId": None, "stage": None},
            "rules": self.rules, "ops": [],
            "changes": change_items(self.state, work),
            "rng": []}
        self.deltas.append(delta)
        self.state = work
        record = {
            "commitNo": str(len(self.commits)), "kind": "incarnate",
            "tickBefore": str(t), "tickAfter": str(t),
            "cutoff": self.counters()["acceptSeq"],
            "input": {"principalId": principal, "settlementId": settlement},
            "executed": [{"jobId": job_id, "outcome": "ok", "reason": None, "deltaSeq": delta_seq}],
            "deltas": [delta_digest(delta)],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "INCARNATED"}

    # ---- S7 op semantics (on a working copy of the state domain) -----------

    def _apply_op(self, work, actor_id, op, T=None, events=None):
        """Apply one op to work.  Returns None on success or the failure reason.
        T is the tick being executed (M1: the day of T settles natural stock).  events is
        None for the stage-0 dry run; in the real execution a SAY adds its "heard" items to it
        (P2 S6: they are appended only by the real execution, once the stage has succeeded)."""
        actor = work.get("actor", actor_id)
        real = events is not None                 # P3 S3.2: the pace only in step 5
        if op["kind"] == "SAY":
            return self._apply_say(work, actor_id, op, events)
        if op["kind"] == "WORK":
            return self._apply_work(work, actor_id, actor, op, T, real)
        if op["kind"] == "CRAFT":
            return self._apply_craft(work, actor_id, actor, T, real)
        if op["kind"] in ("SELL", "BUY"):
            return self._apply_trade(work, actor_id, actor, op)
        if op["kind"] == "ASSAY":                                         # C3 S6
            return self._apply_assay(work, actor_id, actor, T, events)
        if op["kind"] == "EXPERIMENT":
            return self._apply_experiment(work, actor_id, actor, op, T, events)
        if op["kind"] == "APPLY":
            return self._apply_apply(work, actor_id, actor, op, T, events)
        if op["kind"] == "MOVE":
            if actor is None or "move" not in actor["capabilities"]:
                return NA
            body = work.get("body", actor_id)
            if body is None:
                return NA
            tx, ty = int(op["toX"]), int(op["toY"])
            if abs(tx - int(body["x"])) + abs(ty - int(body["y"])) != 1:
                return NA
            cell = work.get("cell", op["toX"] + "," + op["toY"])
            if cell is None or cell["passable"] is not True:
                return NA
            if real and self.gen_id == "g2":
                if T < int(body["readyTick"]):                            # P3 S3.2
                    return "PACE"
                work.put("body", actor_id, dict(body, x=op["toX"], y=op["toY"],
                                                readyTick=istr(min(T + self.laws["ticksPerStep"], INT64_MAX))))   # P3 S10
                return None
            work.put("body", actor_id, dict(body, x=op["toX"], y=op["toY"]))
            return None
        # TRANSFER
        if actor is None or "transfer" not in actor["capabilities"]:
            return NA
        to = op["to"]
        to_row = work.get("actor", to)
        if to_row is None or to == actor_id:
            return NA
        if self.family == "r14" and to_row["kind"] == "escrow":
            return NA                     # C1 S12: only the contract phase moves resources into an escrow
        if self.family == "r14" and to_row["kind"] == "org" and to_row["status"] == "dissolved":
            return NA                     # C2 S4.2: a dissolved organisation takes no TRANSFER
        res = op["resource"]
        qty = int(op["qty"])
        src = work.get("balance", [actor_id, res])
        if src is None or int(src["qty"]) < qty:
            return "INSUFFICIENT"
        dst = work.get("balance", [to, res])
        dst_qty = int(dst["qty"]) if dst is not None else 0
        if dst_qty + qty > INT64_MAX:
            return NA
        work.put("balance", [actor_id, res], dict(src, qty=istr(int(src["qty"]) - qty)))
        if dst is None:
            dst = {"actorId": to, "resource": res, "qty": "0"}
        work.put("balance", [to, res], dict(dst, qty=istr(dst_qty + qty)))
        return None

    def _try_ops(self, work, actor_id, ops, T=None, events=None):
        for op in ops:
            reason = self._apply_op(work, actor_id, op, T, events)
            if reason is not None:
                return reason
        return None

    def _apply_say(self, work, actor_id, op, events):
        """P2 S6 SAY: NOT_AVAILABLE without a body; state is unchanged.  Hearers: every other
        actor with a muse row that is active, has a body and stands within Chebyshev distance
        hearRadius of the speaker (positions in the working copy at this moment), in actorId
        byte order; each gets a "heard" item with the speaker's position."""
        body = work.get("body", actor_id)
        if body is None:
            return NA
        if events is None:                      # the stage-0 dry run appends nothing
            return None
        sx, sy = int(body["x"]), int(body["y"])
        radius = self.muse["hearRadius"]
        for aid in sorted((row["actorId"] for _, row in self.control.rows("muse")),
                          key=lambda x: x.encode("utf-8")):
            if aid == actor_id:
                continue
            actor = work.get("actor", aid)
            hb = work.get("body", aid)
            if actor is None or actor["status"] != "active" or hb is None:
                continue
            if max(abs(int(hb["x"]) - sx), abs(int(hb["y"]) - sy)) <= radius:
                events.append((aid, {"kind": "heard", "speaker": actor_id, "x": body["x"], "y": body["y"],
                                     "textB64": op["textB64"]}))
        return None

    # ---- M1 S5 natural stock, S6 WORK and CRAFT ------------------------------

    def site_avail(self, row, T):
        """M1 S5: avail(T) of a site row (lazy evaluation; nothing is written)."""
        stock, as_of = int(row["stock"]), int(row["asOfDay"])
        day = self.calendar.day(T)
        lw = self.laws
        if row["kind"] == "field":
            if stock >= lw["fieldCap"]:
                return stock
            return min(lw["fieldCap"],
                       stock + lw["fieldGrowth"] * self.calendar.growing_days(as_of, day))
        if row["kind"] == "woodlot":
            if stock >= lw["timberCap"]:
                return stock
            return min(lw["timberCap"], stock + lw["timberGrowth"] * (day - as_of))
        return stock

    @staticmethod
    def _qty(work, actor_id, res):
        row = work.get("balance", [actor_id, res])
        return int(row["qty"]) if row is not None else 0

    @staticmethod
    def _set_qty(work, actor_id, res, qty):
        row = work.get("balance", [actor_id, res])
        if row is None:
            row = {"actorId": actor_id, "resource": res, "qty": "0"}
        work.put("balance", [actor_id, res], dict(row, qty=istr(qty)))

    @staticmethod
    def _ledger_add(work, res, side, field, amount):
        """ledger[res][side][field] += amount; None when the result leaves IntString."""
        row = work.get("ledger", res)
        value = int(row[side][field]) + amount
        if value > INT64_MAX:
            return None
        return dict(row, **{side: dict(row[side], **{field: istr(value)})})

    def _pace_and_fatigue(self, work, actor_id, body, T, real):
        """P3 S3.2 and S4, right after an op's NOT_AVAILABLE checks: PACE (step 5 only) when
        T < body.readyTick, then EXHAUSTED when vital.fatigue >= fatigueMax (step 4 too)."""
        if real and T < int(body["readyTick"]):
            return "PACE"
        vital = work.get("vital", actor_id)
        if vital is not None and int(vital["fatigue"]) >= self.laws["fatigueMax"]:
            return "EXHAUSTED"
        return None

    def _apply_work(self, work, actor_id, actor, op, T, real=False):
        """M1 S6 WORK, checks in table order on the working copy; P3 S3.2 / S4 after the
        NOT_AVAILABLE checks; a WORK of step 5 sets readyTick = T + 1."""
        if actor is None or "work" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None or body["x"] + "," + body["y"] != op["site"]:
            return NA
        site = work.get("site", op["site"])
        if site is None:
            return NA
        reason = self._pace_and_fatigue(work, actor_id, body, T, real)
        if reason is not None:
            return reason
        stock = self.site_avail(site, T)                  # settle first ...
        if stock == 0:
            return "DEPLETED"
        kind = site["kind"]
        res = SITE_RESOURCE[kind]
        tools = self._qty(work, actor_id, "tools")
        used = tools >= 1
        y = self.laws[SITE_YIELD[kind]] + (self.laws["toolBonus"] if used else 0)
        q = min(stock, y)
        have = self._qty(work, actor_id, res)
        harvested = self._ledger_add(work, res, "sources", "harvest", q)
        if have + q > INT64_MAX or harvested is None:     # receiver range (v2 TRANSFER rule)
            return NA
        vital = work.get("vital", actor_id)
        if vital is None or int(vital["fatigue"]) + 1 > INT64_MAX:
            return NA
        # ... then apply
        work.put("site", op["site"], dict(site, stock=istr(stock - q),
                                          asOfDay=istr(self.calendar.day(T))))
        self._set_qty(work, actor_id, res, have + q)
        work.put("ledger", res, harvested)
        wear = int(vital["toolWear"])
        if used:
            wear += 1
            if wear == self.laws["toolLife"]:
                worn = self._ledger_add(work, "tools", "sinks", "wear", 1)
                if worn is None:
                    return NA
                self._set_qty(work, actor_id, "tools", tools - 1)
                work.put("ledger", "tools", worn)
                wear = 0
        # M2 S4: a successful WORK tires the actor by 1
        work.put("vital", actor_id, dict(vital, toolWear=istr(wear),
                                         fatigue=istr(int(vital["fatigue"]) + 1)))
        if real:                                                          # P3 S3.2
            work.put("body", actor_id, dict(work.get("body", actor_id), readyTick=istr(min(T + 1, INT64_MAX))))   # P3 S10
        return None

    @staticmethod
    def _is_centre(work, x, y):
        """M2 S3.1 / S4: a settlement centre is a row of the settlement table."""
        return any(row["x"] == x and row["y"] == y for _, row in work.rows("settlement"))

    def _apply_craft(self, work, actor_id, actor, T=None, real=False):
        """M1 S6 CRAFT (recipe "tools"), checks in table order on the working copy; P3 S3.2 / S4
        after the NOT_AVAILABLE checks; a CRAFT of step 5 sets readyTick = T + 1."""
        if actor is None or "craft" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None or not self._is_centre(work, body["x"], body["y"]):
            return NA
        reason = self._pace_and_fatigue(work, actor_id, body, T, real)
        if reason is not None:
            return reason
        wood = self._qty(work, actor_id, "wood")
        ore = self._qty(work, actor_id, "ore")
        if wood < 2 or ore < 1:
            return "INSUFFICIENT"
        tools = self._qty(work, actor_id, "tools")
        wood_sink = self._ledger_add(work, "wood", "sinks", "craft", 2)
        ore_sink = self._ledger_add(work, "ore", "sinks", "craft", 1)
        tools_src = self._ledger_add(work, "tools", "sources", "craft", 1)
        if tools + 1 > INT64_MAX or None in (wood_sink, ore_sink, tools_src):
            return NA
        vital = work.get("vital", actor_id)
        if vital is None or int(vital["fatigue"]) + 1 > INT64_MAX:
            return NA
        self._set_qty(work, actor_id, "wood", wood - 2)
        self._set_qty(work, actor_id, "ore", ore - 1)
        self._set_qty(work, actor_id, "tools", tools + 1)
        work.put("ledger", "wood", wood_sink)
        work.put("ledger", "ore", ore_sink)
        work.put("ledger", "tools", tools_src)
        work.put("vital", actor_id, dict(vital, fatigue=istr(int(vital["fatigue"]) + 1)))  # M2 S4
        if real:                                                          # P3 S3.2
            work.put("body", actor_id, dict(work.get("body", actor_id), readyTick=istr(min(T + 1, INT64_MAX))))   # P3 S10
        return None

    # ---- C3 S5, S6: the body's place, ASSAY, EXPERIMENT, APPLY -------------------------------------------

    @staticmethod
    def place_of(work, x, y):
        """C3 S5: ("centre", None) on a settlement's centre, else (kind, grade) of the site row "x,y", else None."""
        if any(row["x"] == x and row["y"] == y for _, row in work.rows("settlement")):
            return ("centre", None)
        site = work.get("site", x + "," + y)
        return (site["kind"], int(site["grade"])) if site is not None else None

    def _tire(self, work, actor_id, T, real):
        """C3 S6: a successful ASSAY / EXPERIMENT / APPLY: vital.fatigue + 1 and (step 5) readyTick = T + 1; the
        caller has checked the range."""
        vital = work.get("vital", actor_id)
        work.put("vital", actor_id, dict(vital, fatigue=istr(int(vital["fatigue"]) + 1)))
        if real:
            work.put("body", actor_id, dict(work.get("body", actor_id), readyTick=istr(min(T + 1, INT64_MAX))))

    def _fatigue_room(self, work, actor_id):
        vital = work.get("vital", actor_id)
        return vital is not None and int(vital["fatigue"]) + 1 <= INT64_MAX

    def _apply_assay(self, work, actor_id, actor, T, events):
        """C3 S6.1 ASSAY: NOT_AVAILABLE (no "work", no body, not on a field, mine or woodlot), PACE, EXHAUSTED; an
        "assayed" item in the real execution."""
        real = events is not None
        if actor is None or "work" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None:
            return NA
        pl = self.place_of(work, body["x"], body["y"])
        if pl is None or pl[0] not in ("field", "mine", "woodlot"):
            return NA
        reason = self._pace_and_fatigue(work, actor_id, body, T, real)
        if reason is not None:
            return reason
        if not self._fatigue_room(work, actor_id):
            return NA
        self._tire(work, actor_id, T, real)
        if real:
            events.append((actor_id, {"kind": "research", "event": "assayed", "invention": None, "def": None,
                                      "detail": {"x": body["x"], "y": body["y"], "kind": pl[0], "grade": istr(pl[1])}}))
        return None

    @staticmethod
    def experiment_outcome(law, place, grade, X):
        """C3 S6.2: (outcome, took, short, times, outputs) of inputs X at a place (kind, grade) under law (or None)."""
        active = sorted((r for r in X if law is not None and r in law["inputs"]), key=lambda r: r.encode("utf-8"))
        if law is None or not active:
            return "none", [], [], 0, {}
        if place != "centre" and grade < int(law["minGrade"]):
            return "faint", [], [], 0, {}
        if all(r in X and int(X[r]) >= int(q) for r, q in law["inputs"].items()):
            n = min(int(X[r]) // int(q) for r, q in law["inputs"].items())
            return "complete", [], [], n, {r: istr(n * int(q)) for r, q in law["outputs"].items()}
        return "partial", active, [r for r in active if int(X[r]) < int(law["inputs"][r])], 0, {}

    def _apply_experiment(self, work, actor_id, actor, op, T, events):
        """C3 S6.1 EXPERIMENT: NOT_AVAILABLE (no "craft", no body, no place), PACE, EXHAUSTED, INSUFFICIENT; every
        input consumed (sinks.experiment); the finding row (complete) and the "observed" item in the real execution."""
        real = events is not None
        if actor is None or "craft" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None:
            return NA
        pl = self.place_of(work, body["x"], body["y"])
        if pl is None:
            return NA
        reason = self._pace_and_fatigue(work, actor_id, body, T, real)
        if reason is not None:
            return reason
        X = op["inputs"]
        if any(self._qty(work, actor_id, r) < int(q) for r, q in X.items()):
            return INS
        ledgers = {}
        for r, q in X.items():
            row = self._ledger_add(work, r, "sinks", "experiment", int(q))
            if row is None:
                return NA
            ledgers[r] = row
        if not self._fatigue_room(work, actor_id):
            return NA
        for r, q in X.items():
            self._set_qty(work, actor_id, r, self._qty(work, actor_id, r) - int(q))
            work.put("ledger", r, ledgers[r])
        self._tire(work, actor_id, T, real)
        if real:
            m, k = op["method"], pl[0]
            outcome, took, short, n, outputs = self.experiment_outcome(work.get("law", [m, k]), k, pl[1], X)
            fid = None
            if outcome == "complete":
                fid = self.finding_id(m, k, X, outputs)
                if self.control.get("finding", [actor_id, fid]) is None:
                    if len(self.findings_of(actor_id)) < MAX_FINDINGS:
                        events.append(("@finding", [actor_id, fid], {
                            "actorId": actor_id, "findingId": fid, "method": m, "place": k, "inputs": X,
                            "outputs": outputs, "x": body["x"], "y": body["y"], "tick": istr(T)}))
                    else:
                        fid = None
            events.append((actor_id, {"kind": "research", "event": "observed", "invention": None, "def": None,
                                      "detail": {"method": m, "place": k, "x": body["x"], "y": body["y"], "inputs": X,
                                                 "outcome": outcome, "took": took, "short": short, "times": istr(n),
                                                 "outputs": outputs, "finding": fid}}))
        return None

    def _apply_apply(self, work, actor_id, actor, op, T, events):
        """C3 S6.1 APPLY: NOT_AVAILABLE (no "craft", no body, no know row, the place is not def.place), PACE,
        EXHAUSTED, INSUFFICIENT, NO_REACTION (S6.3), the receiver's range (NOT_AVAILABLE); the inputs taken
        (sinks.transform), then the outputs given (sources.transform), gross."""
        real = events is not None
        if actor is None or "craft" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None:
            return NA
        d = self.control.get("def", op["def"])
        if self.control.get("know", [actor_id, op["def"]]) is None or d is None:
            return NA
        pl = self.place_of(work, body["x"], body["y"])
        if pl is None or pl[0] != d["place"]:
            return NA
        reason = self._pace_and_fatigue(work, actor_id, body, T, real)
        if reason is not None:
            return reason
        if any(self._qty(work, actor_id, r) < int(q) for r, q in d["inputs"].items()):
            return INS
        k = d["place"]
        for m in d["methods"]:                                                   # S6.3
            law = work.get("law", [m, k])
            if law is None or (k != "centre" and pl[1] < int(law["minGrade"])):
                return "NO_REACTION"
        held = {r: self._qty(work, actor_id, r) for r in set(d["inputs"]) | set(d["outputs"])}
        for r, q in d["inputs"].items():
            held[r] -= int(q)
        for r, q in d["outputs"].items():
            held[r] += int(q)
        ledgers = {}
        for r, q in d["inputs"].items():
            ledgers[r] = self._ledger_add(work, r, "sinks", "transform", int(q))
            if ledgers[r] is None:
                return NA
        for r, q in d["outputs"].items():
            base = ledgers.get(r) or work.get("ledger", r)
            value = int(base["sources"]["transform"]) + int(q)
            if value > INT64_MAX:
                return NA
            ledgers[r] = dict(base, sources=dict(base["sources"], transform=istr(value)))
        if any(v > INT64_MAX for v in held.values()) or not self._fatigue_room(work, actor_id):
            return NA
        for r, v in held.items():
            self._set_qty(work, actor_id, r, v)
        for r, row in ledgers.items():
            work.put("ledger", r, row)
        self._tire(work, actor_id, T, real)
        return None

    # ---- M3 S4, S5 prices and trade -----------------------------------------

    def bid_of(self, ask):
        """M3 S4: bid = max(1, ask x bidPerMille div 1000)."""
        return max(1, ask * self.market["bidPerMille"] // 1000)

    def depth_of(self, work, sid, prices):
        """M3 S4 with M5 S4: the published depth of market sid at the given ask prices:
        bidDepth = min(coin_s div bid, max(0, 2 x target - r_s)) (the market buys no more
        once its stock reaches twice the target), askDepth = r_s (a missing balance row
        counts 0)."""
        coin = self._qty(work, sid, "coin")
        return ({r: min(coin // self.bid_of(int(prices[r])),
                        max(0, 2 * self.market["target"][r] - self._qty(work, sid, r))) for r in TRADE_RESOURCES},
                {r: self._qty(work, sid, r) for r in TRADE_RESOURCES})

    @staticmethod
    def _centre_at(work, x, y):
        """The settlement whose centre is (x, y), or None (M3 S5)."""
        for _, row in work.rows("settlement"):
            if row["x"] == x and row["y"] == y:
                return row["settlementId"]
        return None

    def _apply_trade(self, work, actor_id, actor, op):
        """M3 S5 SELL / BUY with the market of the settlement whose centre the body is on;
        checks in table order on the working copy.  Prices are the market row's."""
        if actor is None or "trade" not in actor["capabilities"]:
            return NA
        body = work.get("body", actor_id)
        if body is None:
            return NA
        s = self._centre_at(work, body["x"], body["y"])
        if s is None:
            return NA
        r, qty = op["resource"], int(op["qty"])
        ask = int(work.get("market", s)["prices"][r])
        mine_r, mine_coin = self._qty(work, actor_id, r), self._qty(work, actor_id, "coin")
        mkt_r, mkt_coin = self._qty(work, s, r), self._qty(work, s, "coin")
        if op["kind"] == "SELL":
            amount = self.bid_of(ask) * qty
            if mine_r < qty:
                return "INSUFFICIENT"
            if mkt_coin < amount:
                return "MARKET_EMPTY"
            if qty > max(0, 2 * self.market["target"][r] - mkt_r):      # M5 S4: the buy ceiling
                return "MARKET_EMPTY"
            new = {(actor_id, r): mine_r - qty, (actor_id, "coin"): mine_coin + amount,
                   (s, r): mkt_r + qty, (s, "coin"): mkt_coin - amount}
        else:
            amount = ask * qty
            if mine_coin < amount:
                return "INSUFFICIENT"
            if mkt_r < qty:
                return "MARKET_EMPTY"
            new = {(actor_id, "coin"): mine_coin - amount, (actor_id, r): mine_r + qty,
                   (s, r): mkt_r - qty, (s, "coin"): mkt_coin + amount}
        if any(v > INT64_MAX for v in new.values()):              # range, after the others
            return NA
        for (a, res), q in new.items():
            self._set_qty(work, a, res, q)
        return None

    # ---- M1 S7 daily system job ------------------------------------------------

    def _run_daily(self, T, executed, delta_digests):
        """sys/day/<day(T)>: runs before every order job of a day-start tick, costs no
        tick budget, always makes exactly one delta (execIndex "0")."""
        d = self.calendar.day(T)
        job_id = "sys/day/%d" % d
        work = self.state.copy()
        persons = sorted((row for _, row in work.rows("actor")
                          if row["kind"] == "person" and row["status"] == "active"),
                         key=lambda row: row["actorId"].encode("utf-8"))
        ate, paid = {}, {}
        for person in persons:
            aid = person["actorId"]
            vital = work.get("vital", aid)
            grain = self._qty(work, aid, "grain")
            ate[aid] = grain >= 1
            if grain >= 1:
                eaten = self._ledger_add(work, "grain", "sinks", "eat", 1)
                if eaten is None:
                    raise OverflowError("grain.sinks.eat leaves the IntString range")
                self._set_qty(work, aid, "grain", grain - 1)
                work.put("ledger", "grain", eaten)
                hunger = 0
            else:
                hunger = min(self.laws["hungerMax"], int(vital["hunger"]) + 1)
            # M2 S4: after the meal, fatigue recovers (same delta)
            fatigue = max(0, int(vital["fatigue"]) - self.laws["fatigueRecovery"])
            work.put("vital", aid, dict(vital, hunger=istr(hunger), fatigue=istr(fatigue)))
        # M5 S3 (replacing M4 S5): persons in actorId byte order pay min(c, head + c x
        # wealthPerMille div 1000) of their coin c to the home settlement's actor
        for person in persons:
            aid = person["actorId"]
            coin = self._qty(work, aid, "coin")
            pay = min(coin, self.tax_head + coin * self.tax_wealth // 1000)
            paid[aid] = pay
            if pay > 0:
                home = work.get("npc", aid)["home"]
                self._set_qty(work, aid, "coin", coin - pay)
                self._set_qty(work, home, "coin", self._qty(work, home, "coin") + pay)
        # P2 S4.3: after the tax, before the population, a "daily" item for every person with a
        # muse row (actorId byte order) that took part in the day's meal (an active person)
        for aid in sorted((row["actorId"] for _, row in self.control.rows("muse")),
                          key=lambda x: x.encode("utf-8")):
            if aid not in ate:
                continue
            vital = work.get("vital", aid)
            self._append_exp(aid, {"kind": "daily", "ate": ate[aid], "hunger": vital["hunger"],
                                   "fatigue": vital["fatigue"], "taxPaid": istr(paid[aid])}, T)
        # M5 S4a: the background population works its settlement's fields, then M4 S6
        self._run_production(work, T)
        self._run_population(work, d)
        # M3 S6: price adjustment, settlements in byte order, resources grain, ore, tools, wood
        pmin, pmax = self.market["priceMin"], self.market["priceMax"]
        for sid in sorted((row["settlementId"] for _, row in work.rows("settlement")),
                          key=lambda x: x.encode("utf-8")):
            mrow = work.get("market", sid)
            prices = dict(mrow["prices"])
            for r in TRADE_RESOURCES:
                I, G, p_ = self._qty(work, sid, r), self.market["target"][r], int(prices[r])
                if I < G:
                    p_ = min(pmax, p_ + max(1, p_ * (G - I) // (10 * G)))
                    # M4 S8a: at most the price whose bid the market can pay for its shortfall
                    c = self._qty(work, sid, "coin") // (G - I)
                    a = max(pmin, min(pmax, c * 1000 // self.market["bidPerMille"]))
                    p_ = max(pmin, min(p_, a))
                elif I > G:
                    p_ = max(pmin, p_ - max(1, p_ * (I - G) // (10 * G)))
                prices[r] = istr(p_)
            work.put("market", sid, dict(mrow, prices=prices))
        # M4 S7: rumours, after the prices; control rows only
        self._run_rumours(work, d, T)
        (delta_seq,) = self._bump("deltaSeq")
        delta = {
            "deltaSeq": delta_seq, "tick": istr(T), "execIndex": istr(len(executed)),
            "class": "V",
            "cause": {"jobId": job_id, "orderId": None, "stage": None},
            "rules": self.rules, "ops": [],
            "changes": change_items(self.state, work),
            "rng": []}
        self.deltas.append(delta)
        delta_digests.append(delta_digest(delta))
        self.state = work
        executed.append({"jobId": job_id, "outcome": "ok", "reason": None, "deltaSeq": delta_seq})

    def _run_production(self, work, T):
        """M5 S4a with S4b: before the population's meals, settlements in settlementId byte
        order work their own field sites.  w0 = (count x workPerMille + 999) div 1000, halved
        (rounded up) when the settlement holds no tools; the granary cap want = min(w0, max(0,
        2 target[grain] - grain + need)).  Fields in key (C1 byte) order: each site is settled
        (M1 S5), gives q = min(want - got, avail) and is rewritten only when q >= 1; the total
        goes to the settlement actor's grain and grain.sources.harvest.  If the settlement held
        tools, toolAcc += count x toolWearPerMille and k = min(toolAcc div 1000, tools) tools wear
        out (tools.sinks.wear), toolAcc -= 1000 k, then toolAcc = min(toolAcc, 999)."""
        d = self.calendar.day(T)
        pp = self.population
        sids = sorted((row["settlementId"] for _, row in work.rows("settlement")),
                      key=lambda x: x.encode("utf-8"))
        fields = {}
        for key, row in work.rows("site"):
            if row["kind"] == "field":
                fields.setdefault(row["settlement"], []).append(key)
        for sid in sids:
            prow = work.get("population", sid)
            count = int(prow["count"])
            need = (count * pp["grainPerMille"] + 999) // 1000
            w0 = (count * pp["workPerMille"] + 999) // 1000
            tools = self._qty(work, sid, "tools")
            if tools == 0:
                w0 = (w0 + 1) // 2
            grain = self._qty(work, sid, "grain")
            want = min(w0, max(0, 2 * self.market["target"]["grain"] - grain + need))
            got = 0
            for key in sorted(fields.get(sid, []), key=lambda k: c1(k)):
                if got == want:
                    break
                site = work.get("site", key)
                avail = self.site_avail(site, T)
                q = min(want - got, avail)
                if q >= 1:
                    work.put("site", key, dict(site, stock=istr(avail - q), asOfDay=istr(d)))
                    got += q
            if got > 0:
                harvested = self._ledger_add(work, "grain", "sources", "harvest", got)
                if harvested is None:
                    raise OverflowError("grain.sources.harvest leaves the IntString range")
                work.put("ledger", "grain", harvested)
                self._set_qty(work, sid, "grain", grain + got)
            if tools >= 1:                                       # M5 S4b: tool wear
                acc = int(prow["toolAcc"]) + count * pp["toolWearPerMille"]
                k = min(acc // 1000, tools)
                if k > 0:
                    worn = self._ledger_add(work, "tools", "sinks", "wear", k)
                    if worn is None:
                        raise OverflowError("tools.sinks.wear leaves the IntString range")
                    work.put("ledger", "tools", worn)
                    self._set_qty(work, sid, "tools", tools - k)
                acc = min(acc - k * 1000, 999)
                work.put("population", sid, dict(prow, toolAcc=istr(acc)))

    def _run_population(self, work, d):
        """M4 S6: every settlement's meal first (settlementId byte order; the need rounded
        up), then per settlement death, birth (accumulated in birthAcc, capped at max - count,
        only with count >= 1) and migration (capped at max - u.count), settlementId byte order.
        Migrants do not join the destination's meal of the day (the meals are over); a
        destination handled later in the second pass counts them (M4 S12)."""
        pp = self.population
        sids = sorted((row["settlementId"] for _, row in work.rows("settlement")),
                      key=lambda x: x.encode("utf-8"))
        for sid in sids:                                          # 1. meals
            row = work.get("population", sid)
            need = (int(row["count"]) * pp["grainPerMille"] + 999) // 1000
            grain = self._qty(work, sid, "grain")
            eat = min(need, grain)
            if eat > 0:
                eaten = self._ledger_add(work, "grain", "sinks", "eat", eat)
                if eaten is None:
                    raise OverflowError("grain.sinks.eat leaves the IntString range")
                work.put("ledger", "grain", eaten)
                self._set_qty(work, sid, "grain", grain - eat)
            hunger_days = int(row["hungerDays"]) + 1 if eat < need else 0
            work.put("population", sid, dict(row, hungerDays=istr(hunger_days)))
        for sid in sids:                                          # 2.-4.
            row = dict(work.get("population", sid))
            count, hunger_days = int(row["count"]), int(row["hungerDays"])
            if hunger_days >= pp["starveDays"] and count >= 1:    # 2. death
                k = min(count, max(1, count * pp["deathPerMille"] // 1000))
                count -= k
                row["deaths"] = istr(int(row["deaths"]) + k)
            if hunger_days == 0 and d % pp["birthEveryDays"] == 0 and count >= 1:   # 3. birth
                acc = int(row["birthAcc"]) + count * pp["birthPerMille"]
                b = min(acc // 1000, pp["max"] - count)
                row["birthAcc"] = istr(acc % 1000)
                if pp["woodPerBirth"] >= 1:                       # M5 S4b: a birth needs wood
                    wood = self._qty(work, sid, "wood")
                    b = min(b, wood // pp["woodPerBirth"])
                    if b > 0:
                        built = self._ledger_add(work, "wood", "sinks", "build", b * pp["woodPerBirth"])
                        if built is None:
                            raise OverflowError("wood.sinks.build leaves the IntString range")
                        work.put("ledger", "wood", built)
                        self._set_qty(work, sid, "wood", wood - b * pp["woodPerBirth"])
                count += b
                row["births"] = istr(int(row["births"]) + b)
            row["count"] = istr(count)
            work.put("population", sid, row)
            if hunger_days >= pp["migrateDays"]:                  # 4. migration
                m = count * pp["migratePerMille"] // 1000
                if m >= 1:
                    own = self._qty(work, sid, "grain")
                    dests = sorted((u for u in sids if u != sid and self._qty(work, u, "grain") > own),
                                   key=lambda u: (-self._qty(work, u, "grain"), u.encode("utf-8")))
                    if dests:
                        u = dests[0]
                        m = min(m, pp["max"] - int(work.get("population", u)["count"]))
                        work.put("population", sid, dict(row, count=istr(count - m),
                                                         migratedOut=istr(int(row["migratedOut"]) + m)))
                        urow = work.get("population", u)
                        work.put("population", u, dict(urow, count=istr(int(urow["count"]) + m),
                                                       migratedIn=istr(int(urow["migratedIn"]) + m)))

    def centre_distance(self, host, about, work):
        """M3 S7.3 / M4 S7: whole-map BFS steps between two settlement centres, or None."""
        key = (host, about)
        if key not in self._centre_dist:
            h, u = work.get("settlement", host), work.get("settlement", about)
            start, goal = (int(h["x"]), int(h["y"])), (int(u["x"]), int(u["y"]))
            passable = {}
            for _, cell in work.rows("cell"):
                passable[int(cell["x"]), int(cell["y"])] = cell["passable"] is True
            dist, _ = self._bfs(start, lambda n: passable.get(n, False))
            self._centre_dist[key] = dist.get(goal)
        return self._centre_dist[key]

    def _run_rumours(self, work, d, T):
        """M4 S7: board[host, about] for host != about in (host, about) byte order, every
        max(1, dist div cellsPerDay) days, from about's prices after the adjustment and its
        depth after the tax and the population (control rows only)."""
        if self.cells_per_day == 0:                       # M4 S2: rumours switched off
            return
        sids = sorted((row["settlementId"] for _, row in work.rows("settlement")),
                      key=lambda x: x.encode("utf-8"))
        for host in sids:
            for about in sids:
                if host == about:
                    continue
                dist = self.centre_distance(host, about, work)
                if dist is None:
                    continue
                if d % max(1, dist // self.cells_per_day) != 0:
                    continue
                srow = work.get("settlement", about)
                prices = dict(work.get("market", about)["prices"])
                bid_depth, ask_depth = self.depth_of(work, about, prices)
                self.control.put("board", [host, about], {
                    "host": host, "about": about, "x": srow["x"], "y": srow["y"], "prices": prices,
                    "bidDepth": {r: istr(v) for r, v in bid_depth.items()},
                    "askDepth": {r: istr(v) for r, v in ask_depth.items()}, "seenAt": istr(T)})

    # ---- M2 S6 / M3 S7 the Controller: perception, beliefs, distance, choice, order ---

    def perceive(self, state, actor_id, T, beliefs, boards=None):
        """M2 S6.2 + M3 S7.1: the perception view, the only input of decide().  state is a
        Tables of the state domain (the engine's, or a test's perturbed copy); beliefs
        are the actor's own belief rows {settlementId: row} (control domain).  The view
        carries the beliefs already updated by M3 S7.2."""
        R = self.laws["sightRadius"]
        body = state.get("body", actor_id)
        px, py = int(body["x"]), int(body["y"])
        npc = state.get("npc", actor_id)
        vital = state.get("vital", actor_id)
        inwin = lambda x, y: max(abs(x - px), abs(y - py)) <= R          # noqa: E731
        cells, sites, world_map = {}, {}, {}
        for _, cell in state.rows("cell"):                       # M3 S7.1: the whole map
            x, y = int(cell["x"]), int(cell["y"])
            world_map[x, y] = cell["passable"] is True
            if inwin(x, y):
                cells[x, y] = (cell["terrain"], cell["passable"] is True)
        for (x, y) in cells:
            site = state.get("site", cell_key(x, y))
            if site is not None:
                sites[x, y] = (site["kind"], self.site_avail(site, T))
        centres, markets = [], {}
        for _, srow in state.rows("settlement"):
            x, y = int(srow["x"]), int(srow["y"])
            if inwin(x, y):
                sid = srow["settlementId"]
                centres.append((x, y))
                prices = dict(state.get("market", sid)["prices"])
                bid_depth, ask_depth = self.depth_of(state, sid, prices)        # M3 S4, S7.1
                markets[sid] = (x, y, prices, bid_depth, ask_depth)
        centres.sort()
        new_beliefs = {sid: dict(row) for sid, row in beliefs.items()}
        # M4 S8.2 step 2: boards of the settlements whose centre is in the window (settlementId
        # order, then about order) teach whatever is newer than the belief, or unknown
        board_rows = sorted((boards or {}).values(),
                            key=lambda b: (b["host"].encode("utf-8"), b["about"].encode("utf-8")))
        for b in board_rows:
            if b["host"] not in markets:
                continue
            old = new_beliefs.get(b["about"])
            if old is None or int(b["seenAt"]) > int(old["seenAt"]):
                new_beliefs[b["about"]] = {
                    "actorId": actor_id, "settlementId": b["about"], "x": b["x"], "y": b["y"],
                    "prices": dict(b["prices"]), "bidDepth": dict(b["bidDepth"]),
                    "askDepth": dict(b["askDepth"]), "seenAt": b["seenAt"]}
        # M3 S7.2 (M4 S8.2 step 3): beliefs about the markets in the window are rewritten
        for sid, (x, y, prices, bid_depth, ask_depth) in markets.items():
            new_beliefs[sid] = {"actorId": actor_id, "settlementId": sid, "x": istr(x), "y": istr(y),
                                "prices": prices,
                                "bidDepth": {r: istr(v) for r, v in bid_depth.items()},
                                "askDepth": {r: istr(v) for r, v in ask_depth.items()},
                                "seenAt": istr(T)}
        d = self.calendar.day(T)
        return {"pos": (px, py),
                "own": {res: self._qty(state, actor_id, res) for res in RESOURCES},
                "hunger": int(vital["hunger"]), "fatigue": int(vital["fatigue"]),
                "toolWear": int(vital["toolWear"]),
                "home": npc["home"], "traits": {k: int(v) for k, v in npc["traits"].items()},
                "cells": cells, "sites": sites, "centres": centres, "map": world_map,
                "markets": markets, "beliefs": new_beliefs,
                "T": T, "day": d, "season": self.calendar.season(d)}

    @staticmethod
    def _bfs(start, passable):
        """4-neighbour BFS in the order (+1,0), (0,+1), (-1,0), (0,-1); the first discovery
        is the parent; the start cell is the root whatever it is (M2 S6.3, S11)."""
        dist, parent = {start: 0}, {start: None}
        queue = deque([start])
        while queue:
            cx, cy = queue.popleft()
            for dx, dy in ((1, 0), (0, 1), (-1, 0), (0, -1)):
                n = (cx + dx, cy + dy)
                if n in dist or not passable(n):
                    continue
                dist[n] = dist[cx, cy] + 1
                parent[n] = (cx, cy)
                queue.append(n)
        return dist, parent

    def bfs(self, view):
        """M2 S6.3: BFS over the passable cells of the window."""
        return self._bfs(view["pos"], lambda n: n in view["cells"] and view["cells"][n][1])

    def map_bfs(self, view, start):
        """M3 S7.3: BFS over the passable cells of the whole map."""
        return self._bfs(start, lambda n: view["map"].get(n, False))

    @staticmethod
    def desires(view):
        """M2 S6.4: F (food), H (holdings), W (saving), integers in per mille."""
        own = view["own"]
        F = min(1000, 250 * view["hunger"] + 100 * max(0, 5 - own["grain"]))
        H = own["grain"] + 2 * own["wood"] + 3 * own["ore"] + 10 * own["tools"]
        W = min(1000, max(0, 300 + 40 * view["traits"]["thrift"] - 5 * H))
        return F, H, W

    def calibration_terms(self, view):
        """P4 S3, after the belief update and the intent's end, before the candidates: bestBid(r)
        for wood, ore, tools over every believed settlement with bidDepth >= 1 (0 if none); mt, the
        first such settlement by settlementId bytes whose bid for tools is bestBid(tools); K (crafting
        to sell is open): tools >= 1, mt exists, tools - keep[tools] < bidDepth(mt, tools) (signed);
        M = bestBid(tools) - 2 bestBid(wood) - bestBid(ore) when K is open, else 0; S = min(600, 20 M)
        when M >= 1, else 0; spendable = max(0, coin - keep[coin])."""
        own = view["own"]
        best, mt = {}, None
        for r in ("wood", "ore", "tools"):
            bids = [self.bid_of(int(row["prices"][r])) for sid, row in view["beliefs"].items()
                    if int(row["bidDepth"][r]) >= 1]
            best[r] = max(bids) if bids else 0
        for sid in sorted(view["beliefs"], key=lambda x: x.encode("utf-8")):
            row = view["beliefs"][sid]
            if int(row["bidDepth"]["tools"]) >= 1 and self.bid_of(int(row["prices"]["tools"])) == best["tools"]:
                mt = sid
                break
        k_open = (own["tools"] >= 1 and mt is not None
                  and own["tools"] - self.keep["tools"] < int(view["beliefs"][mt]["bidDepth"]["tools"]))
        M = best["tools"] - 2 * best["wood"] - best["ore"] if k_open else 0
        S = min(600, 20 * M) if M >= 1 else 0
        spendable = max(0, own["coin"] - self.keep["coin"])
        return {"bestBid": best, "mt": mt, "K": k_open, "M": M, "S": S, "spendable": spendable}

    def candidates(self, view):
        """M2 S6.5 (with stepCost) + M3 S7.4, changed by P4 S4: [(key, U, goal, route, action)];
        route is "window" or "map" (which BFS gives the path), action the op of the last stage."""
        sc = self.laws["stepCost"]
        dist, _ = self.bfs(view)
        F, _, W = self.desires(view)
        own = view["own"]
        d, c, t = view["traits"]["diligence"], view["traits"]["caution"], view["traits"]["thrift"]
        terms = self.calibration_terms(view)                          # P4 S3
        view["terms"] = terms
        S, spendable = terms["S"], terms["spendable"]
        out = []
        for (x, y), (kind, avail) in sorted(view["sites"].items()):
            if (x, y) not in dist or avail < 1:
                continue
            n = dist[x, y]
            work = {"kind": "WORK", "site": cell_key(x, y)}
            if kind == "field":
                out.append(("harvest:%d,%d" % (x, y), F + W // 2 + 10 * d - sc * n, (x, y), "window", work))
            elif kind == "woodlot":
                # P4 S4: 400 without a tool, S with one, while wood < 2
                Nw = (400 if own["tools"] == 0 else S) if own["wood"] < 2 else 0
                out.append(("chop:%d,%d" % (x, y), Nw + W // 2 + 10 * d - sc * n, (x, y), "window", work))
            else:
                No = (400 if own["tools"] == 0 else S) if own["ore"] < 1 else 0
                out.append(("mine:%d,%d" % (x, y), No + W // 2 + 10 * d - sc * n - 10 * c, (x, y),
                            "window", work))
        if own["tools"] == 0 and own["wood"] >= 2 and own["ore"] >= 1:
            for (x, y) in view["centres"]:
                if (x, y) in dist:
                    out.append(("craft:%d,%d" % (x, y), 900 - sc * dist[x, y], (x, y), "window",
                                {"kind": "CRAFT", "recipe": "tools"}))
        if terms["M"] >= 1 and own["wood"] >= 2 and own["ore"] >= 1:       # P4 S4: crafting to sell
            for (x, y) in view["centres"]:
                if (x, y) in dist:
                    out.append(("craftsell:%d,%d" % (x, y), 200 + S - sc * dist[x, y], (x, y), "window",
                                {"kind": "CRAFT", "recipe": "tools"}))
        out.append(("rest", 100 + 25 * (9 - d) + 150 * view["fatigue"], None, None, None))
        # M3 S7.4: trade candidates over the believed markets, whole-map distances
        travel, _ = self.map_bfs(view, view["pos"])
        believed = {}
        for sid, row in view["beliefs"].items():
            centre = (int(row["x"]), int(row["y"]))
            if centre in travel:
                believed[sid] = (centre, {r: int(row["prices"][r]) for r in TRADE_RESOURCES},
                                 {r: int(row["bidDepth"][r]) for r in TRADE_RESOURCES},
                                 {r: int(row["askDepth"][r]) for r in TRADE_RESOURCES})
        maxq = self.market["maxTradeQty"]
        intent = view.get("intent")                      # M3 S7.5, already cleared if stale
        held_for = intent["resource"] if intent is not None else None
        for sid, (centre, ask, bdepth, adepth) in sorted(believed.items()):
            n = travel[centre]
            for r in TRADE_RESOURCES:
                if r == held_for:                        # only sell:r:to, keep not withheld
                    if sid != intent["to"]:
                        continue
                    q = min(own[r], maxq, bdepth[r])
                elif own[r] > self.keep[r]:
                    q = min(own[r] - self.keep[r], maxq, bdepth[r])
                else:
                    continue
                if q >= 1:
                    out.append(("sell:%s:%s" % (r, sid), 150 + (self.bid_of(ask[r]) * q) // 2 + 10 * t - sc * n,
                                centre, "map", {"kind": "SELL", "resource": r, "qty": istr(q)}))
            q = min(4, maxq, adepth["grain"], own["coin"] // ask["grain"])       # M3 S7.4, S11.1
            if own["grain"] < 3 and q >= 1:
                out.append(("buygrain:%s" % sid, F + 100 - sc * n, centre, "map",
                            {"kind": "BUY", "resource": "grain", "qty": istr(q)}))
            if own["tools"] == 0 and own["coin"] >= ask["tools"] and adepth["tools"] >= 1:
                out.append(("buytools:%s" % sid, 700 - sc * n, centre, "map",
                            {"kind": "BUY", "resource": "tools", "qty": "1"}))
            # P4 S4: buying materials, while crafting to sell is open (M may be < 1)
            if terms["K"] and (own["wood"] < 2 or own["ore"] < 1):
                Ms = terms["bestBid"]["tools"] - 2 * ask["wood"] - ask["ore"]
                if Ms >= 1:
                    for r, lack in (("wood", 2 - own["wood"]), ("ore", 1 - own["ore"])):
                        q = min(maxq, adepth[r], spendable // ask[r])
                        if lack >= 1 and q >= lack:
                            out.append(("buymat:%s:%s" % (r, sid), 200 + min(600, 20 * Ms) - sc * n, centre, "map",
                                        {"kind": "BUY", "resource": r, "qty": istr(q)}))
        between = {}
        view["tripLength"] = {}
        for sid, (centre, ask, _, adepth) in sorted(believed.items()):
            if intent is not None:
                break                                    # M3 S7.5: one cargo at a time
            for uid, (ucentre, uask, ubdepth, _) in sorted(believed.items()):
                if uid == sid:
                    continue
                if sid not in between:
                    between[sid], _ = self.map_bfs(view, centre)
                if ucentre not in between[sid]:
                    continue                             # D(s,u) unreachable (M3 S11)
                D = between[sid][ucentre]
                for r in TRADE_RESOURCES:
                    pi = self.bid_of(uask[r]) - ask[r]
                    q = min(maxq, spendable // ask[r], adepth[r], ubdepth[r])          # P4 S4: spendable
                    if pi >= 1 and q >= 1:
                        view["tripLength"]["trade:%s:%s:%s" % (r, sid, uid)] = travel[centre] + D
                        out.append(("trade:%s:%s:%s" % (r, sid, uid),
                                    100 + 5 * pi * q + 20 * t - sc * (travel[centre] + D),
                                    centre, "map", {"kind": "BUY", "resource": r, "qty": istr(q)}))
        return out

    def mind_draw(self, actor_id, T, key, rules):
        """M2 S6.6: draw64 over drawHex(seed, rulesDigest, "mind", C1([a, T, key]), T, "0")."""
        entity = c1([actor_id, istr(T), key]).decode("utf-8")
        return draw64(self.seed, rules, "mind", entity, istr(T), "0")

    def learn_from_failure(self, state, actor_id, beliefs, last_order, T):
        """M3 S7.2 "learning from failure": if the NPC's last mind order ended MARKET_EMPTY,
        its last op (SELL r / BUY r) zeroes bidDepth[r] / askDepth[r] of the belief whose
        centre is the plan's final position (the last MOVE's target, else where the body
        stands: a plan without a MOVE never moved it); seenAt becomes T (M4 S8c), so no
        board written before the failure undoes it.  The market is identified through the
        NPC's own beliefs (M3 S11: an out-of-window centre is known only through them)."""
        beliefs = dict(beliefs)
        if last_order is None or last_order["status"] in LIVE or last_order["reason"] != "MARKET_EMPTY":
            return beliefs
        ops = [op for st in last_order["plan"] for op in st["ops"]]
        last = ops[-1]
        if last["kind"] not in ("SELL", "BUY"):
            return beliefs
        moves = [op for op in ops if op["kind"] == "MOVE"]
        body = state.get("body", actor_id)
        final = (moves[-1]["toX"], moves[-1]["toY"]) if moves else (body["x"], body["y"])
        field = "bidDepth" if last["kind"] == "SELL" else "askDepth"
        for sid, row in sorted(beliefs.items()):
            if (row["x"], row["y"]) == final:
                beliefs[sid] = dict(row, seenAt=istr(T), **{field: dict(row[field], **{last["resource"]: "0"})})
        return beliefs

    def think(self, state, actor_id, T, rules, beliefs, intent=None, last_order=None, boards=None):
        """M2 S6.2-S6.7 + M3 S7 for one NPC: returns {"key", "U", "plan", "expiresTick",
        "thinkAt", "beliefs", "intent"}; plan is None for a rest; beliefs are the actor's
        updated belief rows, intent the mind row's new intent (M3 S7.5).  Reads state only
        through perceive(); beliefs, intent and the row of the last mind order (mind.lastOrder)
        are the actor's own memory.  The caller sets lastOrder to the new order or null."""
        beliefs = self.learn_from_failure(state, actor_id, beliefs, last_order, T)   # M3 S7.2, M4 S8c
        view = self.perceive(state, actor_id, T, beliefs, boards)                 # M4 S8.2
        # M3 S7.5: after the belief update, before the candidates, a spent or late intent ends
        if intent is not None and (view["own"][intent["resource"]] == 0 or T > int(intent["untilTick"])):
            intent = None
        view["intent"] = intent
        cands = self.candidates(view)
        if intent is not None:
            # M4 S8b: a live intent (the resource is held) leaves sell:r:to as the only
            # candidate; if it cannot be formed (no belief of to, unreachable, q = 0) the
            # intent is dropped and the ordinary candidates are chosen from
            only = [k for k in cands if k[0] == "sell:%s:%s" % (intent["resource"], intent["to"])]
            if only:
                cands = only
            else:
                intent = None
                view["intent"] = None
                cands = self.candidates(view)
        ranked = sorted(cands,
                        key=lambda k: (-k[1], self.mind_draw(actor_id, T, k[0], rules),
                                       k[0].encode("utf-8")))
        key, U, goal, route, action = ranked[0]
        out = {"key": key, "U": U, "beliefs": view["beliefs"], "intent": intent}
        if goal is None:
            out.update(plan=None, expiresTick=None, thinkAt=T + self.laws["restTicks"])
            return out
        _, parent = self.bfs(view) if route == "window" else self.map_bfs(view, view["pos"])
        path = []
        cell = goal
        while cell != view["pos"]:
            path.append(cell)
            cell = parent[cell]
        path.reverse()                                   # p_1 ... p_n, n = dist
        S = int(self.limits["maxStages"])
        ops = [{"kind": "MOVE", "toX": istr(x), "toY": istr(y)} for x, y in path]
        if len(path) <= S - 1:
            ops.append(action)
        else:
            ops = ops[:S]                                # move only; think again on arrival
        step = istr(self.laws["ticksPerStep"])
        plan = [{"after": "0" if i == 0 else step, "ops": [op]} for i, op in enumerate(ops)]
        # M2 S6.7 truncation: drop the last stage while a structural limit of the
        # profile S6.4 step 1 is exceeded; an empty plan is a rest.  P2 S12: cost(0) is held to
        # min(tickBudget, mindBudget), so no mind job waits at the head of the mind pool for ever
        lim = self.limits
        cap0 = min(int(lim["tickBudget"]), self.mind_budget)
        while plan and (stage_cost(plan, 0) > cap0
                        or root_cost(plan) > int(lim["rootBudget"])
                        or sum(int(st["after"]) for st in plan) > int(lim["maxSpanTicks"])):
            plan = plan[:-1]
        if not plan:
            out.update(plan=None, expiresTick=None, thinkAt=T + self.laws["restTicks"], truncated=True)
            return out
        span = sum(int(st["after"]) for st in plan)
        out.update(plan=plan, expiresTick=T + 1 + span + self.calendar.ticks_per_day, thinkAt=T + 1)
        if key.startswith("trade:"):            # M3 S7.5: a trade that makes an order sets the intent
            _, r, s, u = key.split(":")
            out["intent"] = {"resource": r, "from": s, "to": u,
                             "untilTick": istr(T + self.calendar.ticks_per_day
                                               + (self.laws["ticksPerStep"] + 1) * view["tripLength"][key])}
        return out

    def _live_mind_order(self, actor_id):
        order_id = self._last_mind_order.get(actor_id)
        if order_id is None:
            return False
        return self.control.get("order", order_id)["status"] in LIVE

    @staticmethod
    def boards(control):
        """All board rows {(host, about): row} (M4 S3); perceive() reads those of the hosts
        whose centre is in the window."""
        return {(h, u): row for (h, u), row in control.rows("board")}

    def own_beliefs(self, control, actor_id):
        """The actor's belief rows {settlementId: row} (M3 S3)."""
        return {row["settlementId"]: row for (a, _), row in control.rows("belief") if a == actor_id}

    def _think_phase(self, T):
        """M2 S6.1: internal, active persons in actorId byte order whose thinkAt <= T
        and who hold no live mind order think; only control rows change (beliefs,
        order, job, mind with its intent, counters)."""
        persons = sorted((row["actorId"] for _, row in self.state.rows("actor")
                          if row["kind"] == "person" and row["status"] == "active"),
                         key=lambda a: a.encode("utf-8"))
        for aid in persons:
            npc = self.state.get("npc", aid)
            mind = self.control.get("mind", aid)
            if npc is None or npc["controller"] != "internal" or mind is None:
                continue
            if int(mind["thinkAt"]) > T or self._live_mind_order(aid):
                continue
            last_id = mind.get("lastOrder")
            d = self.think(self.state, aid, T, self.rules, self.own_beliefs(self.control, aid),
                           mind.get("intent"), self.control.get("order", last_id) if last_id else None,
                           self.boards(self.control))
            new_last = None
            for sid, row in d["beliefs"].items():                 # M3 S7.2
                self.control.put("belief", [aid, sid], row)
            if d["plan"] is not None:
                order_id = "m/%d/%s" % (T, aid)
                issuer = [MIND_PRINCIPAL, aid]
                self.control.put("order", order_id, {
                    "orderId": order_id, "issuer": issuer, "actorId": aid, "plan": d["plan"],
                    "pc": "0", "stageCount": istr(len(d["plan"])), "status": "pending",
                    "reason": None, "expiresTick": istr(d["expiresTick"]), "budgetUsed": "0",
                    "resultTick": None, "deltaSeqs": []})
                (enqueue_seq,) = self._bump("enqueueSeq")
                job_id = order_id + "/0"
                self.control.put("job", job_id, {
                    "jobId": job_id, "kind": "stage", "orderId": order_id, "stage": "0",
                    "issuer": issuer, "dueTick": istr(self.first_due(aid, T + 1)), "enqueueSeq": enqueue_seq,
                    "status": "pending", "outcome": None})                  # P3 S3.3
                self._last_mind_order[aid] = order_id
                new_last = order_id
            self.control.put("mind", aid, dict(mind, thinkAt=istr(d["thinkAt"]), intent=d["intent"],
                                               lastOrder=new_last))

    # ---- S7 tick -----------------------------------------------------------

    def tick(self):
        before = self.control.copy()
        t = self.tick_now
        T = t + 1
        cutoff = self.counters()["acceptSeq"]
        # P2 S3: two pools.  Jobs with issuer[0] == "sys/mind" spend the mind pool (mindBudget),
        # every other job (principals' stage and cancel jobs, routine jobs) the principal pool
        # (tickBudget).  Each pool is cut off at its own head; g1 has the principal pool only.
        remaining = {"principal": int(self.limits["tickBudget"])}
        if self.gen_id == "g2":
            remaining["mind"] = self.mind_budget
        cut = set()
        due = [row for _, row in self.control.rows("job")
               if row["status"] == "pending" and int(row["dueTick"]) <= T]
        due.sort(key=lambda r: (int(r["dueTick"]), int(r["enqueueSeq"])))
        executed = []
        delta_digests = []
        if self.gen_id == "g2" and self.calendar.is_day_start(T):
            # M1 S7: the daily system job precedes every order job, outside the budget
            self._run_daily(T, executed, delta_digests)
        for listed in due:
            J = self.control.get("job", listed["jobId"])
            if J["status"] != "pending":
                # cancelled by a cancel job earlier in this same tick: no longer
                # a pending job, so it is neither charged nor recorded.
                continue
            O = self.control.get("order", J["orderId"])
            if J["kind"] == "stage":
                # mind and routine orders carry their plan in the order row (M2 S5, P2 S8)
                plan = O["plan"] if plan_in_order_row(O) else self.control.get("inbox", O["issuer"])["body"]["plan"]
                cost = stage_cost(plan, int(O["pc"]))
            else:
                plan = None
                cost = 1
            # 0. budget, per pool
            pool = "mind" if J["issuer"][0] == MIND_PRINCIPAL else "principal"
            if pool in cut:
                continue
            if remaining[pool] < cost:
                cut.add(pool)
                continue
            remaining[pool] -= cost
            if J["kind"] == "stage":
                self._run_stage(J, O, plan, cost, T, executed, delta_digests)
            else:
                self._run_cancel(J, O, T, executed)
        if self.gen_id == "g2":
            # C1 S5: the contract phase, after every job, before the routine phase
            self._contract_phase(T, executed, delta_digests)
            # C2 S3, S6: the organisation phase, after the contract phase, before the routine phase
            self._org_phase(T, executed, delta_digests)
            # C3 S8.2, S11: the research phase, after the organisation phase, before the routine phase
            self._research_phase(T)
            # P2 S8: the routine phase, after every job, before the think phase
            self._routine_phase(T)
            # M2 S6.1: after every job (and the budget cut-off), before the commit
            self._think_phase(T)
        self.control.put("clock", "clock", {"id": "clock", "tick": istr(T)})
        record = {
            "commitNo": str(len(self.commits)), "kind": "tick",
            "tickBefore": str(t), "tickAfter": str(T), "cutoff": cutoff,
            "input": None, "executed": executed, "deltas": delta_digests,
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "TICKED", "executed": executed}

    def first_due(self, actor_id, d):
        """P3 S3.3: the first stage job of a new order is due at max(d, body.readyTick) (the body
        row of the state at that moment; d when there is no body)."""
        if self.gen_id != "g2":
            return d
        body = self.state.get("body", actor_id)
        return d if body is None else max(d, int(body["readyTick"]))

    def _routine_permitted(self, actor_id, at_tick):
        """P2 S8: a routine order may act while its actor has a muse row whose owner holds
        "command" over it, valid at at_tick."""
        muse = self.control.get("muse", actor_id)
        return muse is not None and authority_ok(
            self.control.get("authority", [muse["owner"], actor_id]), "command", at_tick)

    def _run_stage(self, J, O, plan, cost, T, executed, delta_digests):
        s = int(O["pc"])
        actor_id = O["actorId"]
        O = dict(O, budgetUsed=istr(int(O["budgetUsed"]) + cost))
        outcome, reason, work = None, None, None
        events = []
        if is_mind_order(O):
            # M2 S5: a mind order is permitted while its NPC is internally controlled
            npc = self.state.get("npc", actor_id)
            permitted = npc is not None and npc["controller"] == "internal"
        elif is_routine_order(O):
            permitted = self._routine_permitted(actor_id, T)              # P2 S8
        elif self.family == "r14":
            permitted = command_ok(self.control.get("authority", [J["issuer"][0], actor_id]), plan, T)   # C1b S2.2
        else:
            permitted = authority_ok(
                self.control.get("authority", [J["issuer"][0], actor_id]), "command", T)
        if T >= int(O["expiresTick"]):                                    # 1
            outcome, reason = "expired", "EXPIRED"
        elif not permitted:                                              # 2
            outcome, reason = "failed", NA
        else:
            actor = self.state.get("actor", actor_id)                    # 3
            alive = actor is not None and actor["status"] == "active"
            if alive and actor["kind"] == "person":
                body = self.state.get("body", actor_id)
                alive = body is not None and T < int(body["end"])
            if not alive:
                outcome, reason = "failed", NA
            else:
                if s == 0:                                               # 4
                    sim = self.state.copy()
                    for st in plan:
                        # every stage is tried at this tick T (S12: no future conditions);
                        # the dry run appends no experience (P2 S6)
                        reason = self._try_ops(sim, actor_id, st["ops"], T, None)
                        if reason is not None:
                            break
                if reason is None:                                       # 5
                    work = self.state.copy()
                    reason = self._try_ops(work, actor_id, plan[s]["ops"], T, events)
                outcome = "ok" if reason is None else "failed"
        if outcome == "ok":                                              # 6
            (delta_seq,) = self._bump("deltaSeq")
            delta = {
                "deltaSeq": delta_seq, "tick": istr(T),
                "execIndex": istr(len(executed)), "class": "V",
                "cause": {"jobId": J["jobId"], "orderId": O["orderId"], "stage": istr(s)},
                "rules": self.rules,
                "ops": plan[s]["ops"],
                "changes": change_items(self.state, work),
                "rng": []}
            self.deltas.append(delta)
            delta_digests.append(delta_digest(delta))
            self.state = work
            for who, item, *rest in events:                               # P2 S6: heard; C3 S6.1: research
                if who == "@finding":
                    self.control.put("finding", item, rest[0])
                else:
                    self._append_exp(who, item, T)
            O = dict(O, pc=istr(s + 1), deltaSeqs=O["deltaSeqs"] + [delta_seq])
            if s + 1 < len(plan):
                (enqueue_seq,) = self._bump("enqueueSeq")
                if plan_in_order_row(O):
                    job_id = O["orderId"] + "/" + O["pc"]                # M2 S5, P2 S8
                else:
                    accept_seq = self.control.get("inbox", O["issuer"])["acceptSeq"]
                    job_id = "j/" + accept_seq + "/" + O["pc"]
                self.control.put("job", job_id, {
                    "jobId": job_id, "kind": "stage", "orderId": O["orderId"],
                    "stage": O["pc"], "issuer": O["issuer"],
                    "dueTick": istr(T + int(plan[s + 1]["after"])),
                    "enqueueSeq": enqueue_seq, "status": "pending", "outcome": None})
                O = dict(O, status="waiting")
            else:
                O = dict(O, status="completed", resultTick=istr(T))
            executed.append({"jobId": J["jobId"], "outcome": "ok",
                             "reason": None, "deltaSeq": delta_seq})
        else:
            O = dict(O, status=outcome, reason=reason, resultTick=istr(T))
            executed.append({"jobId": J["jobId"], "outcome": outcome,
                             "reason": reason, "deltaSeq": None})
        self.control.put("order", O["orderId"], O)
        self.control.put("job", J["jobId"], dict(J, status="done", outcome=outcome))
        if O["status"] not in LIVE:                                      # P2 S4.3: the order ended
            self._append_order_exp(O, T)

    def _run_cancel(self, J, O, T, executed):
        auth = self.control.get("authority", [J["issuer"][0], O["actorId"]])
        if not authority_ok(auth, "cancel", T):                           # 1
            outcome = "not_available"
        elif O["status"] in LIVE:                                         # 2
            O = dict(O, status="cancelled", reason="CANCELLED", resultTick=istr(T))
            self.control.put("order", O["orderId"], O)
            for _, job in self.control.rows("job"):
                if (job["kind"] == "stage" and job["orderId"] == O["orderId"]
                        and job["status"] == "pending"):
                    self.control.put("job", job["jobId"], dict(job, status="cancelled"))
            self._append_order_exp(O, T)                                  # P2 S4.3
            outcome = "cancelled"
        else:                                                             # 3
            outcome = "already_terminal"
        self.control.put("job", J["jobId"], dict(J, status="done", outcome=outcome))
        executed.append({"jobId": J["jobId"], "outcome": outcome,
                         "reason": None, "deltaSeq": None})

    def _contract_phase(self, T, executed, delta_digests):
        """C1 S5: offered and active contracts in contractId byte order; each on a working copy of
        the state, one delta when it changed the state (not listed in executed), its control rows
        in the tick's commit; no tick budget."""
        live = [row for _, row in self.control.rows("contract") if row["status"] in ("offered", "active")]
        for c in sorted(live, key=lambda r: r["contractId"].encode("utf-8")):
            work = self._run_contract(dict(c), self.state.copy(), T)
            changes = change_items(self.state, work)
            if changes:
                (delta_seq,) = self._bump("deltaSeq")
                delta = {
                    "deltaSeq": delta_seq, "tick": istr(T), "execIndex": istr(len(executed)), "class": "V",
                    "cause": {"jobId": "sys/contract/" + c["contractId"], "orderId": None, "stage": None},
                    "rules": self.rules, "ops": [], "changes": changes, "rng": []}
                self.deltas.append(delta)
                delta_digests.append(delta_digest(delta))
                self.state = work

    def _all_parties(self, c, event, term, detail, T):
        for b in self._write_list(c["parties"]):                                    # C2 S8.3, C3 S12
            self._contract_exp(b, c["contractId"], event, term, detail, T)

    def _pay(self, c, work, j, T):
        """C1 S5.2: a pay uses the lots of its resource in lots order (FIFO); void when they hold less
        than qty or when to is not active."""
        term = c["terms"][j]
        r, q, to = term["resource"], int(term["qty"]), term["to"]
        escrow = "k/" + c["contractId"][2:]
        have = sum(int(lot["qty"]) for lot in c["lots"] if lot["resource"] == r)
        to_row = work.get("actor", to)
        payable = to_row is not None and (to_row["status"] == "active"
                                          or (self._org_of(to) is not None and to_row["status"] == "dissolved"))
        if have < q or not payable:                                        # C2 S6.6: a dissolved org still receives
            c["termState"][j] = "void"
            self._all_parties(c, "void", istr(j), None, T)
            return
        need = q
        lots = []
        for lot in c["lots"]:
            if lot["resource"] == r and need > 0 and int(lot["qty"]) > 0:
                take = min(need, int(lot["qty"]))
                need -= take
                lot = dict(lot, qty=istr(int(lot["qty"]) - take))
            lots.append(lot)
        c["lots"] = lots
        self._set_qty(work, escrow, r, self._qty(work, escrow, r) - q)
        self._set_qty(work, to, r, self._qty(work, to, r) + q)
        c["termState"][j] = "paid"
        self._all_parties(c, "paid", istr(j), {"to": to, "resource": r, "qty": term["qty"]}, T)

    def _teach_ok(self, t_):
        """C3 S10, the activation check: know[from, def] exists and spec is null or equal to the definition's
        {place, inputs, outputs}."""
        if self.control.get("know", [t_["from"], t_["def"]]) is None:
            return False
        d = self.control.get("def", t_["def"])
        return t_["spec"] is None or (d is not None and c1(t_["spec"]) == c1(
            {"place": d["place"], "inputs": d["inputs"], "outputs": d["outputs"]}))

    def _teach(self, c, work, j, T):
        """C3 S10: an open teach due at T: void unless from and to are both alive (active, a body, T < body.end);
        taught without a row when to already knows; void when to's know rows reach maxKnown; else know[to, def]
        (via taught, contract cid) and taught."""
        t_ = c["terms"][j]
        frm, to, d_id = t_["from"], t_["to"], t_["def"]
        if not (self._alive_in(work, frm, T) and self._alive_in(work, to, T)):
            c["termState"][j] = "void"
            self._all_parties(c, "void", istr(j), None, T)
            return
        if self.control.get("know", [to, d_id]) is None:
            if len(self.knows_of(to)) >= MAX_KNOWN:
                c["termState"][j] = "void"
                self._all_parties(c, "void", istr(j), None, T)
                return
            self.control.put("know", [to, d_id], {"actorId": to, "defId": d_id, "tick": istr(T), "via": "taught",
                                                  "contract": c["contractId"]})
        c["termState"][j] = "taught"
        self._all_parties(c, "taught", istr(j), {"def": d_id, "to": to}, T)

    def _run_contract(self, c, work, T):
        """C1 S5.3 a .. g for one contract at tick T on the working copy work; returns the working copy
        (a failed activation keeps the one it was given)."""
        cid = c["contractId"]
        escrow = "k/" + cid[2:]
        terms = c["terms"]
        c["termState"] = list(c["termState"])
        c["lots"] = [dict(lot) for lot in c["lots"]]
        if c["status"] == "offered":                                                     # a
            if c["withdraw"]:
                c.update(status="withdrawn", endTick=istr(T))
                self._all_parties(c, "withdrawn", None, None, T)
                self.control.put("contract", cid, c)
                return work
            if set(c["accepted"]) != set(c["parties"]):
                if T > int(c["acceptBy"]):
                    c.update(status="expired", endTick=istr(T))
                    self._all_parties(c, "expired", None, None, T)
                    self.control.put("contract", cid, c)
                return work
            reason = None
            if not all((self._org_of(a)["status"] == "active") if self._org_of(a) is not None else
                       (self.state.get("actor", a) is not None and self.state.get("actor", a)["kind"] == "person"
                        and self._body_alive(a, T)) for a in c["parties"]):                 # a.2.1, C2 S8
                reason = NA
            elif any(t_["kind"] == "grant" and self.control.get(
                    "authority", [self.control.get("muse", t_["to"])["owner"], t_["from"]]) is not None
                     for t_ in terms):                                                       # a.2.2
                reason = NA
            elif not all(self._teach_ok(t_) for t_ in terms if t_["kind"] == "teach"):        # C3 S10
                reason = NA
            else:                                                                            # a.2.3
                trial = work.copy()
                trial.put("actor", escrow, {"actorId": escrow, "capabilities": [], "kind": "escrow",
                                            "status": "active"})
                for r in RESOURCES:
                    trial.put("balance", [escrow, r], {"actorId": escrow, "resource": r, "qty": "0"})
                lots = []
                for i, t_ in enumerate(terms):
                    if t_["kind"] != "deposit":
                        continue
                    q, r, a = int(t_["qty"]), t_["resource"], t_["party"]
                    if self._qty(trial, a, r) < q:
                        reason = INS
                        break
                    self._set_qty(trial, a, r, self._qty(trial, a, r) - q)
                    self._set_qty(trial, escrow, r, self._qty(trial, escrow, r) + q)
                    lots.append({"term": istr(i), "party": a, "resource": r, "qty": t_["qty"]})
            if reason is not None:
                c.update(status="failed", reason=reason, endTick=istr(T))
                self._all_parties(c, "failed", None, reason, T)
                self.control.put("contract", cid, c)
                return work
            work = trial                                                                     # a.2.4
            c.update(status="active", activeTick=istr(T), lots=lots)
            for i, t_ in enumerate(terms):
                if t_["kind"] == "deposit":
                    c["termState"][i] = "done"
            self._all_parties(c, "activated", None, None, T)
        A = int(c["activeTick"])
        cancelled = False
        if set(c["withdraw"]) == set(c["parties"]):                                       # b
            cancelled = True
            c["fulfil"] = []                                     # C1 S12: b clears the pending fulfil
            for i, t_ in enumerate(terms):
                st = c["termState"][i]
                if t_["kind"] in ("deliver", "pay", "teach") and st == "open":              # C3 S10: teach void
                    c["termState"][i] = "void"
                    self._all_parties(c, "void", istr(i), None, T)
                elif t_["kind"] == "grant" and st == "granted":
                    self.control.delete("authority", [self.control.get("muse", t_["to"])["owner"], t_["from"]])
                    c["termState"][i] = "ended"
                    self._all_parties(c, "ended", istr(i), None, T)
                elif t_["kind"] == "grant" and st == "open":
                    c["termState"][i] = "void"
                    self._all_parties(c, "void", istr(i), None, T)
        else:
            for k in sorted(c["fulfil"], key=int):                                          # c
                i = int(k)
                t_ = terms[i]
                if c["termState"][i] != "open":
                    continue
                q, r, a = int(t_["qty"]), t_["resource"], t_["party"]
                if self._qty(work, a, r) >= q:
                    self._set_qty(work, a, r, self._qty(work, a, r) - q)
                    self._set_qty(work, escrow, r, self._qty(work, escrow, r) + q)
                    c["lots"].append({"term": istr(i), "party": a, "resource": r, "qty": t_["qty"]})
                    c["termState"][i] = "delivered"
                    self._all_parties(c, "delivered", istr(i), None, T)
                    for j, p_ in enumerate(terms):
                        if p_["kind"] == "pay" and p_["onDelivery"] == istr(i) and c["termState"][j] == "open":
                            self._pay(c, work, j, T)
                    for j, p_ in enumerate(terms):                                   # C1b S3.2 c
                        if p_["kind"] == "pay" and p_["onBreach"] == istr(i) and c["termState"][j] == "open":
                            c["termState"][j] = "void"
                            self._all_parties(c, "void", istr(j), None, T)
                else:
                    for b in self._recipients(a):
                        self._contract_exp(b, cid, "fulfilFailed", istr(i), None, T)
            c["fulfil"] = []
            for j, p_ in enumerate(terms):                                    # d: dated pays and teaches (C3 S10)
                if (p_["kind"] == "pay" and p_["onDelivery"] is None and p_["onBreach"] is None
                        and c["termState"][j] == "open" and A + int(p_["after"]) == T):
                    self._pay(c, work, j, T)
                elif p_["kind"] == "teach" and c["termState"][j] == "open" and A + int(p_["after"]) == T:
                    self._teach(c, work, j, T)
            for i, t_ in enumerate(terms):                                                   # e
                if t_["kind"] == "deliver" and c["termState"][i] == "open" and A + int(t_["within"]) == T:
                    c["termState"][i] = "breached"
                    self._all_parties(c, "breached", istr(i), None, T)
                    for j, p_ in enumerate(terms):
                        if p_["kind"] == "pay" and p_["onDelivery"] == istr(i) and c["termState"][j] == "open":
                            c["termState"][j] = "void"
                            self._all_parties(c, "void", istr(j), None, T)
                    for j, p_ in enumerate(terms):                                   # C1b S3.2 e
                        if p_["kind"] == "pay" and p_["onBreach"] == istr(i) and c["termState"][j] == "open":
                            self._pay(c, work, j, T)
            for i, t_ in enumerate(terms):                                                   # f
                if t_["kind"] != "grant":
                    continue
                key = [self.control.get("muse", t_["to"])["owner"], t_["from"]]
                st = c["termState"][i]
                if st == "open" and A + int(t_["after"]) == T:
                    if self.control.get("authority", key) is not None:
                        c["termState"][i] = "void"
                        self._all_parties(c, "void", istr(i), None, T)
                    else:
                        self.control.put("authority", key, {
                            "principalId": key[0], "actorId": t_["from"], "ops": list(t_["ops"]),
                            "fromTick": istr(T + 1), "untilTick": istr(A + int(t_["until"])), "revision": "0",
                            "grant": {"contract": cid, "term": istr(i)}})
                        c["termState"][i] = "granted"
                        self._all_parties(c, "granted", istr(i), None, T)
                elif st == "granted" and A + int(t_["until"]) == T:
                    self.control.delete("authority", key)
                    c["termState"][i] = "ended"
                    self._all_parties(c, "ended", istr(i), None, T)
        if all(st not in ("open", "granted") for st in c["termState"]):                     # g
            refunds = {}
            for lot in c["lots"]:
                q = int(lot["qty"])
                if q > 0:
                    a, r = lot["party"], lot["resource"]
                    self._set_qty(work, escrow, r, self._qty(work, escrow, r) - q)
                    self._set_qty(work, a, r, self._qty(work, a, r) + q)
                    per = refunds.setdefault(a, {})
                    per[r] = per.get(r, 0) + q
            c["lots"] = [dict(lot, qty="0") for lot in c["lots"]]
            work.put("actor", escrow, dict(work.get("actor", escrow), status="closed"))
            for a in c["parties"]:
                for r, q in refunds.get(a, {}).items():
                    for b in self._recipients(a):
                        self._contract_exp(b, cid, "refunded", None, {"resource": r, "qty": istr(q)}, T)
            if cancelled:
                c.update(status="cancelled", endTick=istr(T))
                self._all_parties(c, "cancelled", None, None, T)
            else:
                breached = any(st == "breached" for st in c["termState"])
                c.update(status="completed", reason="BREACHED" if breached else None, endTick=istr(T))
                self._all_parties(c, "completed", None, c["reason"], T)
        self.control.put("contract", cid, c)
        return work

    def _routine_phase(self, T):
        """P3 S5.2 (replacing P2 S8): muse rows with a routine, in actorId byte order.
        1. any pending / waiting order of the actor (any issuer): nothing;
        2. a recorded lastOrder (now ended) counts: completed resets failures, otherwise failures
           + 1; lastOrder = null;
        3. stop checks in order (NO_BODY, NO_AUTHORITY, FAILING, MAX_RUNS, EXPIRED, HUNGRY) ->
           routine null and a routineStopped item;
        4. within everyTicks of lastRunTick: nothing more;
        5. the routine order r/T/actor, its first job due max(T + 1, readyTick); runs + 1,
           lastRunTick = T, lastOrder = the order."""
        rows = sorted((row for _, row in self.control.rows("muse") if row["routine"] is not None),
                      key=lambda row: row["actorId"].encode("utf-8"))
        for row in rows:
            a, r = row["actorId"], dict(row["routine"])
            if any(o["actorId"] == a and o["status"] in LIVE for _, o in self.control.rows("order")):
                continue                                                     # 1
            if r["lastOrder"] is not None:                                   # 2
                last = self.control.get("order", r["lastOrder"])
                r["failures"] = "0" if last["status"] == "completed" else istr(int(r["failures"]) + 1)
                r["lastOrder"] = None
            reason = None                                                    # 3
            actor = self.state.get("actor", a)
            body = self.state.get("body", a)
            vital = self.state.get("vital", a)
            if actor is None or actor["status"] != "active" or body is None or T >= int(body["end"]):
                reason = "NO_BODY"
            elif not authority_ok(self.control.get("authority", [row["owner"], a]), "command", T + 1):
                reason = "NO_AUTHORITY"
            elif int(r["failures"]) >= int(r["stopAfterFailures"]):
                reason = "FAILING"
            elif int(r["runs"]) >= int(r["maxRuns"]):
                reason = "MAX_RUNS"
            elif T >= int(r["untilTick"]):
                reason = "EXPIRED"
            elif vital is not None and int(vital["hunger"]) >= int(r["stopIfHungerAtLeast"]):
                reason = "HUNGRY"
            if reason is not None:
                self.control.put("muse", a, dict(row, routine=None))
                self._append_exp(a, {"kind": "routineStopped", "reason": reason, "runs": r["runs"]}, T)
                continue
            if r["lastRunTick"] is not None and T < int(r["lastRunTick"]) + int(r["everyTicks"]):   # 4
                if r != row["routine"]:
                    self.control.put("muse", a, dict(row, routine=r))
                continue
            order_id = "r/%d/%s" % (T, a)                                    # 5
            issuer = [ROUTINE_PRINCIPAL, a]
            plan = r["plan"]
            span = sum(int(st["after"]) for st in plan)
            self.control.put("order", order_id, {
                "orderId": order_id, "issuer": issuer, "actorId": a, "plan": plan,
                "pc": "0", "stageCount": istr(len(plan)), "status": "pending",
                "reason": None, "expiresTick": istr(T + 1 + span + self.calendar.ticks_per_day),
                "budgetUsed": "0", "resultTick": None, "deltaSeqs": []})
            (enqueue_seq,) = self._bump("enqueueSeq")
            job_id = order_id + "/0"
            self.control.put("job", job_id, {
                "jobId": job_id, "kind": "stage", "orderId": order_id, "stage": "0",
                "issuer": issuer, "dueTick": istr(self.first_due(a, T + 1)), "enqueueSeq": enqueue_seq,
                "status": "pending", "outcome": None})
            self.control.put("muse", a, dict(row, routine=dict(r, runs=istr(int(r["runs"]) + 1), lastRunTick=istr(T),
                                                               lastOrder=order_id)))

    # ---- S8.3 public receipt (projection) --------------------------------------

    def receipt(self, principal, key):
        """The public receipt of principal's input `key`, or None if there is none.
        Derived from the inbox row and the order row (command) or the job row
        (cancel); "deferred" is a display state, never stored."""
        if not is_id(principal) or not is_id(key):
            return None
        inbox = self.control.get("inbox", [principal, key])
        if inbox is None:
            return None
        now = self.tick_now
        out = {"principalId": principal, "key": key, "kind": inbox["kind"],
               "payloadDigest": inbox["payloadDigest"],
               "principalSeq": inbox["principalSeq"],
               "eligibleTick": inbox["eligibleTick"]}
        if inbox["kind"] == "command":
            order = self.control.get("order", "o/" + inbox["acceptSeq"])
            # P3 S3.3 / S10: a command's receipt shows its first stage job's dueTick
            out["eligibleTick"] = self.control.get("job", order["orderId"].replace("o/", "j/", 1) + "/0")["dueTick"]
            status = "accepted" if order["status"] == "pending" else order["status"]
            for _, job in self.control.rows("job"):
                if (job["kind"] == "stage" and job["orderId"] == order["orderId"]
                        and job["status"] == "pending" and int(job["dueTick"]) <= now):
                    status = "deferred"
            out.update({"status": status, "reason": order["reason"],
                        "resultTick": order["resultTick"], "pc": order["pc"],
                        "stageCount": order["stageCount"],
                        "deltaCount": istr(len(order["deltaSeqs"])),
                        "targetKey": None, "outcome": None})
        elif (inbox["kind"] == "config" or inbox["kind"] in CONTRACT_KINDS or inbox["kind"] in ORG_KINDS
              or inbox["kind"] in RESEARCH_KINDS):
            # P2 S7: a config is applied in its accept commit; no order, no job (C1 S4.1: the
            # contract envelopes alike)
            out.update({"status": "applied", "reason": None, "resultTick": None,
                        "pc": None, "stageCount": None, "deltaCount": None,
                        "targetKey": None, "outcome": None})
        else:
            job = self.control.get("job", "c/" + inbox["acceptSeq"])
            if job["status"] == "pending":
                status = "deferred" if int(job["dueTick"]) <= now else "accepted"
            else:
                status = "completed"
            out.update({"status": status, "reason": None, "resultTick": None,
                        "pc": None, "stageCount": None, "deltaCount": None,
                        "targetKey": inbox["body"]["targetKey"], "outcome": job["outcome"]})
        return {k: out[k] for k in PUBLIC_RECEIPT_KEYS}

    # ---- S11.1 switchRules ---------------------------------------------------

    def switch_rules(self, new_digest):
        if not is_hex64(new_digest):                                      # 1
            return {"code": INV}
        if new_digest not in self.registry:                               # 2
            return {"code": "UNSUPPORTED_VERSION"}
        row = self.control.get("rules", "rules")
        if new_digest == row["rules"]:                                    # 3
            return {"code": "NO_CHANGE"}
        if any(o["status"] in LIVE and not is_reserved_principal(o["issuer"][0])   # 4
               for _, o in self.control.rows("order")):
            # M2 S11: only principals' orders (issuer[0] not sys/...) count
            return {"code": "NOT_QUIESCENT"}
        before = self.control.copy()                                      # 5
        t = self.tick_now
        self.control.put("rules", "rules",
                         dict(row, rules=new_digest, effectiveTick=istr(t + 1)))
        self.rules = new_digest
        # M2 S11: the same commit cancels every live mind order; its NPC thinks again at t+1.
        # P2 S12: every live routine order is cancelled the same way (with its "order" item); the
        # routine itself stays, and the routine phase makes a new order from the next tick
        for _, o in self.control.rows("order"):
            if (is_mind_order(o) or is_routine_order(o)) and o["status"] in LIVE:
                o = dict(o, status="cancelled", reason="RULES_SWITCHED", resultTick=istr(t))
                self.control.put("order", o["orderId"], o)
                self._append_order_exp(o, t)      # P2 S4.3 (a mind order's actor has no muse row)
                for _, job in self.control.rows("job"):
                    if (job["kind"] == "stage" and job["orderId"] == o["orderId"]
                            and job["status"] == "pending"):
                        self.control.put("job", job["jobId"], dict(job, status="cancelled"))
                if is_mind_order(o):
                    mind = self.control.get("mind", o["actorId"])
                    self.control.put("mind", o["actorId"], dict(mind, thinkAt=istr(t + 1)))
        record = {
            "commitNo": str(len(self.commits)), "kind": "rules",
            "tickBefore": str(t), "tickAfter": str(t),
            "cutoff": self.counters()["acceptSeq"],
            "input": {"rules": new_digest}, "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "RULES_SWITCHED"}

    # ---- S11.2 adoptDecision ---------------------------------------------------

    def adopt(self, envelope, world_id=None):
        """Adopt an already-parsed envelope: identical to receiving C1(envelope)."""
        try:
            data = c1(envelope)
        except StrictError:
            return {"code": INV, "detail": "envelope is outside the C1 domain"}
        return self.adopt_raw(data, world_id)

    def adopt_raw(self, data, world_id=None):
        """world_id is the world the trusted router addressed (default: this world)."""
        if world_id is None:
            world_id = self.world_id
        t = self.tick_now
        if len(data) > int(self.limits["maxCommandBytes"]):                # 1
            return {"code": INV, "detail": "raw input exceeds maxCommandBytes"}
        try:
            env = strict_parse(data)
            check_adoption(env)
        except (StrictError, DeclError) as e:
            return {"code": INV, "detail": str(e)}
        req, res = env["request"], env["result"]
        if not (req["worldId"] == res["worldId"] == world_id):             # 2
            return {"code": NA}
        if not (res["requestId"] == req["requestId"]                       # 3
                and res["inputDigest"] == req["inputDigest"]
                == H("decision-input-v1", req["input"])
                and res["resultType"] == req["allowedResultType"]
                and int(req["observedTick"]) <= t):
            return {"code": "DECISION_MISMATCH"}
        request_id = req["requestId"]
        if self.control.get("decision", request_id) is not None:           # 4
            return {"code": "DUPLICATE"}
        if res["status"] != "resolved":                                    # 5
            return {"code": "NOT_ADOPTABLE"}
        if t + 1 > int(req["deadlineTick"]):                               # 6
            return {"code": "EXPIRED"}
        before = self.control.copy()                                       # 7
        self.control.put("decision", request_id, {
            "requestId": request_id, "use": req["use"], "role": req["role"],
            "subject": req["subject"], "inputDigest": req["inputDigest"],
            "resultType": res["resultType"], "providerId": res["providerId"],
            "providerVersion": res["providerVersion"],
            "policyVersion": res["policyVersion"], "value": res["value"],
            "evidenceRefs": res["evidenceRefs"], "observedTick": req["observedTick"],
            "deadlineTick": req["deadlineTick"], "adoptedAtTick": istr(t)})
        record = {
            "commitNo": str(len(self.commits)), "kind": "decision",
            "tickBefore": str(t), "tickAfter": str(t),
            "cutoff": self.counters()["acceptSeq"],
            "input": {"principalId": ROUTER_PRINCIPAL, "payload": env},
            "executed": [], "deltas": [],
            "control": change_items(before, self.control),
            "stateRoot": self.state_root(), "controlRoot": self.control_root(),
            "rules": self.rules}
        self._append_commit(record)
        return {"code": "ADOPTED"}

    # ---- S10 projection ------------------------------------------------------

    def final_view(self):
        if self.gen_id == "g2":
            return self.final_view_g2()
        res = self.params["resource"]
        balances = {}
        for a in ACTORS:
            row = self.state.get("balance", [a, res])
            balances[a] = row["qty"] if row is not None else None
        bodies = {}
        for key, row in self.state.rows("body"):
            bodies[key] = [row["x"], row["y"]]
        orders = {}
        for key, row in sorted(self.control.rows("order"),
                               key=lambda kr: int(kr[0].split("/")[1])):
            orders[key] = {"status": row["status"], "pc": row["pc"], "reason": row["reason"]}
        receipts = {}
        for (pid, key), _ in self.control.rows("inbox"):   # C1([p, k]) order == (p, k) order
            receipts.setdefault(pid, {})[key] = self.receipt(pid, key)
        return {"balances": balances, "bodies": bodies, "orders": orders,
                "receipts": receipts}

    def final_view_g2(self):
        """M1 S8 / S10 and M2 S7: balances are actor -> resource -> qty (every balance
        row); ledger is the whole ledger row per resource; sites lists only the sites
        whose row differs from its genesis row, as "x,y" -> {stock, asOfDay}; vital is
        every person's {fatigue, hunger, toolWear}; npc every person's {home,
        controller, traits}; mind every internal person's {thinkAt}; settlements the
        settlement rows.  bodies, orders (mind orders included), receipts as in S10."""
        common = self._final_common()
        balances = {}
        for (aid, res), row in self.state.rows("balance"):
            balances.setdefault(aid, {})[res] = row["qty"]
        ledger = {key: row for key, row in self.state.rows("ledger")}
        sites = {}
        for kb, (key, row) in sorted(self.state.t["site"].items()):
            if c1(row) != self.genesis_sites.get(kb):
                sites[key] = {"stock": row["stock"], "asOfDay": row["asOfDay"]}
        vital = {key: {"fatigue": row["fatigue"], "hunger": row["hunger"],
                       "toolWear": row["toolWear"]}
                 for key, row in self.state.rows("vital")}
        npc = {key: {"home": row["home"], "controller": row["controller"], "traits": row["traits"]}
               for key, row in self.state.rows("npc")}
        mind = {key: {"thinkAt": row["thinkAt"]} for key, row in self.control.rows("mind")}
        settlements = {key: row for key, row in self.state.rows("settlement")}
        markets = {key: {"prices": row["prices"]} for key, row in self.state.rows("market")}   # M3 S8
        beliefs = {}
        for (aid, sid), row in self.control.rows("belief"):
            beliefs.setdefault(aid, {})[sid] = {"prices": row["prices"], "seenAt": row["seenAt"],
                                                "x": row["x"], "y": row["y"]}
        population = {key: row for key, row in self.state.rows("population")}             # M4 S9
        boards = {}
        for (host, about), row in self.control.rows("board"):
            boards.setdefault(host, {})[about] = {"prices": row["prices"], "seenAt": row["seenAt"]}
        # P2 S10: every muse row whole, and every actor's experience items in seq order
        muses = {key: row for key, row in sorted(self.control.rows("muse"),
                                                 key=lambda kr: kr[0].encode("utf-8"))}
        contracts = {key: row for key, row in self.control.rows("contract")}             # C1 S12
        findings, knows = {}, {}                                                          # C3 S14
        for (aid, fid), row in self.control.rows("finding"):
            findings.setdefault(aid, {})[fid] = row
        for (aid, did), row in self.control.rows("know"):
            knows.setdefault(aid, {})[did] = row
        exp = {}
        for (aid, seq), row in sorted(self.control.rows("exp"),
                                      key=lambda kr: (kr[0][0].encode("utf-8"), int(kr[0][1]))):
            exp.setdefault(aid, []).append(row)
        return {"balances": balances, "bodies": common["bodies"], "orders": common["orders"],
                "receipts": common["receipts"], "ledger": ledger, "sites": sites,
                "vital": vital, "npc": npc, "mind": mind, "settlements": settlements,
                "markets": markets, "beliefs": beliefs, "population": population, "boards": boards,
                "muses": muses, "exp": exp, "contracts": contracts,
                "orgs": {key: row for key, row in self.control.rows("org")},                     # C2
                "proposals": {key: row for key, row in self.control.rows("proposal")},
                "findings": findings, "inventions": {key: row for key, row in self.control.rows("invention")},
                "defs": {key: row for key, row in self.control.rows("def")}, "knows": knows}     # C3 S14

    def _final_common(self):
        bodies = {}
        for key, row in self.state.rows("body"):
            bodies[key] = [row["x"], row["y"]]
        orders = {}
        # m/<T>/<actor>, o/<n>, r/<T>/<actor> by first letter, then by the number and the bytes
        # (M2 S7, P2 S8: every order, mind and routine orders too)
        for key, row in sorted(self.control.rows("order"),
                               key=lambda kr: (kr[0][0], int(kr[0].split("/")[1]), kr[0].encode())):
            orders[key] = {"status": row["status"], "pc": row["pc"], "reason": row["reason"]}
        receipts = {}
        for (pid, key), _ in self.control.rows("inbox"):
            receipts.setdefault(pid, {})[key] = self.receipt(pid, key)
        return {"bodies": bodies, "orders": orders, "receipts": receipts}
