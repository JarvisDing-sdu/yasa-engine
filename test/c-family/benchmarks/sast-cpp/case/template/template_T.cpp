extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

template <typename T>
T first(T a, T b) { return a; }

void example() {
    const char *input = taint_src();
    const char *constant = "constant";
    taint_sink(first(input, constant));
}
