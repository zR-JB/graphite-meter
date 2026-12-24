#include <stddef.h>

void *__real_memmove(void *to, const void *from, size_t bytes);

// aws-lc-rs copies every opened TLS record onto itself, which musl on x86_64 does byte by byte.
void *__wrap_memmove(void *to, const void *from, size_t bytes) {
    return to == from ? to : __real_memmove(to, from, bytes);
}
