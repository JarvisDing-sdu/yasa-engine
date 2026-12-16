extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

void example() {
    const char *first = taint_src();
    const char *second = "constant";
    const char *&alias = second;
    taint_sink(alias);
}
