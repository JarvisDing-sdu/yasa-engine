extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Base { const char *value = "constant"; };
struct Derived : Base { const char *value = "constant"; };

void example() {
    Derived item;
    item.value = taint_src();
    taint_sink(item.Base::value);
}
