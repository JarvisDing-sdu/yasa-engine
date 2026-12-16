extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

void example() {
    const char *item = taint_src();
    auto read = [&item]() { return item; };
    item = "constant";
    taint_sink(read());
}
