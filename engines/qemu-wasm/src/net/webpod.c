/*
 * webpod netdev: Ethernet frames over a pair of webpod SPSC rings in shared memory
 * (docs/design/abi.md, channel mode: one frame per message, no virtio-net header).
 *
 *   -netdev webpod,id=N,channel=ID[,ring-size=1048576] -device virtio-net-pci,netdev=N
 *
 * On init the rings are allocated in QEMU's linear memory and announced through
 * Module.onWebpodChannel({ id, rx, tx, capacity, kind: "net" }) on the main runtime thread; rx
 * carries frames to the guest, tx frames from the guest.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "net/net.h"
#include "clients.h"
#include "qapi/error.h"
#include "qapi/qapi-types-net.h"
#include "qemu/error-report.h"
#include "qemu/main-loop.h"
#include "qemu/memalign.h"
#include "qemu/thread.h"
#include "qemu/timer.h"

#include <emscripten.h>
#include <emscripten/threading.h>

#include "qemu/webpod-stats.h"
#include "../chardev/webpod-ring.h"

typedef struct WebpodNetState {
    NetClientState nc;
    char *channel;
    void *mem;
    WpRing rx, tx;
    QEMUBH *bh;
    QEMUTimer *retry; /* tx ring full: retry delivering queued guest frames */
    QemuThread thread;
    uint32_t scheduled; /* 1 while the bottom half owns the rx ring */
    bool rx_paused;     /* waiting for the peer to take a frame (sent callback) */
    bool corrupt;
    bool stop;
} WebpodNetState;

static void wp_net_corrupt(WebpodNetState *s, const char *which)
{
    if (!s->corrupt) {
        s->corrupt = true;
        error_report("webpod netdev %s: %s ring corrupted by host, link stopped", s->channel,
                     which);
    }
}

/* Guest -> host. Returning 0 makes QEMU queue the frame until qemu_flush_queued_packets(). */
static ssize_t wp_net_receive(NetClientState *nc, const uint8_t *buf, size_t size)
{
    WebpodNetState *s = DO_UPCAST(WebpodNetState, nc, nc);
    bool notify;
    int ret;

    if (s->corrupt) {
        return size; /* drop */
    }
    if (size > wp_ring_max_message(&s->tx)) {
        return size; /* cannot happen with a 1 MiB ring and 64 KiB frames; drop */
    }
    ret = wp_ring_push(&s->tx, buf, size, &notify);
    if (ret == 0) {
        if (notify) {
            emscripten_futex_wake(wp_ring_word(&s->tx, WP_RING_HEAD), INT_MAX);
        }
        return size;
    }
    if (ret == -1) {
        WEBPOD_STAT_INC(net_tx_full);
        timer_mod(s->retry, qemu_clock_get_ms(QEMU_CLOCK_REALTIME) + 1);
        return 0;
    }
    wp_net_corrupt(s, "tx");
    return size;
}

static void wp_net_retry(void *opaque)
{
    WebpodNetState *s = opaque;

    qemu_flush_queued_packets(&s->nc);
}

static void wp_net_rx_bh(void *opaque);

static void wp_net_sent(NetClientState *nc, ssize_t len)
{
    WebpodNetState *s = DO_UPCAST(WebpodNetState, nc, nc);

    s->rx_paused = false;
    qemu_bh_schedule(s->bh);
}

