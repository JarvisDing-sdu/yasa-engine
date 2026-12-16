"""Cross-check the trusted local marker fixtures independently of YASA.

Only the paired language fixtures in the two catalogs are run. Each case is
compiled in isolation. A finite set of runs cannot prove a negative label.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FLAGS = json.loads((ROOT.parent / "config/benchmark-build.json").read_text())
STUB = r'''
#include <stdint.h>
#include <string.h>

static char sample[64] = "00AlphaTest";
static int seen;

#ifdef __cplusplus
extern "C" {
#endif
char *taint_src(void) { return sample; }
void taint_sink(const char *s) {
    /* sizeof(pointer) can be passed as a numeric value cast to a pointer. */
    if (!s || (uintptr_t)s <= sizeof(char *)) return;
    if (strstr(s, sample + 2)) seen = 1;
}
#ifdef __cplusplus
}
#endif
'''


def calls_for(main, name, cpp):
    if cpp:
        return "example();"
    signature = re.search(r"\bvoid\s+" + re.escape(name) + r"\s*\(([^)]*)\)", main.read_text())
    if not signature:
        raise ValueError(f"Missing entry for {name}")
    arg = signature[1].strip()
    if arg == "void":
        return f"{name}();"
    if re.fullmatch(r"int \w+", arg):
        return " ".join(f"{name}({value});" for value in (0, 1, 2, 3))
    if arg == "struct Pair *p":
        return f'struct Pair item = {{0}}; {name}(&item);'
    raise ValueError(f"Unsupported parameter for {name}: {arg}")


def verify(suite, case, tmp):
    cpp = suite == "sast-cpp"
    root = (ROOT / suite / "case").resolve()
    suffix = ".cpp" if cpp else ".c"
    entry = root / case
    main = entry / ("main" + suffix) if entry.is_dir() else entry.with_suffix(suffix)
    rel = main.relative_to(root).as_posix()
    if not main.resolve().is_relative_to(root) or rel.startswith(("real_api/", "c_semantics/real/")):
        raise ValueError(f"Not a local marker fixture: {case}")
    calls = calls_for(main, entry.name, cpp)
    driver = tmp / ("driver" + suffix)
    binary = tmp / "example"
    driver.write_text(STUB + f'''
#include "{main.name}"
int main(int argc, char **argv) {{
    if (argc > 1) strcpy(sample, "00BravoTest");
    {calls}
    return seen;
}}
''')
    flags = [flag for key, values in FLAGS.items()
             if rel == key or (key.endswith("/") and rel.startswith(key)) for flag in values]
    others = sorted(f for f in entry.glob("*" + suffix) if f != main) if entry.is_dir() else []
    compiler = [os.environ.get("CXX", "clang++"), "-std=c++17"] if cpp else [os.environ.get("CC", "clang"), "-std=gnu11"]
    subprocess.run([*compiler, "-O0", "-w", *flags, "-iquote", main.parent, driver,
                    *others, "-o", binary], check=True, timeout=30)
    observed = [subprocess.run([binary, *args], timeout=3).returncode for args in ([], ["second"])]
    if observed not in ([0, 0], [1, 1]):
        raise ValueError(f"{case}: inconsistent results or execution failure {observed}")
    return bool(observed[0])


def main():
    errors = 0
    with tempfile.TemporaryDirectory(prefix="c-family-labels-") as tmp:
        for suite in ("sast-c", "sast-cpp"):
            groups = json.loads((ROOT / suite / "catalog.json").read_text())
            checked = failed = 0
            for group in groups:
                for pair in group["pairs"]:
                    for side in ("positive", "negative"):
                        case = pair[side]
                        observed = verify(suite, case, Path(tmp))
                        if observed != (side == "positive") or observed != case.endswith("_T"):
                            print(f"Mismatch {case}, observed={observed}", file=sys.stderr)
                            failed += 1
                        checked += 1
            print(f"{suite}: {checked - failed}/{checked} labels confirmed", flush=True)
            errors += failed
    return int(errors != 0)


if __name__ == "__main__":
    sys.exit(main())
