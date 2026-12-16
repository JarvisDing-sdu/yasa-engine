extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Base {
    virtual const char *read(const char *value) { return "constant"; }
};

struct Derived : Base {
    const char *read(const char *value) override { return value; }
};

void example() {
    Derived item;
    Base &view = item;
    taint_sink(view.read(taint_src()));
}