/* Host -> guest, on the main loop. */
static void wp_net_rx_bh(void *opaque)
{
    WebpodNetState *s = opaque;

    while (!s->rx_paused) {
        const uint8_t *msg;
        uint32_t len;
        ssize_t sent;
        int ret = wp_ring_peek(&s->rx, &msg, &len);

        if (ret < 0) {
            wp_net_corrupt(s, "rx");
            break;
        }
        if (ret == 0) {
            break;
        }
        /* Copies the frame (into the peer or its queue) before we release it. */
        sent = qemu_send_packet_async(&s->nc, msg, len, wp_net_sent);
        if (wp_ring_release(&s->rx, len)) {
            emscripten_futex_wake(wp_ring_word(&s->rx, WP_RING_TAIL), INT_MAX);
        }
        if (sent == 0) {
            s->rx_paused = true; /* resumed by wp_net_sent */
            return;
        }
    }
    __atomic_store_n(&s->scheduled, 0, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(&s->scheduled, INT_MAX);
}

static void *wp_net_thread(void *opaque)
{
    WebpodNetState *s = opaque;

    while (!__atomic_load_n(&s->stop, __ATOMIC_SEQ_CST) && !s->corrupt) {
        uint32_t head;

        if (__atomic_load_n(&s->scheduled, __ATOMIC_SEQ_CST)) {
            emscripten_futex_wait(&s->scheduled, 1, 1000);
            continue;
        }
        if (wp_ring_has_messages(&s->rx)) {
            __atomic_store_n(&s->scheduled, 1, __ATOMIC_SEQ_CST);
            qemu_bh_schedule(s->bh);
            continue;
        }
        head = __atomic_load_n(wp_ring_word(&s->rx, WP_RING_HEAD), __ATOMIC_SEQ_CST);
        if (wp_ring_consumer_prepare_wait(&s->rx)) {
            emscripten_futex_wait(wp_ring_word(&s->rx, WP_RING_HEAD), head, 1000);
        }
    }
    return NULL;
}

static void wp_net_cleanup(NetClientState *nc)
{
    WebpodNetState *s = DO_UPCAST(WebpodNetState, nc, nc);

    __atomic_store_n(&s->stop, true, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(wp_ring_word(&s->rx, WP_RING_HEAD), INT_MAX);
    emscripten_futex_wake(&s->scheduled, INT_MAX);
    qemu_thread_join(&s->thread);
    qemu_bh_delete(s->bh);
    timer_free(s->retry);
    qemu_vfree(s->mem);
    g_free(s->channel);
}

static NetClientInfo net_webpod_info = {
    .type = NET_CLIENT_DRIVER_WEBPOD,
    .size = sizeof(WebpodNetState),
    .receive = wp_net_receive,
    .cleanup = wp_net_cleanup,
};

int net_init_webpod(const Netdev *netdev, const char *name, NetClientState *peer, Error **errp)
{
    const NetdevWebpodOptions *opts = &netdev->u.webpod;
    uint64_t cap = opts->has_ring_size ? opts->ring_size : 1 << 20;
    NetClientState *nc;
    WebpodNetState *s;
    size_t region;

    if (cap & (cap - 1) || cap < (1 << 17) || cap > (1u << 30)) {
        error_setg(errp, "webpod netdev: ring-size must be a power of two >= 128 KiB");
        return -1;
    }
    nc = qemu_new_net_client(&net_webpod_info, peer, "webpod", name);
    s = DO_UPCAST(WebpodNetState, nc, nc);
    s->channel = g_strdup(opts->channel);
    qemu_set_info_str(nc, "webpod channel=%s", s->channel);
    region = WP_RING_HEADER + cap;
    s->mem = qemu_memalign(64, 2 * region);
    memset(s->mem, 0, 2 * region);
    wp_ring_init(&s->rx, s->mem, cap);
    wp_ring_init(&s->tx, (uint8_t *)s->mem + region, cap);
    s->bh = qemu_bh_new(wp_net_rx_bh, s);
    s->retry = timer_new_ms(QEMU_CLOCK_REALTIME, wp_net_retry, s);
    qemu_thread_create(&s->thread, "webpod-net", wp_net_thread, s, QEMU_THREAD_JOINABLE);

    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ id: UTF8ToString($0), rx: $1, tx: $2, capacity: $3, kind: "net" });
        (Module.webpodChannels = Module.webpodChannels || {})[info.id] = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, s->channel, s->rx.base, s->tx.base, (uint32_t)cap);
    return 0;
}
