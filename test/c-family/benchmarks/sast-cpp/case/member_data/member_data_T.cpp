extern "C" char *taint_src();
extern "C" void taint_sink(const char *);

struct Pair { const char *left; const char *right; };

void example() {
    Pair item{taint_src(), "constant"};
    const char *Pair::*field = &Pair::left;
    taint_sink(item.*field);
}
