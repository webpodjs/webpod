/*
 * webpod: announce shared guest RAM blocks to the host (docs/design/snapshot.md, route (c)), and
 * own the engine statistics (qemu/webpod-stats.h).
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
#include "qemu/module.h"
#include "qemu/notify.h"
#include "qemu/rcu.h"
#include "qemu/webpod-stats.h"
#include "sysemu/sysemu.h"

#include <emscripten.h>

static void webpod_announce_ram(Notifier *notifier, void *data)
{
    RAMBlock *block;

    RCU_READ_LOCK_GUARD();
    RAMBLOCK_FOREACH(block) {
        if (!qemu_ram_is_shared(block) || block->used_length > UINT32_MAX) {
            continue;
        }
        MAIN_THREAD_ASYNC_EM_ASM({
            var info = ({ kind: "ram", id: UTF8ToString($0), offset: $1, size: $2 });
            (Module.webpodRam = Module.webpodRam || {})[info.id] = info;
            if (Module.onWebpodChannel) {
                Module.onWebpodChannel(info);
            }
        }, block->idstr, block->host, (uint32_t)block->used_length);
    }
}

static Notifier webpod_ram_notifier = { .notify = webpod_announce_ram };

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
    .threshold = 1500, .version = 5, .jit_max_modules = 15000,
    .region_max = WEBPOD_TB_REGIONS_DEFAULT,
};

static void webpod_ram_init(void)
{
    const char *v = getenv("WEBPOD_JIT_THRESHOLD");

    if (v && *v) {
        long n = strtol(v, NULL, 10);
        webpod_stats.threshold = n < 0 ? 0 : (n > INT32_MAX ? INT32_MAX : (int32_t)n);
    }
    v = getenv("WEBPOD_JIT_MAX_MODULES");
    if (v && *v) {
        long n = strtol(v, NULL, 10);
        webpod_stats.jit_max_modules = n < 64 ? 64 : (n > 15000 ? 15000 : (int32_t)n);
    }
    v = getenv("WEBPOD_TB_REGIONS");
    if (v && *v) {
        long n = strtol(v, NULL, 10);
        webpod_stats.region_max = n < 0 ? 0 : (n > 64 ? 64 : (int32_t)n);
    }
    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ kind: "stats", id: "stats", offset: $0, threshold: $1 });
        Module.webpodStats = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, &webpod_stats, webpod_stats.threshold);
    qemu_add_machine_init_done_notifier(&webpod_ram_notifier);
}

type_init(webpod_ram_init);
