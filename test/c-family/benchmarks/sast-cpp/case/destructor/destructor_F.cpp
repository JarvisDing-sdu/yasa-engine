extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Writer {
    const char *&target;
    const char *value;
    ~Writer() { target = value; }
};

void example() {
    const char *first = "constant";
    const char *second = "constant";
    {
        Writer writer{second, taint_src()};
    }
    taint_sink(first);
}
