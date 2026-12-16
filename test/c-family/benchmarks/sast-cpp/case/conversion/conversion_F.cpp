extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Text {
    const char *value;
    operator const char *() const { return "constant"; }
};

void example() {
    Text text{taint_src()};
    taint_sink(text);
}
