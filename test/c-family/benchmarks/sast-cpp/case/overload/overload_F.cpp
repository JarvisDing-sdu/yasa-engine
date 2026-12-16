extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

const char *select_value(int, const char *x) { return x; }
const char *select_value(long, const char *x) { return "constant"; }

void example() {
    taint_sink(select_value(0L, taint_src()));
}
