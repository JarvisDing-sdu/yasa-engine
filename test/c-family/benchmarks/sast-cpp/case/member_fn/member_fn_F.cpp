extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Box {
    const char *value;
    const char *read() const { return value; }
    const char *fixed() const { return "constant"; }
};

void example() {
    Box item{taint_src()};
    auto call = &Box::fixed;
    taint_sink((item.*call)());
}
