"""Regenerates fixtures/golden/<name>.json for every fixtures/scenarios/<name>.json.

    python tools/refimpl/make_golden.py [--check]

--check writes nothing and exits 1 if any golden file is missing or stale.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)

from run_scenario import load_scenario, run_scenario, dump_golden  # noqa: E402


def main(argv):
    check_only = "--check" in argv[1:]
    src = os.path.join(ROOT, "fixtures", "scenarios")
    dst = os.path.join(ROOT, "fixtures", "golden")
    os.makedirs(dst, exist_ok=True)
    stale = 0
    for fname in sorted(os.listdir(src)):
        if not fname.endswith(".json"):
            continue
        scn = load_scenario(os.path.join(src, fname))
        if scn["name"] + ".json" != fname:
            print("error: %s declares name %r" % (fname, scn["name"]), file=sys.stderr)
            return 2
        golden, _ = run_scenario(scn)
        data = dump_golden(golden).encode("utf-8")
        path = os.path.join(dst, fname)
        if check_only:
            current = None
            if os.path.exists(path):
                with open(path, "rb") as f:
                    current = f.read()
            status = "ok" if current == data else "STALE"
            stale += status != "ok"
            print("%-7s fixtures/golden/%s" % (status, fname))
        else:
            with open(path, "wb") as f:
                f.write(data)
            print("wrote   fixtures/golden/%s" % fname)
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
