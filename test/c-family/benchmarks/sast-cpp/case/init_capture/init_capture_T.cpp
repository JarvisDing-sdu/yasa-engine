extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

void example() {
    const char *input = taint_src();
    const char *fixed = "constant";
    auto read = [saved = input] { return saved; };
    taint_sink(read());
}
