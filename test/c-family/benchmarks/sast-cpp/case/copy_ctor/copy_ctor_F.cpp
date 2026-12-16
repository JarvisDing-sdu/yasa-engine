extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Box {
    const char *value;
    explicit Box(const char *p) : value(p) {}
    Box(const Box &other) : value("constant") {}
};

void example() {
    Box original(taint_src());
    Box copy(original);
    taint_sink(copy.value);
}
