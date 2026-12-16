extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

const char *read(const char *x = taint_src()) { return x; }

void example() {
    taint_sink(read("constant"));
}
