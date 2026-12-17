"""CTest smoke with real compiler AST IDs, same-basename TUs, and system templates."""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def children(node):
    yield node
    for child in node.get("inner", []):
        yield from children(child)


def source_map(raw, cwd):
    """Record the physical unit's generated line numbers and compiler presumed origins."""
    origin, line, system = "", 0, False
    segments = []
    marker = re.compile(r'^#\s+(\d+) "([^"]+)"(?:\s+(.*))?$')
    for generated, text in enumerate(raw.splitlines(), 1):
        match = marker.match(text)
        if match:
            line, origin = int(match[1]), match[2]
            if not origin.startswith("<"):
                origin = str((cwd / origin).resolve())
            system = "3" in (match[3] or "").split()
        elif origin:
            segments.append({"generatedStartLine": generated, "generatedEndLine": generated,
                             "origin": {"file": origin, "line": line, "system": system, "physicalFile": origin}})
            line += 1
    return segments


def check_tu(exe, driver, root, name, capabilities):
    project = root / name
    project.mkdir()
    source = project / "common.cpp"
    source.write_text('''#include <sentinel.hpp>
static int local(int a) { return a + 1; }
template<class T> T identity(T v) { return v; }
struct C { int method(); int twice(int v) { int tmp = v; static int count; return tmp + count; } }; C obj;
int padded[4] = {obj.method(), obj.method()};
unsigned long str_size = sizeof(std::__cxx11::basic_string<char>) + sizeof(MyString);
int OUT(int a) { return local(identity(a)) + safe<5> + flag<5> + plain<255>; }
'''.replace("OUT", name))
    raw = subprocess.check_output([driver, "-E", "-x", "c++", "-std=c++17", "-funsigned-char",
                                  "-isystem", root / "include", source], text=True)
    unit = project / "unit.ii"
    unit.write_text(raw)
    flags = ["-x", "c++-cpp-output", "-std=c++17", "-funsigned-char"]
    oracle = json.loads(subprocess.check_output([driver, *flags, "-Xclang", "-ast-dump=json", "-fsyntax-only", unit]))
    baseline = list(children(oracle))
    (project / "map.json").write_text(json.dumps(source_map(raw, project)))
    (project / "context.json").write_text(json.dumps({"sourceFile": str(source), "unitId": name, "language": "cpp"}))
    target = project / "native"
    subprocess.run([exe, "--input", unit, "--output", target, "--driver", driver, "--context",
                    project / "context.json", "--source-map", project / "map.json", "--", *flags], check=True)
    manifest = json.loads((target / "manifest.json").read_bytes())
    assert manifest["complete"] and manifest["unitId"] == name, manifest
    assert manifest["driverPath"] == capabilities["driverPath"] == str(driver.resolve())
    metadata = json.loads((target / "metadata.json").read_bytes())
    constants = json.loads((target / "constants.json").read_bytes())
    unresolved = manifest["unsupportedConstants"]
    specializations = {decl["name"]: decl["mangledName"] for decl in baseline
                       if decl.get("kind") == "VarTemplateSpecializationDecl" and decl.get("mangledName")}
    assert constants[specializations["safe"]] == "25"
    assert constants[specializations["flag"]] is True
    assert unresolved[specializations["wide"]] == "outside-js-safe-integer"
    assert unresolved[specializations["wider"]] == "outside-js-safe-integer"
    assert specializations["wider"] not in constants
    assert unresolved[specializations["plain"]] == "plain-char-signedness"

    pattern = raw.index("value;", raw.index("Holder<T>::value"))
    concrete = raw.index("value{}", raw.index("Holder<int>::value"))
    ctors = {row["offset"]: row.get("globalInitializer", False) for row in metadata["unsupported"]
             if row["kind"] == "CXXConstructExpr"}
    assert ctors.get(pattern) is False and ctors.get(concrete) is True, ctors
    # JSONDumper stores the filler and its explicit sibling calls under array_filler.
    # Their direct children are outside the legacy reader's "inner" arrays.
    assert not any(row["kind"] == "CXXMemberCallExpr" for row in metadata["unsupported"])

    decls = metadata["declarations"]
    local = next(row for row in decls if row["name"] == "local" and row["kind"] == "FunctionDecl")
    assert local["storage"] == "static"
    assert any(ref["name"] == "local" and ref["declarationId"] == local["id"] for ref in metadata["references"])
    # IDs in the native AST and metadata have to agree within THIS translation unit.
    tree = json.loads((target / "tree.json").read_bytes())
    assert any(n.get("name") == "local" and n.get("id") == local["id"] for n in children(tree))
    twice = next(n for n in children(tree) if n.get('name') == 'twice' and n.get('kind') == 'CXXMethodDecl')
    locals_ = {n['name']: n.get('functionId') for n in decls if n['name'] in ('tmp', 'count')}
    assert locals_ == {'tmp': twice['id'], 'count': twice['id']}, locals_
    # Retained std::basic_string summary shells keep native and fallback UAST parity under C++17.
    string_specs = [n for n in children(tree) if n.get("kind") == "ClassTemplateSpecializationDecl" and n.get("name") == "basic_string"]
    string_methods = {c.get("name") for spec in string_specs for c in spec.get("inner", []) if c.get("kind") == "CXXMethodDecl"}
    assert string_methods == {"assign", "append", "c_str", "data"}, string_methods
    assert not any(n.get("kind") == "CXXRecordDecl" and n.get("name") == "MyString" for n in children(tree))
    instances = [row for row in decls if row["name"] == "identity" and row["kind"] == "FunctionDecl"]
    assert all(row.get("template") for row in instances) and any("mangledName" in row for row in instances)
    assert any("mangledName" not in row for row in instances)
    return name, local["mangledName"]


