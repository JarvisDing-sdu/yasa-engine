extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Record {
    const char *first;
    const char *second;
    explicit Record(const char *p) : first(p), second("constant") {}
};

void example() {
    Record item(taint_src());
    taint_sink(item.second);
}
