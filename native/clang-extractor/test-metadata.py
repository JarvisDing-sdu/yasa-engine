"""CTest smoke with real compiler AST IDs, same-basename TUs, and system templates."""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def children(node):
    yield node
    for key in ("inner", "array_filler"):
        for child in node.get(key, []):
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
enum Mode { ENABLED = 1 };
int route(int arg) {
  static int saved;
  int (*callback)(int) = local;
  return callback(arg + ENABLED + saved);
}
template<class T> T identity(T v) { return v; }
struct C { int method(); int twice(int v) { int tmp = v; static int count; return tmp + count; } }; C obj;
struct Ref { using slot = int&; slot element(int); };
struct Val { using slot = int; slot element(int); };
struct Vol { using slot = volatile int&; slot element(int); };
int padded[4] = {obj.method(), obj.method()};
unsigned long str_size = sizeof(std::__cxx11::basic_string<char>) + sizeof(MyString);
int OUT(int a) { return wrapper(local(identity(a))) + safe<5> + flag<5> + plain<255>; }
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
    results = {t["name"]: m.get("yasaReturnsLValue", False) for t in children(tree)
               if t.get("kind") == "CXXRecordDecl" and t.get("name") in {"Ref", "Val", "Vol"}
               for m in t.get("inner", []) if m.get("name") == "element"}
    assert results == {"Ref": True, "Val": False, "Vol": False}, results
    assert any(n.get("name") == "local" and n.get("id") == local["id"] for n in children(tree))
    # Graph mode prunes only side-index rows. The adapter must still see
    # the local function pointer and enum, with their original bindings.
    graph = project / "graph"
    subprocess.run([exe, "--compact-graph", "--input", unit, "--output", graph, "--driver", driver, "--context",
                    project / "context.json", "--source-map", project / "map.json", "--", *flags], check=True)
    graph_meta = json.loads((graph / "metadata.json").read_bytes())
    graph_tree = json.loads((graph / "tree.json").read_bytes())
    rows = {ref["name"] for ref in graph_meta["references"]}
    assert {"local", "saved"} <= rows
    assert rows.isdisjoint({"arg", "callback", "ENABLED"})
    refs = {n["referencedDecl"]["name"]: n["referencedDecl"]["id"] for n in children(graph_tree)
            if n.get("kind") == "DeclRefExpr" and "name" in n.get("referencedDecl", {})}
    assert {"arg", "callback", "ENABLED", "local", "saved"} <= refs.keys()
    for symbol in ("callback", "saved", "arg"):
        assert any(n.get("name") == symbol and n.get("id") == refs[symbol] for n in children(graph_tree))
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
    # Standalone export can omit the analysis index, never bodies or bindings.
    dump = project / "dump"
    subprocess.run([exe, "--uast-dump", "--input", unit, "--output", dump, "--driver", driver, "--context",
                    project / "context.json", "--source-map", project / "map.json", "--", *flags], check=True)
    summary = json.loads((dump / "manifest.json").read_bytes())
    assert capabilities["dumpMetadata"] and summary["dumpTransfer"] and not summary["graphTransfer"]
    assert not manifest["dumpTransfer"]
    assert json.loads((dump / "constants.json").read_bytes()) == constants
    assert summary["unsupportedConstants"] == unresolved
    selection = json.loads((dump / "metadata.json").read_bytes())
    assert selection["declarations"] and all(d["kind"] == "FunctionDecl" for d in selection["declarations"])
    assert any(d["name"] == "unusedWrapper" for d in decls)
    assert not any(d["name"] == "unusedWrapper" for d in selection["declarations"])
    # The reference points at a forward declaration. The definition and its
    # predecessor must both survive, as must the calls made inside the wrapper.
    inner = [d for d in selection["declarations"] if d["name"] == "innerWrapper"]
    assert len(inner) == 2 and inner[1]["hasBody"] and inner[1]["previousDecl"] == inner[0]["id"]
    assert [r["declarationId"] for r in selection["references"] if r["name"] == "innerWrapper"] == [inner[0]["id"]]
    assert {r["name"] for r in selection["references"]} >= {"wrapper", "innerWrapper", "local"}
    assert not selection["unsupported"]
    def canonical(t):
        ids = {}
        return re.sub(r'"0x[0-9a-f]+"', lambda m: ids.setdefault(m[0], str(len(ids))),
                      json.dumps(t, sort_keys=True))
    projected = json.loads((dump / "tree.json").read_bytes())
    # Check the compact statement coordinates against the full JSON for every
    # node. Declarations, IDs, the final token length and macro flag survive.
    compact = 0
    for a, b in zip(children(tree), children(projected), strict=True):
        assert a.get("kind") == b.get("kind")
        span = b.get("range", {})
        if isinstance(span.get("begin"), int):
            begin = a["range"]["begin"]
            assert span["begin"] == begin.get("expansionLoc", begin)["offset"]
            assert not b.get("kind", "").endswith("Decl")
            span["begin"] = begin
            compact += 1
        if isinstance(span.get("end"), list):
            end = a["range"]["end"]
            token = end.get("expansionLoc", end)
            assert span["end"] == [token["offset"], token["tokLen"]] + ([1] if "expansionLoc" in end else [])
            span["end"] = end
    assert compact > 0
    assert canonical(tree) == canonical(projected)
    assert {n.get("name") for n in children(projected) if n.get("kind") == "FunctionDecl"} >= {"wrapper", "innerWrapper"}
    return name, local["mangledName"]


