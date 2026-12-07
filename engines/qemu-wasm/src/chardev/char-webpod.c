/*
 * webpod chardev: a character device backed by a pair of webpod SPSC rings in shared memory
 * (docs/design/abi.md, channel mode). Bytes written by the guest-facing frontend go to the "tx" ring,
 * bytes in the "rx" ring are delivered to the frontend.
 *
 *   -chardev webpod,id=con0[,size=65536]
 *
 * On open, the rings are allocated in QEMU's (shared) linear memory and announced to JavaScript
 * on the main runtime thread through Module.onWebpodChannel({ id, rx, tx, capacity }), where rx
 * and tx are byte offsets into the wasm memory. The host is the producer of rx and the consumer
 * of tx, and wakes QEMU with Atomics.notify on rx's head word.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "chardev/char.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/main-loop.h"
#include "qemu/memalign.h"
#include "qemu/module.h"
#include "qemu/option.h"
#include "qemu/thread.h"
#include "qom/object.h"

#include <emscripten.h>
#include <emscripten/threading.h>

#include "qemu/webpod-stats.h"
#include "webpod-ring.h"

#define TYPE_CHARDEV_WEBPOD "chardev-webpod"

typedef struct WebpodChardev {
    Chardev parent;
    WpRing rx, tx;
    void *mem;
    QEMUBH *bh;
    QemuThread thread;
    uint32_t scheduled; /* 1 while the bottom half owns the rx ring */
    uint32_t rx_off;    /* bytes of the current rx message already delivered */
    bool corrupt;
    bool stop;
} WebpodChardev;

DECLARE_INSTANCE_CHECKER(WebpodChardev, WEBPOD_CHARDEV, TYPE_CHARDEV_WEBPOD)

static void webpod_corrupt(WebpodChardev *d, const char *which)
{
    if (!d->corrupt) {
        d->corrupt = true;
        error_report("webpod chardev %s: %s ring corrupted by host, channel stopped",
                     d->parent.label, which);
    }
}

/* Frontend -> host. Blocks while the host drains the ring: virtio consoles drop short writes. */
static int webpod_chr_write(Chardev *chr, const uint8_t *buf, int len)
{
    WebpodChardev *d = WEBPOD_CHARDEV(chr);
    uint32_t max = wp_ring_max_message(&d->tx);
    int done = 0;

    while (done < len && !d->corrupt) {
        uint32_t n = MIN((uint32_t)(len - done), max);
        bool notify;
        int ret = wp_ring_push(&d->tx, buf + done, n, &notify);

        if (ret == 0) {
            if (notify) {
                emscripten_futex_wake(wp_ring_word(&d->tx, WP_RING_HEAD), INT_MAX);
            }
            done += n;
        } else if (ret == -1) {
            WEBPOD_STAT_INC(chardev_tx_full);
            uint32_t tail = __atomic_load_n(wp_ring_word(&d->tx, WP_RING_TAIL), __ATOMIC_SEQ_CST);
            if (wp_ring_producer_prepare_wait(&d->tx, n)) {
                emscripten_futex_wait(wp_ring_word(&d->tx, WP_RING_TAIL), tail, 100);
            }
        } else {
            webpod_corrupt(d, "tx");
        }
    }
    return done;
}

