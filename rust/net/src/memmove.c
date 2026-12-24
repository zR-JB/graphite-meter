#include <stddef.h>
#include <stdint.h>
#include <string.h>

// musl on x86_64 copies backwards byte by byte, even a buffer onto itself, as aws-lc-rs asks for every opened TLS record.
void *memmove(void *to, const void *from, size_t bytes) {
    if (to == from) return to;
    if ((uintptr_t)to - (uintptr_t)from >= bytes) return memcpy(to, from, bytes);
    unsigned char *target = to;
    const unsigned char *source = from;
    while (bytes >= sizeof(size_t)) {
        size_t word;
        bytes -= sizeof word;
        memcpy(&word, source + bytes, sizeof word);
        memcpy(target + bytes, &word, sizeof word);
    }
    while (bytes--) target[bytes] = source[bytes];
    return to;
}
