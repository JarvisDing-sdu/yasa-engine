extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Record { const char *a; const char *b; };

void example() {
    Record record{taint_src(), "constant"};
    auto [first, second] = record;
    taint_sink(second);
}