/* Host -> frontend, on the main loop. */
static void webpod_rx_bh(void *opaque)
{
    WebpodChardev *d = opaque;
    Chardev *chr = &d->parent;

    for (;;) {
        const uint8_t *msg;
        uint32_t len;
        int ret = wp_ring_peek(&d->rx, &msg, &len);
        int room, n;

        if (ret < 0) {
            webpod_corrupt(d, "rx");
            break;
        }
        if (ret == 0) {
            break;
        }
        if (d->rx_off < len) {
            room = qemu_chr_be_can_write(chr);
            if (room <= 0) {
                /* frontend full: keep ownership, chr_accept_input reschedules us */
                return;
            }
            n = MIN((uint32_t)room, len - d->rx_off);
            qemu_chr_be_write(chr, (uint8_t *)msg + d->rx_off, n);
            d->rx_off += n;
            if (d->rx_off < len) {
                continue;
            }
        }
        d->rx_off = 0;
        if (wp_ring_release(&d->rx, len)) {
            emscripten_futex_wake(wp_ring_word(&d->rx, WP_RING_TAIL), INT_MAX);
        }
    }
    __atomic_store_n(&d->scheduled, 0, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(&d->scheduled, INT_MAX);
}

static void webpod_chr_accept_input(Chardev *chr)
{
    WebpodChardev *d = WEBPOD_CHARDEV(chr);

    if (__atomic_load_n(&d->scheduled, __ATOMIC_SEQ_CST)) {
        qemu_bh_schedule(d->bh);
    }
}

/* Sleeps until the host publishes rx data, then hands the ring to the bottom half. */
static void *webpod_rx_thread(void *opaque)
{
    WebpodChardev *d = opaque;

    while (!__atomic_load_n(&d->stop, __ATOMIC_SEQ_CST) && !d->corrupt) {
        uint32_t head;

        if (__atomic_load_n(&d->scheduled, __ATOMIC_SEQ_CST)) {
            emscripten_futex_wait(&d->scheduled, 1, 1000);
            continue;
        }
        if (wp_ring_has_messages(&d->rx)) {
            __atomic_store_n(&d->scheduled, 1, __ATOMIC_SEQ_CST);
            qemu_bh_schedule(d->bh);
            continue;
        }
        head = __atomic_load_n(wp_ring_word(&d->rx, WP_RING_HEAD), __ATOMIC_SEQ_CST);
        if (wp_ring_consumer_prepare_wait(&d->rx)) {
            emscripten_futex_wait(wp_ring_word(&d->rx, WP_RING_HEAD), head, 1000);
        }
    }
    return NULL;
}

static void webpod_chr_open(Chardev *chr, ChardevBackend *backend, bool *be_opened,
                            Error **errp)
{
    ChardevRingbuf *opts = backend->u.webpod.data;
    WebpodChardev *d = WEBPOD_CHARDEV(chr);
    uint64_t cap = opts->has_size ? opts->size : 65536;
    size_t region;

    if (cap < 64 || cap > (1u << 30) || (cap & (cap - 1))) {
        error_setg(errp, "webpod chardev size must be a power of two in 64..1G");
        return;
    }
    region = WP_RING_HEADER + cap;
    d->mem = qemu_memalign(64, 2 * region);
    memset(d->mem, 0, 2 * region);
    wp_ring_init(&d->rx, d->mem, cap);
    wp_ring_init(&d->tx, (uint8_t *)d->mem + region, cap);
    d->bh = qemu_bh_new(webpod_rx_bh, d);
    qemu_thread_create(&d->thread, "webpod-chr", webpod_rx_thread, d, QEMU_THREAD_JOINABLE);

    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ id: UTF8ToString($0), rx: $1, tx: $2, capacity: $3 });
        (Module.webpodChannels = Module.webpodChannels || {})[info.id] = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, chr->label, d->rx.base, d->tx.base, (uint32_t)cap);
    *be_opened = true;
}

static void webpod_chr_finalize(Object *obj)
{
    WebpodChardev *d = WEBPOD_CHARDEV(obj);

    if (d->bh) {
        __atomic_store_n(&d->stop, true, __ATOMIC_SEQ_CST);
        emscripten_futex_wake(wp_ring_word(&d->rx, WP_RING_HEAD), INT_MAX);
        emscripten_futex_wake(&d->scheduled, INT_MAX);
        qemu_thread_join(&d->thread);
        qemu_bh_delete(d->bh);
        qemu_vfree(d->mem);
    }
}

static void webpod_chr_parse(QemuOpts *opts, ChardevBackend *backend, Error **errp)
{
    ChardevRingbuf *rb;
    uint64_t size;

    backend->type = CHARDEV_BACKEND_KIND_WEBPOD;
    rb = backend->u.webpod.data = g_new0(ChardevRingbuf, 1);
    qemu_chr_parse_common(opts, qapi_ChardevRingbuf_base(rb));
    size = qemu_opt_get_size(opts, "size", 0);
    if (size) {
        rb->has_size = true;
        rb->size = size;
    }
}

static void webpod_chr_class_init(ObjectClass *oc, void *data)
{
    ChardevClass *cc = CHARDEV_CLASS(oc);

    cc->parse = webpod_chr_parse;
    cc->open = webpod_chr_open;
    cc->chr_write = webpod_chr_write;
    cc->chr_accept_input = webpod_chr_accept_input;
}

static const TypeInfo webpod_chr_type_info = {
    .name = TYPE_CHARDEV_WEBPOD,
    .parent = TYPE_CHARDEV,
    .instance_size = sizeof(WebpodChardev),
    .instance_finalize = webpod_chr_finalize,
    .class_init = webpod_chr_class_init,
};

static void register_types(void)
{
    type_register_static(&webpod_chr_type_info);
}

type_init(register_types);
