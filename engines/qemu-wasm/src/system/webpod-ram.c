/*
 * webpod: announce shared guest RAM blocks to the host (docs/design/snapshot.md, route (c)), keep the
 * lazy restore of the guest's (qemu/webpod-lazy-ram.h), and own the engine statistics (qemu/webpod-stats.h).
 *
 * Guest RAM backed by memory-backend-ram,share=on lives in QEMU's wasm linear memory, a
 * SharedArrayBuffer. At machine-init-done every shared RAM block is announced on the main runtime
 * thread through Module.onWebpodChannel({ kind: "ram", id, offset, size }) so the host can read
 * (snapshot) or fill (restore) it in place. With the x-ignore-shared migration capability the
 * migration stream then carries device and CPU state only.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "exec/ramblock.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "qemu/notify.h"
#include "qemu/rcu.h"
#include "qemu/webpod-lazy-ram.h"
#include "qemu/webpod-stats.h"
#include "sysemu/sysemu.h"

#include <emscripten.h>
#include <emscripten/threading.h>

/* Lazy RAM restore (qemu/webpod-lazy-ram.h): the first shared RAM block's state, its host range. */
WebpodLazyRam *webpod_lazy_ram;
static uintptr_t lazy_base;
static size_t lazy_size;

/*
 * 64 KiB chunks (engine-manifest.json's lazyRamChunk: a boot snapshot's RAM manifest has chunks of this size, for the
 * host to restore it lazily). Each chunk the guest touches brings what is around it: node-fast's pre-root resume
 * touches 8.4 MB of its RAM pack in 64 KiB chunks, 15.8 MB in 256 KiB ones.
 */
#define LAZY_CHUNK_SHIFT 16
/* A wait re-posts its demand this often, and gives up after LAZY_GIVE_UP_US. */
#define LAZY_REPOST_US (1000 * 1000)
#define LAZY_GIVE_UP_US (30 * 1000 * 1000)

static uint32_t lazy_words(const WebpodLazyRam *l)
{
    return (l->chunks + 31) / 32;
}

static WebpodLazyRam *webpod_lazy_ram_new(RAMBlock *block)
{
    uint32_t chunks = (block->used_length + (1u << LAZY_CHUNK_SHIFT) - 1) >> LAZY_CHUNK_SHIFT;
    uint32_t words = (chunks + 31) / 32;
    WebpodLazyRam *l = g_malloc0(sizeof(*l) + 2 * words * sizeof(uint32_t));

    l->magic = WEBPOD_LAZY_RAM_MAGIC;
    l->chunk_shift = LAZY_CHUNK_SHIFT;
    l->chunks = chunks;
    lazy_base = (uintptr_t)block->host;
    lazy_size = block->used_length;
    qatomic_set(&webpod_lazy_ram, l);
    return l;
}

/* Reports why to the host, which ends the engine; this thread does nothing more meanwhile. */
static G_NORETURN void webpod_lazy_fatal(const char *msg)
{
    error_report("%s", msg);
    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ kind: "fatal", message: UTF8ToString($0) });
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, g_strdup(msg));
    for (;;) {
        g_usleep(G_USEC_PER_SEC);
    }
}

static void webpod_chunk_wait(WebpodLazyRam *l, uint32_t c)
{
    uint32_t *resident = l->bits, *wanted = l->bits + lazy_words(l);
    uint32_t w = c / 32, bit = 1u << (c % 32);
    int64_t start, posted;

    if (qatomic_load_acquire(&resident[w]) & bit) {
        return;
    }
    qatomic_or(&wanted[w], bit);
    qatomic_inc(&l->demand);
    emscripten_futex_wake(&l->demand, INT_MAX);
    start = posted = g_get_monotonic_time();
    for (;;) {
        uint32_t v = qatomic_load_acquire(&resident[w]);
        int64_t now;

        if (v & bit) {
            break;
        }
        if (qatomic_read(&l->failed)) {
            char *msg = g_strdup_printf("guest RAM chunk %u could not be loaded: the host gave up (errno %u)",
                                        c, qatomic_read(&l->failed));
            webpod_lazy_fatal(msg);
        }
        now = g_get_monotonic_time();
        /* (the host waits for the network: armed 2; no deadline meanwhile, its time counts from its end) */
        if (qatomic_read(&l->armed) == 2) {
            start = now;
        }
        if (now - start > LAZY_GIVE_UP_US) {
            char *msg = g_strdup_printf("guest RAM chunk %u was not loaded within %d s",
                                        c, LAZY_GIVE_UP_US / G_USEC_PER_SEC);
            webpod_lazy_fatal(msg);
        }
        if (now - posted > LAZY_REPOST_US) {
            qatomic_inc(&l->demand);
            emscripten_futex_wake(&l->demand, INT_MAX);
            posted = now;
        }
        /* Until the word changes (a chunk of it came in), 100 ms at most. */
        emscripten_futex_wait(&resident[w], v, 100);
    }
    qatomic_inc(&l->waits);
    qatomic_add(&l->wait_ms, (uint32_t)((g_get_monotonic_time() - start) / 1000));
}