def check_graph_enums(exe, driver, root):
    """Only fold whole, plain C enum declarations in the private stream."""
    project = root / "c-enums"
    project.mkdir()
    source = project / "values.c"
    source.write_text("""
enum Sequence { START, SECOND, NEG = -2, FOLLOW, AGAIN = -2, LAST };
enum Wide { SMALL, HUGE = 9007199254740993ULL };
enum Annotated { OLD __attribute__((deprecated)), CURRENT };
typedef struct Forward Forward;
struct Forward { int member; };
typedef struct Point { int x; int y; } Point;
typedef int (*Callback)(int);
int use(void) {
  enum Local { INNER, AFTER };
  return NEG + AGAIN + LAST + AFTER;
}
""")
    raw = subprocess.check_output([driver, "-E", "-std=c11", source], text=True)
    unit = project / "unit.i"
    unit.write_text(raw)
    (project / "map.json").write_text(json.dumps(source_map(raw, project)))
    (project / "context.json").write_text(json.dumps({
        "sourceFile": str(source), "unitId": project.name, "language": "c",
    }))
    target = project / "stream"
    args = [exe, "--compact-graph", "--stream-graph", "--input", unit, "--output", target,
            "--driver", driver, "--context", project / "context.json", "--source-map", project / "map.json",
            "--", "-x", "cpp-output", "-std=c11"]
    request = {"directory": str(project), "argv": list(map(str, args))}
    data = subprocess.check_output([exe, "--serve"], input=(json.dumps(request) + "\n").encode())
    manifest = json.loads((target / "manifest.json").read_bytes())
    assert manifest["streamGraph"] and data.endswith(b"\0")
    tree = json.loads(data[:manifest["files"]["tree.json"]["size"]])
    records = [n for n in tree["inner"] if n["kind"] == "RecordDecl"]
    forward = [n for n in records if n.get("name") == "Forward"]
    assert forward[1]["previousDecl"] == forward[0]["id"]
    point = next(n for n in records if n.get("name") == "Point")
    assert point["completeDefinition"] and point["tagUsed"] == "struct"
    assert [field["name"] for field in point["inner"]] == ["x", "y"]
    alias = next(n for n in tree["inner"] if n.get("name") == "Callback")
    assert alias["type"]["qualType"] == "int (*)(int)"
    for decl in (point, alias):
        assert decl["name"] == raw[decl["loc"]["offset"]:][:decl["loc"]["tokLen"]]
        assert set(decl["range"]["begin"]) == {"offset", "tokLen"}
    enums = {node["name"]: node["inner"] for node in children(tree) if node.get("kind") == "EnumDecl"}
    items = enums["Sequence"]
    assert [item["name"] for item in items] == ["START", "SECOND", "NEG", "FOLLOW", "AGAIN", "LAST"]
    assert all("range" not in item for item in items)
    assert [item["inner"][0]["value"] if "inner" in item else None for item in items] == [
        None, None, "-2", None, "-2", None,
    ]
    ids = {item["name"]: item["id"] for item in items}
    assert len(set(ids.values())) == len(items)
    refs = {node["referencedDecl"]["name"]: node["referencedDecl"]["id"]
            for node in children(tree) if node.get("kind") == "DeclRefExpr"}
    assert all(refs[name] == ids[name] for name in ("NEG", "AGAIN", "LAST"))
    for name in ("Wide", "Annotated", "Local"):
        assert all("range" in item for item in enums[name]), name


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


