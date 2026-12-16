extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Event { const char *data; const char *other; };

void example() {
    try {
        throw Event{taint_src(), "constant"};
    } catch (const Event &event) {
        taint_sink(event.other);
    }
}
