extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

template <bool Keep>
const char *choose(const char *value) {
    if constexpr (Keep) {
        return value;
    } else {
        return "constant";
    }
}

void example() {
    taint_sink(choose<false>(taint_src()));
}