def check_unsigned_widening(exe, driver, root, triple, long_is_wider):
    """Same spelling, different target: unsigned int fits in long only on LP64."""
    project = root / triple
    project.mkdir()
    source = project / "index.cpp"
    source.write_text("""
long index_of(unsigned int value) { return value; }
int narrow(unsigned int value) { return value; }
unsigned int negative(int value) { return value; }
long nested(int value) { return static_cast<unsigned short>(value); }
int truth(bool value) { return value; }
signed char byte_of(unsigned char value) { return value; }
short half_of(unsigned short value) { return value; }
long long too_wide(unsigned long long value) { return value; }
short truncated(unsigned int value) { return value; }
static_assert(static_cast<signed char>(255u) == -1, "byte");
static_assert(static_cast<short>(32768u) == -32768, "half");
static_assert(static_cast<int>(0x80000000u) == -2147483647 - 1, "sign");
static_assert(static_cast<int>(0xffffffffu) == -1, "all ones");
""")
    platform = "--target=" + triple
    raw = subprocess.check_output([driver, platform, "-E", "-std=c++17", source], text=True)
    unit = project / "unit.ii"
    unit.write_text(raw)
    (project / "map.json").write_text(json.dumps(source_map(raw, project)))
    (project / "context.json").write_text(json.dumps({
        "sourceFile": str(source), "unitId": triple, "language": "cpp",
    }))
    out = project / "ast"
    subprocess.run([exe, "--input", unit, "--output", out, "--driver", driver, "--context",
                    project / "context.json", "--source-map", project / "map.json", "--",
                    "-x", "c++-cpp-output", platform, "-std=c++17"], check=True)
    tree = json.loads((out / "tree.json").read_bytes())
    proofs = {fn["name"]: sum(1 for c in children(fn) if c.get("yasaUnsignedWidening"))
              for fn in tree["inner"] if fn.get("kind") == "FunctionDecl"}
    assert proofs == {"index_of": int(long_is_wider), "narrow": 0, "negative": 0, "nested": 1, "truth": 0,
                      "byte_of": 0, "half_of": 0, "too_wide": 0, "truncated": 0}, proofs
    widths = {fn["name"]: [c["yasaSignedCastBits"] for c in children(fn) if "yasaSignedCastBits" in c]
              for fn in tree["inner"] if fn.get("kind") == "FunctionDecl"}
    assert widths == {"index_of": [] if long_is_wider else [32], "narrow": [32], "negative": [],
                      "nested": [], "truth": [], "byte_of": [8], "half_of": [16], "too_wide": [],
                      "truncated": []}, widths


