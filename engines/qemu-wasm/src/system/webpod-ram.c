/*
 * webpod: announce shared guest RAM blocks to the host (docs/design/snapshot.md, route (c)).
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

static void webpod_ram_init(void)
{
    qemu_add_machine_init_done_notifier(&webpod_ram_notifier);
}

type_init(webpod_ram_init);
