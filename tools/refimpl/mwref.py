"""Muse World Phase 0 profile v2 -- independent reference implementation.

Derived from docs/design/phase0-profile-v2.md only.  Python >= 3.10, stdlib only.
Clarity over speed: both hash roots are recomputed from scratch at every commit.

Section references (S1 .. S13) are to the profile.  There are no v1 code paths
(profile S13.3): g1 version 1, r1, cancel-v1 and the world-wide admission
limits are gone.
"""
import hashlib
import re
import unicodedata

INT64_MAX = 2 ** 63 - 1
INT64_MIN = -(2 ** 63)
MAX_DEPTH = 16
ZERO64 = "0" * 64

RE_INT = re.compile(r"(0|[1-9][0-9]*)")
RE_SINT = re.compile(r"(0|-?[1-9][0-9]*)")
RE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}")
RE_HEX64 = re.compile(r"[0-9a-f]{64}")

INV = "INVALID_DECLARATION"
NA = "NOT_AVAILABLE"


class StrictError(ValueError):
    """Input is outside the C1 domain or fails strict parsing (S1.1 / S1.2)."""


class DeclError(ValueError):
    """Structural / schema / limit violation (S6.4 step 1 or 5, S4.1)."""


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
# Tables, S5 hash tree, S8.0 change items
# --------------------------------------------------------------------------

STATE_TABLES = ("actor", "balance", "body", "cell")
CONTROL_TABLES = ("authority", "clock", "counters", "decision",
                  "inbox", "job", "order", "principal", "rules")


class Tables:
    """One hash domain: {table: {C1(key) bytes: (key, row)}}.

    Rows are treated as immutable values: every update stores a new dict.
    """

    def __init__(self, names):
        self.t = {n: {} for n in names}

    def get(self, table, key):
        e = self.t[table].get(c1(key))
        return e[1] if e is not None else None

    def put(self, table, key, row):
        c1(row)  # domain check before storing
        self.t[table][c1(key)] = (key, row)

    def rows(self, table):
        """(key, row) pairs in C1(key) byte order."""
        return [self.t[table][kb] for kb in sorted(self.t[table])]

    def copy(self):
        other = Tables(())
        other.t = {n: dict(rows) for n, rows in self.t.items()}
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
    return H("root-v1", domain,
             [[name, table_hash(name, tables.t[name])] for name in sorted(tables.t)])


def change_items(before, after):
    """S8.0 change items {table, key, beforeHash, after} between two snapshots of
    one domain: sorted by (table bytes, C1(key) bytes), one item per row (the
    first before and the final after), rows whose before and after are equal
    (as C1 bytes, absent == absent) omitted.  beforeHash is the rowHash of the
    row before the change, or null when there was no row."""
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
            out.append({"table": name, "key": key,
                        "beforeHash": row_hash(name, key, b_row) if b_row is not None else None,
                        "after": a_row})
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


def check_op(op):
    if not isinstance(op, dict) or not isinstance(op.get("kind"), str):
        raise DeclError("op: not an object with kind")
    if op["kind"] == "MOVE":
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


def check_structure(payload, limits):
    """S6.4 step 1 after strict parsing.  Returns "command" or "cancel"."""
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
    if schema != "command-v1":
        # cancel-v1 included (S6.2): an unknown schema in v2
        raise DeclError("unknown schema")
    _exact(payload, ("schema", "key", "actor", "expiresTick", "plan"), "command-v1")
    if not (is_id(payload["key"]) and is_id(payload["actor"])):
        raise DeclError("command-v1: key/actor must be Id")
    if not is_int_string(payload["expiresTick"]):
        raise DeclError("command-v1: expiresTick must be IntString")
    plan = payload["plan"]
    if not isinstance(plan, list):
        raise DeclError("command-v1: plan must be an array")
    n = len(plan)
    if not 1 <= n <= int(limits["maxStages"]):
        raise DeclError("command-v1: stage count out of range")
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
            check_op(op)
    if span > int(limits["maxSpanTicks"]):
        raise DeclError("command-v1: span exceeds maxSpanTicks")
    if root_cost(plan) > int(limits["rootBudget"]):
        raise DeclError("command-v1: rootCost exceeds rootBudget")
    if stage_cost(plan, 0) > int(limits["tickBudget"]):
        raise DeclError("command-v1: cost(0) exceeds tickBudget")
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