def check_empty_selection(exe, driver, root, language, pp_language, std):
    """An inactive branch leaves no project declarations after preprocessing."""
    project = root / ("empty-" + language)
    project.mkdir()
    source = project / ("inactive." + language)
    source.write_text("#if ENABLED\nint selected(void) { return 1; }\n#endif\n")
    raw = subprocess.check_output([driver, "-E", std, "-DENABLED=0", source], text=True)
    unit = project / ("unit.i" if language == "c" else "unit.ii")
    unit.write_text(raw)
    (project / "map.json").write_text(json.dumps(source_map(raw, project)))
    (project / "context.json").write_text(json.dumps({
        "sourceFile": str(source), "unitId": project.name, "language": language,
    }))
    target = project / "native"
    subprocess.run([exe, "--input", unit, "--output", target, "--driver", driver, "--context",
                    project / "context.json", "--source-map", project / "map.json", "--",
                    "-x", pp_language, std], check=True)
    tree = json.loads((target / "tree.json").read_bytes())
    assert tree["kind"] == "TranslationUnitDecl" and tree.get("inner") == [], tree


def main():
    exe, driver = map(lambda x: Path(x).resolve(), sys.argv[1:3])
    capabilities = json.loads(subprocess.check_output([exe, "--capabilities"]))
    assert capabilities["driverPath"] == str(driver.resolve()), capabilities
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        check_empty_selection(exe, driver, root, "c", "cpp-output", "-std=c11")
        check_empty_selection(exe, driver, root, "cpp", "c++-cpp-output", "-std=c++17")
        headers = root / "include"
        headers.mkdir()
        (headers / "sentinel.hpp").write_text('''struct Startup { Startup(); };
template<class T> struct Holder { static Startup value; };
template<class T> Startup Holder<T>::value;
template<> Startup Holder<int>::value{};
template<unsigned N> constexpr int safe = int(N * N);
template<unsigned N> constexpr bool flag = N % 2 == 1;
template<unsigned N> constexpr char plain = static_cast<char>(N);
template<unsigned N> constexpr unsigned long long wide = (1ULL << N) - 1;
static_assert(wide<63> > 0, "instantiate unrelated wide value");
template<unsigned N> constexpr unsigned __int128 wider = (static_cast<unsigned __int128>(1) << N) + 7;
static_assert(wider<80> != 7, "do not truncate to the low word");
namespace std { namespace __cxx11 {
template<class T> struct basic_string {
  basic_string &assign(const T *);
  basic_string &append(const T *);
  const T *c_str() const;
  T *data();
  void ignored();
};
} }
struct MyString { void assign(const char *); };
''')
        left = check_tu(exe, driver, root, "left", capabilities)
        right = check_tu(exe, driver, root, "right", capabilities)
        assert left[0] != right[0] and left[1] == right[1]


if __name__ == "__main__":
    main()
