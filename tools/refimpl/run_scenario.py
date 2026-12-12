"""Scenario runner for the reference implementation (profile v2 S10, M1 S8).

    python tools/refimpl/run_scenario.py <scenario.json> [--out <golden.json>]

Without --out the golden document is printed to stdout.  The generator is chosen
by params.schema: a "g2-params-*" schema is g2 (only g2-params-v9 validates: rules r11),
anything else g1 (rules r2).  Phase 2 M1 adds the step {"op":"incarnate","principal","settlement"}
(P2 S10; success code INCARNATED).
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import mwref  # noqa: E402

SCENARIO_KEYS = {"name", "seed", "params", "steps"}
OPTIONAL_SCENARIO_KEYS = {"worldId"}
# op -> allowed exact field sets
STEP_KEYS = {"accept": [{"op", "as", "payload"}],
             "acceptRaw": [{"op", "as", "utf8"}, {"op", "as", "hex"}],
             "tick": [{"op", "count"}],
             "switchRules": [{"op", "rules"}],
             "adopt": [{"op", "payload"}],
             # raw-body form of adopt (S10): bodies outside the C1 domain
             "adoptRaw": [{"op", "utf8"}, {"op", "hex"}],
             # P2 S10: the admin op incarnate (g2 worlds)
             "incarnate": [{"op", "principal", "settlement"}]}
RE_HEX_BYTES = re.compile(r"([0-9a-f]{2})*")


class ScenarioError(ValueError):
    pass


def load_scenario(path):
    with open(path, "rb") as f:
        data = f.read()
    if any(b > 0x7F for b in data):
        raise ScenarioError("scenario file must be ASCII only")
    try:
        scn = mwref.strict_parse(data)
    except mwref.StrictError as e:
        raise ScenarioError("scenario file is not strict C1 JSON: %s" % e)
    if (not isinstance(scn, dict) or not SCENARIO_KEYS <= set(scn)
            or not set(scn) <= SCENARIO_KEYS | OPTIONAL_SCENARIO_KEYS):
        raise ScenarioError("scenario must have name, seed, params, steps (and optionally worldId)")
    if not isinstance(scn["name"], str) or not isinstance(scn["steps"], list):
        raise ScenarioError("scenario name/steps have the wrong type")
    if "worldId" in scn and not mwref.is_id(scn["worldId"]):
        raise ScenarioError("scenario worldId must be an Id")
    for step in scn["steps"]:
        if (not isinstance(step, dict) or step.get("op") not in STEP_KEYS
                or set(step) not in STEP_KEYS[step["op"]]):
            raise ScenarioError("malformed step: %r" % (step,))
        op = step["op"]
        if op == "tick" and not mwref.is_int_string(step["count"]):
            raise ScenarioError("tick count must be an IntString")
        if op in ("accept", "acceptRaw") and not isinstance(step["as"], str):
            raise ScenarioError("step 'as' must be a string")
        if op in ("acceptRaw", "adoptRaw") and "utf8" in step and not isinstance(step["utf8"], str):
            raise ScenarioError("%s utf8 must be a string" % op)
        if op in ("acceptRaw", "adoptRaw") and "hex" in step and not (
                isinstance(step["hex"], str) and RE_HEX_BYTES.fullmatch(step["hex"])):
            raise ScenarioError("%s hex must be lowercase hex of whole bytes" % op)
        if op == "switchRules" and not isinstance(step["rules"], str):
            raise ScenarioError("switchRules rules must be a string")
        if op == "incarnate" and not (isinstance(step["principal"], str) and isinstance(step["settlement"], str)):
            raise ScenarioError("incarnate principal/settlement must be strings")
    return scn


def raw_bytes(step):
    """The raw input bytes of an acceptRaw or adoptRaw step."""
    if "hex" in step:
        return bytes.fromhex(step["hex"])
    return step["utf8"].encode("utf-8")


def _head_view(world):
    h = world.head()
    return {"commitNo": h["commitNo"], "tick": h["tick"], "stateRoot": h["stateRoot"],
            "controlRoot": h["controlRoot"], "logHead": h["logHead"]}


def run_scenario(scn, observe=None):
    """Run a parsed scenario.  Returns (golden_document, world).

    observe(index, step_kind, result, world), if given, is called after every
    expanded step (test hook; does not influence the output).

    A g2 scenario whose Parameters are rejected (M1 S2, S3.3) yields the
    genesis-failure golden {name, genesisError, stage} and world None.
    """
    try:
        world = mwref.World(scn["seed"], scn["params"],
                            world_id=scn.get("worldId", mwref.DEFAULT_WORLD_ID))
    except mwref.GenesisError as e:
        return {"name": scn["name"], "genesisError": "INVALID_PARAMS", "stage": e.stage}, None
    g = world.head()
    golden = {
        "name": scn["name"],
        "genesis": {"genDigest": world.gen, "rulesDigest": world.rules,
                    "paramsDigest": world.params_digest,
                    "stateRoot": g["stateRoot"], "controlRoot": g["controlRoot"],
                    "logHead": g["logHead"]},
        "steps": [],
    }
    if world.gen_id == "g2":
        golden["genesis"].update(world.genesis_view_g2())

    def emit(kind, result):
        entry = {"code": result["code"]}
        entry.update(_head_view(world))
        golden["steps"].append(entry)
        if observe is not None:
            observe(len(golden["steps"]) - 1, kind, result, world)

    for step in scn["steps"]:
        op = step["op"]
        if op == "accept":
            emit(op, world.accept(step["as"], step["payload"]))
        elif op == "acceptRaw":
            emit(op, world.accept_raw(step["as"], raw_bytes(step)))
        elif op == "switchRules":
            emit(op, world.switch_rules(step["rules"]))
        elif op == "adopt":
            emit(op, world.adopt(step["payload"]))
        elif op == "adoptRaw":
            emit(op, world.adopt_raw(raw_bytes(step)))
        elif op == "incarnate":
            emit(op, world.incarnate(step["principal"], step["settlement"]))
        else:
            for _ in range(int(step["count"])):
                emit(op, world.tick())
    golden["final"] = world.final_view()
    return golden, world


def dump_golden(golden):
    """Serialised golden document: ASCII, 2-space indent, insertion order, LF, final LF."""
    return json.dumps(golden, indent=2, ensure_ascii=True) + "\n"


def main(argv):
    args = list(argv[1:])
    out = None
    if "--out" in args:
        i = args.index("--out")
        if i + 1 >= len(args):
            print("--out needs a path", file=sys.stderr)
            return 2
        out = args[i + 1]
        del args[i:i + 2]
    if len(args) != 1:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    try:
        scn = load_scenario(args[0])
        golden, _ = run_scenario(scn)
    except (ScenarioError, mwref.DeclError, mwref.StrictError) as e:
        print("error: %s" % e, file=sys.stderr)
        return 2
    text = dump_golden(golden)
    if out is None:
        sys.stdout.buffer.write(text.encode("ascii"))
    else:
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        with open(out, "wb") as f:
            f.write(text.encode("ascii"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
