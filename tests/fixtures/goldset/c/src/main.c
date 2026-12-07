#include <stdio.h>
#include "util.h"

static int twice(int n) {
    return n + n;
}

void run(void) {
    log_msg("start");
    format(factorial(5));
    twice(1);
}

void shutdown(void) {
    printf("bye\n");
}
