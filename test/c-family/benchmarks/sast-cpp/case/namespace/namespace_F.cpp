extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

namespace left {
const char *read(const char *x) { return x; }
}
namespace right {
const char *read(const char *x) { return "constant"; }
}

void example() {
    taint_sink(right::read(taint_src()));
}
