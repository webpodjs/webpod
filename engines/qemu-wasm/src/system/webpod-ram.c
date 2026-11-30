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
    .threshold = 1500, .version = 6, .jit_max_modules = 15000,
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
