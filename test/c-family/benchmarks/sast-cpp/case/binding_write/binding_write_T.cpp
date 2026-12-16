extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Slot { const char *value; };

void example() {
    Slot item{"constant"};
    auto & [alias] = item;
    alias = taint_src();
    taint_sink(item.value);
}