def check_default_templates(exe, driver, root):
    project = root / "defaults"
    project.mkdir()
    source = project / "template.cpp"
    source.write_text("""
namespace first { template<class T> struct Value {}; }
namespace other { template<class T> struct Value {}; }
template<class T> using Holder = first::Value<T>;
template<template<class> class Factory = other::Value> struct Item {};
template<template<class> class Alias = Holder> struct Wrapper {};
template<class T, template<class> class Deferred = T::template Pick> struct Dependent {};
template<template<class> class A, template<class> class B = A> struct Reuse {};
template<class T> struct Box { T field; };
template<class T> struct Box<T*> { T *ptr; };
template<> struct Box<char> { int c; };
template<class T> T choice(T v) { return v; }
template<> char choice(char v) { return 'a'; }
Box<char> a;
Box<int> b;
Box<int*> c;
Box<double>* opaque;
bool check_pointer() { return __is_pointer(int*); }
bool check_scalar() { return __is_pointer(int); }
template<class T> bool check_dependent() { return __is_pointer(T); }
int use() { return choice(b.field) + choice('c'); }
void observe_line(unsigned line = __builtin_LINE(), const char* fn = __builtin_FUNCTION());
void ignore_column(unsigned column = __builtin_COLUMN());
#line 33 "caller.cpp"
void invoke() { observe_line(); ignore_column(); }
#line 44 "other.cpp"
void again() { observe_line(); }
""")
    unit = project / "unit.ii"
    raw = subprocess.check_output([driver, "-E", "-std=c++17", source], text=True)
    unit.write_text(raw)
    (project / "map.json").write_text(json.dumps(source_map(raw, project)))
    (project / "context.json").write_text(json.dumps({
        "sourceFile": str(source), "unitId": "defaults", "language": "cpp",
    }))
    out = project / "ast"
    subprocess.run([exe, "--uast-dump", "--input", unit, "--output", out, "--driver", driver,
                    "--context", project / "context.json", "--source-map", project / "map.json",
                    "--", "-x", "c++-cpp-output", "-std=c++17"], check=True)
    tree = json.loads((out / "tree.json").read_bytes())
    params = {n["name"]: n.get("yasaDefaultTemplate") for n in children(tree)
              if n.get("kind") == "TemplateTemplateParmDecl"}
    other, = (n for n in tree["inner"] if n.get("name") == "other")
    target, = (n for n in children(other) if n.get("kind") == "CXXRecordDecl" and n.get("completeDefinition"))
    alias, = (n for n in children(tree) if n.get("kind") == "TypeAliasDecl" and n.get("name") == "Holder")
    assert params["Factory"] == {"declarationId": target["id"], "kind": "CXXRecordDecl",
                                 "qualifiedName": "other::Value"}, params
    assert params["Alias"] == {"declarationId": alias["id"], "kind": "TypeAliasDecl",
                               "qualifiedName": "Holder"}, params
    assert params["Deferred"] is None and params["A"] is None and params["B"] is None, params
    instances = {(n["kind"], n["name"], n["id"], n.get("yasaTemplateInstance"))
                 for n in children(tree)
                 if n.get("kind") in ("FunctionDecl", "ClassTemplateSpecializationDecl")
                 and n.get("name") in ("choice", "Box") and n.get("range", {}).get("begin")}
    for name, count in (("Box", 2), ("choice", 1)):
        assert sum(label == "implicit" and spelling == name
                   for _, spelling, _, label in instances) == count, instances
        assert any(label == "explicit" and spelling == name
                   for _, spelling, _, label in instances), instances
    assert sum(label == "undeclared" and spelling == "Box"
               for _, spelling, _, label in instances) == 1, instances
    predicates = {fn["name"]: [expr.get("yasaTraitResult") for expr in children(fn)
                              if expr.get("kind") == "TypeTraitExpr"]
                  for fn in children(tree) if fn.get("kind") == "FunctionDecl"
                  and fn.get("name", "").startswith("check_")}
    assert predicates == {"check_pointer": [True], "check_scalar": [False],
                          "check_dependent": [None]}, predicates
    locations = {fn["name"]: [expr.get("yasaSourceLocation") for expr in children(fn)
                              if expr.get("kind") == "SourceLocExpr"]
                 for fn in tree["inner"] if fn.get("name") in ("observe_line", "invoke", "again")}
    assert locations == {"observe_line": [None, None],
                         "invoke": [{"kind": "line", "value": 33}, {"kind": "function", "value": "invoke"}, None],
                         "again": [{"kind": "line", "value": 44}, {"kind": "function", "value": "again"}]}, locations


def main():
    exe, driver = map(lambda x: Path(x).resolve(), sys.argv[1:3])
    capabilities = json.loads(subprocess.check_output([exe, "--capabilities"]))
    assert capabilities["driverPath"] == str(driver.resolve()), capabilities
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        check_unsigned_widening(exe, driver, root, "x86_64-unknown-linux-gnu", True)
        check_unsigned_widening(exe, driver, root, "i386-unknown-linux-gnu", False)
        check_default_templates(exe, driver, root)
        check_graph_enums(exe, driver, root)
        check_empty_selection(exe, driver, root, "c", "cpp-output", "-std=c11")
        check_empty_selection(exe, driver, root, "cpp", "c++-cpp-output", "-std=c++17")
        headers = root / "include"
        headers.mkdir()
        (headers / "sentinel.hpp").write_text('''struct Startup { Startup(); };
inline int innerWrapper(int);
inline int wrapper(int x) { return innerWrapper(x); }
inline int innerWrapper(int x) { return x + 1; }
inline int unusedWrapper(int x) { return innerWrapper(x); }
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