void webpod_ram_wait_slow(const void *host, size_t len)
{
    WebpodLazyRam *l = webpod_lazy_ram;
    uintptr_t a = (uintptr_t)host, from, to;

    if (!l || len == 0 || a >= lazy_base + lazy_size || a + len <= lazy_base) {
        return;
    }
    from = MAX(a, lazy_base) - lazy_base;
    to = MIN(a + len, lazy_base + lazy_size) - lazy_base;
    for (uint32_t c = from >> l->chunk_shift; c <= (to - 1) >> l->chunk_shift; c++) {
        webpod_chunk_wait(l, c);
    }
}

static void webpod_announce_ram(Notifier *notifier, void *data)
{
    RAMBlock *block;

    RCU_READ_LOCK_GUARD();
    RAMBLOCK_FOREACH(block) {
        WebpodLazyRam *lazy = NULL;

        if (!qemu_ram_is_shared(block) || block->used_length > UINT32_MAX) {
            continue;
        }
        /* (the guest's RAM: the first shared block; lazy restore for that one) */
        if (!webpod_lazy_ram) {
            lazy = webpod_lazy_ram_new(block);
        }
        MAIN_THREAD_ASYNC_EM_ASM({
            var info = ({ kind: "ram", id: UTF8ToString($0), offset: $1, size: $2 });
            if ($3) {
                info.lazy = $3;
            }
            (Module.webpodRam = Module.webpodRam || {})[info.id] = info;
            if (Module.onWebpodChannel) {
                Module.onWebpodChannel(info);
            }
        }, block->idstr, block->host, (uint32_t)block->used_length, lazy);
    }
}


/*
 * 1500: INSTANTIATE_NUM of tcg/wasm32.h, overridable with WEBPOD_JIT_THRESHOLD (host/engine-worker.js
 * sets 4000 unless the boot message says otherwise: 1500 makes long workloads churn the JIT cache).
 * 15000: MAX_INSTANCE_ALIVE of tcg/wasm32.c, lowered with WEBPOD_JIT_MAX_MODULES (Firefox keeps
 * at most about 16k wasm modules per process: 1 GiB of executable memory, 64 KiB per module).
 */
/* TBs per region (tb-regions.js), overridable with WEBPOD_TB_REGIONS; 0 builds without regions */
#ifndef WEBPOD_TB_REGIONS_DEFAULT
#define WEBPOD_TB_REGIONS_DEFAULT 16
#endif

WebpodStats webpod_stats = {
    .threshold = 1500, .version = 7, .jit_max_modules = 15000,
    .region_max = WEBPOD_TB_REGIONS_DEFAULT,
};

/*
 * webpod: a WEBPOD_* setting of the host (engine-worker.js puts it in Module.ENV), or -1. Read
 * from Module.ENV on the main runtime thread, not with getenv(): emscripten copies the environment
 * once, when the runtime starts, and the host prepares the runtime (engine-worker.js "prepare")
 * before it knows the boot message, so getenv() never saw the boot's settings.
 */
static double webpod_param(const char *name)
{
    return MAIN_THREAD_EM_ASM_DOUBLE({
        var v = ENV[UTF8ToString($0)];
        var n = v === undefined || v === "" ? NaN : Number(v);
        return Number.isFinite(n) ? Math.trunc(n) : -1;
    }, name);
}

/* The host's JIT settings, when the machine is built: before any guest code runs. */
static void webpod_read_params(void)
{
    double n = webpod_param("WEBPOD_JIT_THRESHOLD");

    if (n >= 0) {
        webpod_stats.threshold = n > INT32_MAX ? INT32_MAX : (int32_t)n;
    }
    n = webpod_param("WEBPOD_JIT_MAX_MODULES");
    if (n >= 0) {
        webpod_stats.jit_max_modules = n < 64 ? 64 : (n > 15000 ? 15000 : (int32_t)n);
    }
    n = webpod_param("WEBPOD_TB_REGIONS");
    if (n >= 0) {
        webpod_stats.region_max = n > 64 ? 64 : (int32_t)n;
    }
}

static void webpod_machine_done(Notifier *notifier, void *data)
{
    webpod_read_params();
    webpod_announce_ram(notifier, data);
}

static Notifier webpod_machine_done_notifier = { .notify = webpod_machine_done };

static void webpod_ram_init(void)
{
    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ kind: "stats", id: "stats", offset: $0 });
        Module.webpodStats = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, &webpod_stats);
    qemu_add_machine_init_done_notifier(&webpod_machine_done_notifier);
}

type_init(webpod_ram_init);
