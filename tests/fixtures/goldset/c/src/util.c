#include "util.h"

static int twice(int n) {
    return n * 2;
}

int format(int n) {
    return twice(n);
}

void log_msg(const char *msg) {
}

int factorial(int n) {
    return n <= 1 ? 1 : n * factorial(n - 1);
}
