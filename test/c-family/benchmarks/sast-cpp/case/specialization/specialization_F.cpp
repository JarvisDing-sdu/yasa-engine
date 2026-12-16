extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

template <typename T>
const char *select_value(const char *value) { return "constant"; }

template <>
const char *select_value<int>(const char *value) { return value; }

void example() {
    taint_sink(select_value<long>(taint_src()));
}
