extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

void example() {
    const char *value = "constant";
    auto &copy = value;
    copy = taint_src();
    taint_sink(value);
}
