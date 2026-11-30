"""Scenario runner for the Phase 0 reference implementation (profile S10).

    python tools/refimpl/run_scenario.py <scenario.json> [--out <golden.json>]

Without --out the golden document is printed to stdout.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import mwref  # noqa: E402

STEP_KEYS = {"accept": {"op", "as", "payload"},
             "acceptRaw": {"op", "as", "utf8"},
             "tick": {"op", "count"}}


class ScenarioError(ValueError):
    pass


def load_scenario(path):
    with open(path, "rb") as f:
        data = f.read()
    try:
        scn = mwref.strict_parse(data)
    except mwref.StrictError as e:
        raise ScenarioError("scenario file is not strict C1 JSON: %s" % e)
    if not isinstance(scn, dict) or set(scn) != {"name", "seed", "params", "steps"}:
        raise ScenarioError("scenario must have exactly name, seed, params, steps")
    if not isinstance(scn["name"], str) or not isinstance(scn["steps"], list):
        raise ScenarioError("scenario name/steps have the wrong type")
    for step in scn["steps"]:
        if (not isinstance(step, dict) or step.get("op") not in STEP_KEYS
                or set(step) != STEP_KEYS[step["op"]]):
            raise ScenarioError("malformed step: %r" % (step,))
        if step["op"] == "tick" and not mwref.is_int_string(step["count"]):
            raise ScenarioError("tick count must be an IntString")
        if step["op"] != "tick" and not isinstance(step["as"], str):
            raise ScenarioError("step 'as' must be a string")
        if step["op"] == "acceptRaw" and not isinstance(step["utf8"], str):
            raise ScenarioError("acceptRaw utf8 must be a string")
    return scn


def _head_view(world):
    h = world.head()
    return {"commitNo": h["commitNo"], "tick": h["tick"], "stateRoot": h["stateRoot"],
            "controlRoot": h["controlRoot"], "logHead": h["logHead"]}


def run_scenario(scn, observe=None):
    """Run a parsed scenario.  Returns (golden_document, world).

    observe(index, step_kind, result, world), if given, is called after every
    expanded step (test hook; does not influence the output).
    """
    world = mwref.World(scn["seed"], scn["params"])
    g = world.head()
    golden = {
        "name": scn["name"],
        "genesis": {"genDigest": world.gen, "rulesDigest": world.rules,
                    "paramsDigest": world.params_digest,
                    "stateRoot": g["stateRoot"], "controlRoot": g["controlRoot"],
                    "logHead": g["logHead"]},
        "steps": [],
    }

    def emit(kind, result):
        entry = {"code": result["code"]}
        entry.update(_head_view(world))
        golden["steps"].append(entry)
        if observe is not None:
            observe(len(golden["steps"]) - 1, kind, result, world)

    for step in scn["steps"]:
        if step["op"] == "accept":
            emit("accept", world.accept(step["as"], step["payload"]))
        elif step["op"] == "acceptRaw":
            emit("acceptRaw", world.accept_raw(step["as"], step["utf8"].encode("utf-8")))
        else:
            for _ in range(int(step["count"])):
                emit("tick", world.tick())
    golden["final"] = world.final_view()
    return golden, world


def dump_golden(golden):
    """Serialised golden document: 2-space indent, insertion order, LF, final LF."""
    return json.dumps(golden, indent=2, ensure_ascii=False) + "\n"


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
        sys.stdout.buffer.write(text.encode("utf-8"))
    else:
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        with open(out, "wb") as f:
            f.write(text.encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
