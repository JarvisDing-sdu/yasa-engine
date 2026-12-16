extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Select {
    const char *first;
    const char *second;
    const char *operator()() const { return second; }
};

void example() {
    Select pick{taint_src(), "constant"};
    taint_sink(pick());
}