def authority_ok(row, op_name, at_tick):
    """S6.4 step 3 / S7: row exists, has op, fromTick <= at < untilTick."""
    if row is None or op_name not in row["ops"]:
        return False
    if not int(row["fromTick"]) <= at_tick:
        return False
    return row["untilTick"] is None or at_tick < int(row["untilTick"])


LIVE = ("pending", "waiting")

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
                 registry=DEFAULT_REGISTRY):
        """Create the G1-generator (version 2) world.  cell_order (optional) is
        only a test hook: a permutation of the (x, y) generation order; it must
        not change any digest.  world_id is outside both hash domains; registry
        is the set of rule-bundle digests this engine can evaluate (S11.1)."""
        if not is_hex64(seed):
            raise DeclError("seed must be 64 lowercase hex characters")
        validate_params(params)
        if not is_id(world_id):
            raise DeclError("worldId must be an Id")
        self.world_id = world_id
        self.registry = tuple(registry)
        self.seed = seed
        self.params = params
        self.limits = params["limits"]
        self.gen = GEN_DIGEST
        self.rules = RULES_DIGEST  # always equal to the rules row's "rules" field
        self.params_digest = params_digest(params)
        self.state = Tables(STATE_TABLES)
        self.control = Tables(CONTROL_TABLES)
        self.commits = []       # commitRecord list
        self.commit_hashes = []
        self.deltas = []        # deltaRecord list
        self.log_head = ZERO64  # prevHash for genesis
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
        for pid, actors in p["principals"].items():
            for a in actors:
                self.control.put("authority", [pid, a], {
                    "principalId": pid, "actorId": a, "ops": ["cancel", "command"],
                    "fromTick": "0", "untilTick": None, "revision": "0"})
            self.control.put("principal", pid, {"principalId": pid, "seq": "0"})
        self.control.put("clock", "clock", {"id": "clock", "tick": "0"})
        self.control.put("counters", "counters", {
            "id": "counters", "acceptSeq": "0", "enqueueSeq": "0", "deltaSeq": "0"})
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
        Only p's own rows are counted; cancels are not counted."""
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

    def admissions(self, principal, eligible_tick):
        """S6.4 step 4: p's inbox rows with eligibleTick == E (commands and cancels)."""
        return sum(1 for _, r in self.control.rows("inbox")
                   if r["principalId"] == principal and int(r["eligibleTick"]) == eligible_tick)

    def accept_raw(self, principal, data):
        """S6.4.  The response carries only the code, a detail about the input
        itself (INVALID_DECLARATION), retryAfterTick (BUSY) and the requester's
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
            kind = check_structure(payload, lim)
        except (StrictError, DeclError) as e:
            return {"code": INV, "detail": str(e)}
        if not is_id(principal):
            # a malformed principal owns no inbox row and no authority row (S12)
            return {"code": NA}
        key = payload["key"]
        digest = payload_digest(payload)
        # 2. idempotency
        existing = self.control.get("inbox", [principal, key])
        if existing is not None:
            if existing["payloadDigest"] == digest:
                return {"code": "DUPLICATE", "receipt": self.receipt(principal, key)}
            return {"code": "KEY_REUSED"}
        # 3. machine authority.  A cancel names a command of the same principal whose
        # order is still pending/waiting and has no pending cancel job yet; not found,
        # no authority and "cannot be cancelled" are one and the same answer.
        if kind == "command":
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
        if not authority_ok(self.control.get("authority", [principal, actor_id]), op_name, E):
            return {"code": NA}
        # 4. admission limits, p's own rows only, in this order: (a) live orders (commands
        # only; cancels never count), (b) a deferred cancel of p (cancels only),
        # (c) admissions for tick E (commands and cancels)
        if kind == "command" and self.live_orders(principal) >= int(lim["maxLiveOrdersPerPrincipal"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if kind == "cancel" and self.deferred_cancels(principal, t) >= 1:
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        if self.admissions(principal, E) >= int(lim["maxAdmissionsPerPrincipalPerTick"]):
            return {"code": "BUSY", "retryAfterTick": istr(E)}
        # 5. reachability
        if kind == "command":
            span = sum(int(st["after"]) for st in payload["plan"])
            if not E + span < int(payload["expiresTick"]):
                return {"code": INV, "detail": "unreachable before expiresTick"}
        # 6. accept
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
                "issuer": issuer, "dueTick": istr(E), "enqueueSeq": enqueue_seq,
                "status": "pending", "outcome": None})
        else:
            job_id = "c/" + accept_seq
            self.control.put("job", job_id, {
                "jobId": job_id, "kind": "cancel", "orderId": target_order_id,
                "stage": None, "issuer": issuer, "dueTick": istr(E),
                "enqueueSeq": enqueue_seq, "status": "pending", "outcome": None})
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

    # ---- S7 op semantics (on a working copy of the state domain) -----------

    def _apply_op(self, work, actor_id, op):
        """Apply one op to work.  Returns None on success or the failure reason."""
        actor = work.get("actor", actor_id)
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
            work.put("body", actor_id, dict(body, x=op["toX"], y=op["toY"]))
            return None
        # TRANSFER
        if actor is None or "transfer" not in actor["capabilities"]:
            return NA
        to = op["to"]
        if work.get("actor", to) is None or to == actor_id:
            return NA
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

    def _try_ops(self, work, actor_id, ops):
        for op in ops:
            reason = self._apply_op(work, actor_id, op)
            if reason is not None:
                return reason
        return None

    # ---- S7 tick -----------------------------------------------------------

    def tick(self):
        before = self.control.copy()
        t = self.tick_now
        T = t + 1
        cutoff = self.counters()["acceptSeq"]
        remaining = int(self.limits["tickBudget"])
        due = [row for _, row in self.control.rows("job")
               if row["status"] == "pending" and int(row["dueTick"]) <= T]
        due.sort(key=lambda r: (int(r["dueTick"]), int(r["enqueueSeq"])))
        executed = []
        delta_digests = []
        for listed in due:
            J = self.control.get("job", listed["jobId"])
            if J["status"] != "pending":
                # cancelled by a cancel job earlier in this same tick: no longer
                # a pending job, so it is neither charged nor recorded.
                continue
            O = self.control.get("order", J["orderId"])
            if J["kind"] == "stage":
                plan = self.control.get("inbox", O["issuer"])["body"]["plan"]
                cost = stage_cost(plan, int(O["pc"]))
            else:
                plan = None
                cost = 1
            # 0. budget
            if remaining < cost:
                break
            remaining -= cost
            if J["kind"] == "stage":
                self._run_stage(J, O, plan, cost, T, executed, delta_digests)
            else:
                self._run_cancel(J, O, T, executed)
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

    def _run_stage(self, J, O, plan, cost, T, executed, delta_digests):
        s = int(O["pc"])
        actor_id = O["actorId"]
        O = dict(O, budgetUsed=istr(int(O["budgetUsed"]) + cost))
        outcome, reason, work = None, None, None
        if T >= int(O["expiresTick"]):                                    # 1
            outcome, reason = "expired", "EXPIRED"
        elif not authority_ok(                                           # 2
                self.control.get("authority", [J["issuer"][0], actor_id]), "command", T):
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
                        reason = self._try_ops(sim, actor_id, st["ops"])
                        if reason is not None:
                            break
                if reason is None:                                       # 5
                    work = self.state.copy()
                    reason = self._try_ops(work, actor_id, plan[s]["ops"])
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
            O = dict(O, pc=istr(s + 1), deltaSeqs=O["deltaSeqs"] + [delta_seq])
            if s + 1 < len(plan):
                (enqueue_seq,) = self._bump("enqueueSeq")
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

    def _run_cancel(self, J, O, T, executed):
        auth = self.control.get("authority", [J["issuer"][0], O["actorId"]])
        if not authority_ok(auth, "cancel", T):                           # 1
            outcome = "not_available"
        elif O["status"] in LIVE:                                         # 2
            self.control.put("order", O["orderId"], dict(
                O, status="cancelled", reason="CANCELLED", resultTick=istr(T)))
            for _, job in self.control.rows("job"):
                if (job["kind"] == "stage" and job["orderId"] == O["orderId"]
                        and job["status"] == "pending"):
                    self.control.put("job", job["jobId"], dict(job, status="cancelled"))
            outcome = "cancelled"
        else:                                                             # 3
            outcome = "already_terminal"
        self.control.put("job", J["jobId"], dict(J, status="done", outcome=outcome))
        executed.append({"jobId": J["jobId"], "outcome": outcome,
                         "reason": None, "deltaSeq": None})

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
        if any(o["status"] in LIVE for _, o in self.control.rows("order")):  # 4
            return {"code": "NOT_QUIESCENT"}
        before = self.control.copy()                                      # 5
        t = self.tick_now
        self.control.put("rules", "rules",
                         dict(row, rules=new_digest, effectiveTick=istr(t + 1)))
        self.rules = new_digest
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
