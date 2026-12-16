extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

const char *&slot(const char *&value) { return value; }

void example() {
    const char *first = "constant";
    const char *second = "constant";
    slot(second) = taint_src();
    taint_sink(first);
}
