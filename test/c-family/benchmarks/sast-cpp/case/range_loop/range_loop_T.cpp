extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

void example() {
    const char *items[] = {"constant"};
    for (auto &item : items) {
        item = taint_src();
    }
    taint_sink(items[0]);
}
