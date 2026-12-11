/*
 * webpod: lazy RAM restore (docs/design/snapshot.md, "Lazy RAM restore").
 *
 * A guest resumed from a memory snapshot may run before all of its RAM is in. The host (the FS Worker) writes
 * each chunk of the shared RAM block into place, then sets the chunk's bit in `resident`. Accesses to guest
 * RAM wait first for the chunks they touch, at the two places a host pointer to it is taken: a TLB fill
 * (accel/tcg/cputlb.c: every access by guest code, and the code it translates) and the physical memory
 * accesses that bypass the TLB (system/physmem.c: page table walks, device DMA, virtio's ring caches, QEMU's
 * own). A chunk stays resident once it is in, so a TLB entry made after its wait needs no check.
 *
 * Announced with the RAM block, Module.onWebpodChannel({ kind: "ram", id, offset, size, lazy }), `lazy` the
 * offset of this struct in the wasm memory. Layout (little-endian u32 words):
 *    0 magic        0x524c5057 ("WPLR")
 *    4 chunk_shift  log2 of the chunk size (16: 64 KiB, a boot snapshot's RAM chunks)
 *    8 chunks       chunks of the RAM block
 *   12 armed        set by the host while chunks are missing (1); 2: and the network is gone, which the host waits
 *                   for: a wait has no deadline meanwhile; 0 (the default): accesses go on at once
 *   16 demand       bumped by the engine for every chunk it waits for; the host waits on it (Atomics)
 *   20 failed       an errno the host sets once it gives up on the RAM: the waiting engine ends
 *   24 waits        chunk waits so far (statistics)
 *   28 wait_ms      their total time (statistics)
 *   32 resident[words]   one bit per chunk, set by the host (Atomics.or, then Atomics.notify on its word)
 *   32 + 4 * words wanted[words]  one bit per chunk the engine waited for, set by the engine
 * with words = ceil(chunks / 32).
 *
 * A wait re-posts its demand every second, and ends the engine with an error (Module.onWebpodChannel({ kind:
 * "fatal", message })) once the host has failed or 30 s have passed without the chunk, the time armed was 2 not
 * counted.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef QEMU_WEBPOD_LAZY_RAM_H
#define QEMU_WEBPOD_LAZY_RAM_H

#include "qemu/atomic.h"

#define WEBPOD_LAZY_RAM_MAGIC 0x524c5057u

typedef struct WebpodLazyRam {
    uint32_t magic;
    uint32_t chunk_shift;
    uint32_t chunks;
    uint32_t armed;
    uint32_t demand;
    uint32_t failed;
    uint32_t waits;
    uint32_t wait_ms;
    uint32_t bits[]; /* resident[words], then wanted[words] */
} WebpodLazyRam;

/* The shared RAM block's lazy state, or NULL (none yet, or no shared block). */
extern WebpodLazyRam *webpod_lazy_ram;

void webpod_ram_wait_slow(const void *host, size_t len);

/* Waits until the guest RAM in [host, host + len) is resident (anything else goes on at once). */
static inline void webpod_ram_need(const void *host, size_t len)
{
    WebpodLazyRam *l = webpod_lazy_ram;

    if (likely(!l || !qatomic_read(&l->armed))) {
        return;
    }
    webpod_ram_wait_slow(host, len);
}

#endif
