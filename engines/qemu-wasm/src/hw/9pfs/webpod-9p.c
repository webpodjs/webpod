/*
 * webpod 9p transport: a virtio-9p device whose 9P2000.L messages are forwarded unchanged over a
 * pair of webpod SPSC rings (docs/design/workspace-fs.md, docs/design/abi.md channel mode). QEMU's own 9p
 * server is not used; the host (webpod-fs WorkspaceFs in the FS Worker) owns the protocol.
 *
 *   -device virtio-9p-webpod-pci,mount_tag=TAG,channel=ID[,ring-size=2097152]
 *
 * Each request element popped from the virtqueue becomes one ring message (size[4] type[1]
 * tag[2] ...); the reply with the same tag completes it, in any order. On realize the rings are
 * announced through Module.onWebpodChannel({ id, rx, tx, capacity, kind: "9p" }); rx carries
 * replies, tx requests.
 *
 *   -device virtio-9p-webpod-pci,...,spin-us=N,spin-max-us=M,spin-stats=1
 *
 * After the guest's kick the vCPU waits a moment for the host's reply and completes it there,
 * before it returns to the guest: a reply that comes back through this device's thread, a bottom
 * half on the main loop and the guest's interrupt took 0.85-1.6 ms a request from the guest (
 * a guest's rm -rf of 13,601 entries, 109-243 s). How long it waits follows the replies of the
 * request's 9P type: an estimate of their latency (wp9p_learn: what the waits that got
 * their reply took, twice the wait for one that did not), and a wait of 4 times that, for their
 * tail, from spin-us (default 200 µs, 0: no wait at all) to spin-max-us (default 500 µs: with
 * 1 ms, the BQL the wait holds cost the guest's network 9 % of its throughput in Firefox while its
 * 9P was busy); a type whose replies average less than half of spin-us is waited for spin-us,
 * which they mostly get (with 4 times theirs, Chromium's guest network lost 4-8 % while its 9P was
 * busy), and one whose waits of spin-max-us mostly miss once in 16 kicks only, until they get
 * their replies again (a type with a slow one now and then is waited for on). The FS Worker
 * answers most requests in 50-150 µs in Chromium and WebKit, but in 200-700 µs in Firefox,
 * where a wait of 200 µs missed lcreate's and unlinkat's replies nearly all and read's half, each
 * then through the main loop; with waits of up to 500 µs 1-2 % of its getattr's and read's miss,
 * and its lcreate's and unlinkat's (0.5-1 ms) are waited for once in 16 kicks. spin-max-us=0: a
 * wait of spin-us for every request. spin-stats=1 logs the waits by 9P type every 5 s
 * (their counts, times and how much later the replies they missed came).
 *
 * Snapshots: requests in flight live in the host's FS Worker and in this device, neither of which
 * a snapshot can carry. While the VM is stopped the device takes no new request from the
 * virtqueue (they wait there, in guest memory, and are taken on resume) but completes those in
 * flight; their count is p9_inflight in the engine stats. A host saves once it is 0 after stop;
 * saving with requests in flight fails (pre_save) rather than leave the guest waiting for replies
 * that never come after a restore.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "hw/qdev-properties.h"
#include "hw/virtio/virtio.h"
#include "hw/virtio/virtio-access.h"
#include "hw/virtio/virtio-pci.h"
#include "migration/vmstate.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/iov.h"
#include "qemu/main-loop.h"
#include "qemu/memalign.h"
#include "qemu/module.h"
#include "qemu/thread.h"
#include "sysemu/runstate.h"
#include "qom/object.h"
#include "standard-headers/linux/virtio_9p.h"
#include "standard-headers/linux/virtio_ids.h"

#include <emscripten.h>
#include <emscripten/threading.h>

#include "qemu/webpod-stats.h"
#include "../../chardev/webpod-ring.h"

#define TYPE_WEBPOD_9P "virtio-9p-webpod-device"
#define WP9P_QUEUE 128
#define WP9P_HDR 7 /* size[4] type[1] tag[2] */

typedef struct Webpod9p {
    VirtIODevice parent_obj;
    VirtQueue *vq;
    char *tag;
    char *channel;
    uint32_t ring_size;
    uint32_t spin_us;
    uint32_t spin_max_us;
    uint32_t spin_stats;
    uint32_t est_us[256];       /* reply latency by 9P type (wp9p_learn), 0: none seen yet */
    uint16_t missed[256];       /* how many of its last waits missed (of 256, an average of 8) */
    uint8_t skipped[256];       /* kicks of a slow type not waited for, since the last that was */
    uint8_t kick_type;          /* 9P type of the first request a kick pushed */
    /*
     * (spin-stats) a kick whose reply was not waited for, or not long enough: its type, since when
     * and how long it was waited for (ms); this device's thread takes how much later the reply
     * came. Written by the vCPU and read without a lock: for the statistics only.
     */
    uint8_t late_type;
    double late_at;
    double late_window;
    uint32_t late_pending;
    double stats_at;
    struct { uint64_t hits, misses, skips, after[6]; double hit_ms, miss_ms, late_ms; } spin[256];
    void *mem;
    WpRing req, rsp;
    uint8_t *buf;
    VirtQueueElement **pending; /* by 9P tag */
    GQueue backlog;             /* popped requests that did not fit the ring yet */
    QEMUBH *bh;
    QemuThread thread;
    uint32_t scheduled;
    uint32_t inflight;          /* popped from the virtqueue, not pushed back yet */
    VMChangeStateEntry *vm_state;
    bool running;
    bool corrupt;
    bool stop;
} Webpod9p;

DECLARE_INSTANCE_CHECKER(Webpod9p, WEBPOD_9P, TYPE_WEBPOD_9P)

static void wp9p_inflight(Webpod9p *s, int delta)
{
    s->inflight += delta;
    if (&webpod_stats) {
        qatomic_add(&webpod_stats.p9_inflight, delta);
    }
}

/* Completes a popped element with a reply of len bytes. */
static void wp9p_push(Webpod9p *s, VirtQueueElement *elem, unsigned len)
{
    virtqueue_push(s->vq, elem, len);
    g_free(elem);
    wp9p_inflight(s, -1);
}

static void wp9p_corrupt(Webpod9p *s, const char *what)
{
    if (!s->corrupt) {
        s->corrupt = true;
        error_report("webpod 9p %s: %s, transport stopped", s->channel, what);
    }
}

/* Pushes one request; false when the ring is full (the element stays ours). */
static bool wp9p_send(Webpod9p *s, VirtQueueElement *elem)
{
    size_t len = iov_size(elem->out_sg, elem->out_num);
    uint16_t tag;
    bool notify;
    int ret;

    if (len < WP9P_HDR || len > wp_ring_max_message(&s->req)) {
        /* A request the host can never see: complete it empty so the guest does not hang. */
        wp9p_push(s, elem, 0);
        return true;
    }
    iov_to_buf(elem->out_sg, elem->out_num, 0, s->buf, len);
    tag = lduw_le_p(s->buf + 5);
    if (!s->kick_type) {
        s->kick_type = s->buf[4];
    }
    ret = wp_ring_push(&s->req, s->buf, len, &notify);
    if (ret == -1) {
        WEBPOD_STAT_INC(p9_ring_full);
        return false;
    }
    if (ret < 0) {
        wp9p_corrupt(s, "request ring corrupted by host");
        wp9p_push(s, elem, 0);
        return true;
    }
    if (s->pending[tag]) {
        /* tag reuse while outstanding is a guest bug; drop the older element */
        wp9p_push(s, s->pending[tag], 0);
    }
    s->pending[tag] = elem;
    if (notify) {
        emscripten_futex_wake(wp_ring_word(&s->req, WP_RING_HEAD), INT_MAX);
    }
    return true;
}

static void wp9p_kick(Webpod9p *s)
{
    VirtQueueElement *elem;

    while ((elem = g_queue_peek_head(&s->backlog))) {
        if (!wp9p_send(s, elem)) {
            return;
        }
        g_queue_pop_head(&s->backlog);
    }
    /* Stopped: requests stay in the virtqueue until the VM runs again (snapshots, see above). */
    while (s->running && !s->corrupt && (elem = virtqueue_pop(s->vq, sizeof(VirtQueueElement)))) {
        wp9p_inflight(s, 1);
        if (!wp9p_send(s, elem)) {
            g_queue_push_tail(&s->backlog, elem);
            return;
        }
    }
    virtio_notify(VIRTIO_DEVICE(s), s->vq);
}

/* Completes the requests whose replies are in the ring (under the BQL); whether it did any. */
static bool wp9p_take_replies(Webpod9p *s)
{
    bool completed = false;

    for (;;) {
        const uint8_t *msg;
        uint32_t len;
        VirtQueueElement *elem;
        uint16_t tag;
        int ret = wp_ring_peek(&s->rsp, &msg, &len);

        if (ret < 0) {
            wp9p_corrupt(s, "reply ring corrupted by host");
            break;
        }
        if (ret == 0) {
            break;
        }
        if (len < WP9P_HDR || ldl_le_p(msg) != len) {
            wp9p_corrupt(s, "malformed reply");
            break;
        }
        tag = lduw_le_p(msg + 5);
        elem = s->pending[tag];
        if (!elem || len > iov_size(elem->in_sg, elem->in_num)) {
            wp9p_corrupt(s, elem ? "reply larger than the guest buffer" : "reply for unknown tag");
            break;
        }
        iov_from_buf(elem->in_sg, elem->in_num, 0, msg, len);
        s->pending[tag] = NULL;
        wp9p_push(s, elem, len);
        completed = true;
        if (wp_ring_release(&s->rsp, len)) {
            emscripten_futex_wake(wp_ring_word(&s->rsp, WP_RING_TAIL), INT_MAX);
        }
    }
    return completed;
}

/*
 * A reply of a 9P type that came after us microseconds: the type's estimate, an average of 8
 * (a latency past twice spin-max-us counts as that: one slow reply does not stop the waits).
 * Under the BQL (the vCPU's kicks).
 */
static void wp9p_learn(Webpod9p *s, uint8_t type, double us)
{
    uint32_t cap = 2 * s->spin_max_us, e = s->est_us[type];
    uint32_t x = us < 1 ? 1 : us > cap ? cap : (uint32_t)us;

    s->est_us[type] = e ? (7 * e + x) / 8 : x;
}

/* Logs the waits by 9P type every 5 s (spin-stats). */
static void wp9p_spin_report(Webpod9p *s, double now)
{
    if (!s->spin_stats || now - s->stats_at < 5000) {
        return;
    }
    s->stats_at = now;
    for (unsigned t = 0; t < 256; t++) {
        typeof(s->spin[0]) *x = &s->spin[t];
        if (x->hits || x->misses || x->skips) {
            info_report("webpod 9p spin %s: type %u estimate %u us hits %llu (%.1f ms) misses %llu "
                        "(%.1f ms spun, %.1f ms more to the reply; after <0.5 <1 <2 <5 <20 >=20 ms:"
                        " %llu %llu %llu %llu %llu %llu) skips %llu",
                        s->channel, t, s->est_us[t], (unsigned long long)x->hits, x->hit_ms,
                        (unsigned long long)x->misses, x->miss_ms, x->late_ms,
                        (unsigned long long)x->after[0], (unsigned long long)x->after[1],
                        (unsigned long long)x->after[2], (unsigned long long)x->after[3],
                        (unsigned long long)x->after[4], (unsigned long long)x->after[5],
                        (unsigned long long)x->skips);
        }
    }
}

/*
 * Whether a reply came within us microseconds: spinning for spin-us at most, then asleep on the
 * reply ring's head, which the host's push wakes (spinning through 1 ms, a page with its
 * cores busy lost to the spin the CPU its FS Worker needed for the reply, Chromium's guest rm -rf
 * and dd bs=1 24 and 27 % slower).
 */
static bool wp9p_spin(Webpod9p *s, uint32_t us)
{
    double t0 = emscripten_get_now(), now;
    double until = t0 + us / 1000.0, hot = t0 + MIN(us, s->spin_us) / 1000.0;
    uint8_t type = s->kick_type;
    bool hit;

    for (unsigned i = 1;; i++) {
        if (!(hit = wp_ring_has_messages(&s->rsp)) && (i & 63) == 0 &&
            (now = emscripten_get_now()) > hot) {
            while (now < until) {
                uint32_t head = __atomic_load_n(wp_ring_word(&s->rsp, WP_RING_HEAD),
                                                __ATOMIC_SEQ_CST);

                /* (this device's thread may be asleep on the flag too: set, not cleared) */
                if (wp_ring_consumer_announce_wait(&s->rsp)) {
                    emscripten_futex_wait(wp_ring_word(&s->rsp, WP_RING_HEAD), head, until - now);
                }
                now = emscripten_get_now();
                if ((hit = wp_ring_has_messages(&s->rsp))) {
                    break;
                }
            }
        }
        if (hit) {
            now = emscripten_get_now();
            wp9p_learn(s, type, (now - t0) * 1000);
            s->missed[type] = s->missed[type] * 7 / 8;
            s->spin[type].hits++;
            s->spin[type].hit_ms += now - t0;
            WEBPOD_STAT_INC(p9_spin_hits);
            break;
        }
        if ((i & 63) == 0 && (now = emscripten_get_now()) > until) {
            /* more than the wait: twice it, for the next one */
            wp9p_learn(s, type, 2.0 * us);
            s->missed[type] = (s->missed[type] * 7 + 256) / 8;
            if (s->spin_stats) {
                s->late_type = type;
                s->late_at = t0;
                s->late_window = now - t0;
                __atomic_store_n(&s->late_pending, 1, __ATOMIC_SEQ_CST);
            }
            s->spin[type].misses++;
            s->spin[type].miss_ms += now - t0;
            WEBPOD_STAT_INC(p9_spin_misses);
            if (&webpod_stats) {
                webpod_stats.p9_spin_missed_ms += now - t0;
            }
            break;
        }
    }
    if (&webpod_stats) {
        webpod_stats.p9_spin_ms += now - t0;
    }
    wp9p_spin_report(s, now);
    return hit;
}

/* How long to wait for this kick's reply (see the top), 0: not at all. */
static uint32_t wp9p_spin_window(Webpod9p *s)
{
    uint32_t w = 4 * s->est_us[s->kick_type];

    if (!s->spin_max_us || s->spin_max_us <= s->spin_us || w < 2 * s->spin_us) {
        return s->spin_us; /* (also a type whose replies average less than half of spin-us) */
    }
    w = w > s->spin_max_us ? s->spin_max_us : w;
    if (w == s->spin_max_us && s->missed[s->kick_type] > 128) {
        /*
         * A slow type: most of its waits of spin-max-us missed. Waited for once in 16 kicks, which
         * tells when its replies come sooner again.
         */
        if (++s->skipped[s->kick_type] % 16 == 0) {
            return s->spin_max_us;
        }
        if (s->spin_stats) {
            s->late_type = s->kick_type;
            s->late_at = emscripten_get_now();
            s->late_window = 0;
            __atomic_store_n(&s->late_pending, 1, __ATOMIC_SEQ_CST);
        }
        s->spin[s->kick_type].skips++;
        WEBPOD_STAT_INC(p9_spin_skips);
        return 0;
    }
    return w;
}

static void wp9p_handle_output(VirtIODevice *vdev, VirtQueue *vq)
{
    Webpod9p *s = WEBPOD_9P(vdev);
    uint32_t us;

    s->kick_type = 0;
    wp9p_kick(s);
    if (!s->spin_us || !s->inflight || s->corrupt || !(us = wp9p_spin_window(s))) {
        return;
    }
    /*
     * The reply, completed before the vCPU returns to the guest (see the top). The bottom half
     * this device's thread schedules for it finds the ring empty then; both run under the BQL.
     */
    if (wp9p_spin(s, us)) {
        if (wp9p_take_replies(s)) {
            virtio_notify(vdev, s->vq);
        }
        if (!g_queue_is_empty(&s->backlog)) {
            wp9p_kick(s);
        }
    }
}

/* Replies, on the main loop. */
static void wp9p_bh(void *opaque)
{
    Webpod9p *s = opaque;

    if (wp9p_take_replies(s)) {
        virtio_notify(VIRTIO_DEVICE(s), s->vq);
    }
    __atomic_store_n(&s->scheduled, 0, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(&s->scheduled, INT_MAX);
    /* The host consumed requests to produce these replies: retry the backlog. */
    if (!g_queue_is_empty(&s->backlog)) {
        wp9p_kick(s);
    }
}

static void *wp9p_thread(void *opaque)
{
    Webpod9p *s = opaque;

    while (!__atomic_load_n(&s->stop, __ATOMIC_SEQ_CST) && !s->corrupt) {
        uint32_t head;

        if (__atomic_load_n(&s->scheduled, __ATOMIC_SEQ_CST)) {
            emscripten_futex_wait(&s->scheduled, 1, 1000);
            continue;
        }
        if (wp_ring_has_messages(&s->rsp)) {
            /* (spin-stats) a kick's reply not waited for, or not long enough: how much later */
            if (__atomic_exchange_n(&s->late_pending, 0, __ATOMIC_SEQ_CST)) {
                double late = emscripten_get_now() - s->late_at - s->late_window;
                typeof(s->spin[0]) *x = &s->spin[s->late_type];

                x->late_ms += late > 0 ? late : 0;
                x->after[late < 0.5 ? 0 : late < 1 ? 1 : late < 2 ? 2 : late < 5 ? 3 :
                         late < 20 ? 4 : 5]++;
            }
            __atomic_store_n(&s->scheduled, 1, __ATOMIC_SEQ_CST);
            qemu_bh_schedule(s->bh);
            continue;
        }
        head = __atomic_load_n(wp_ring_word(&s->rsp, WP_RING_HEAD), __ATOMIC_SEQ_CST);
        if (wp_ring_consumer_prepare_wait(&s->rsp)) {
            emscripten_futex_wait(wp_ring_word(&s->rsp, WP_RING_HEAD), head, 1000);
        }
    }
    return NULL;
}

static uint64_t wp9p_get_features(VirtIODevice *vdev, uint64_t features, Error **errp)
{
    virtio_add_feature(&features, VIRTIO_9P_MOUNT_TAG);
    return features;
}

static void wp9p_get_config(VirtIODevice *vdev, uint8_t *config)
{
    Webpod9p *s = WEBPOD_9P(vdev);
    struct virtio_9p_config *cfg = (struct virtio_9p_config *)config;
    size_t len = strlen(s->tag);

    virtio_stw_p(vdev, &cfg->tag_len, len);
    memcpy(cfg->tag, s->tag, len);
}

static void wp9p_drop_requests(Webpod9p *s)
{
    VirtQueueElement *elem;

    for (unsigned i = 0; i < 65536; i++) {
        g_free(s->pending[i]);
        s->pending[i] = NULL;
    }
    while ((elem = g_queue_pop_head(&s->backlog))) {
        g_free(elem);
    }
    wp9p_inflight(s, -(int)s->inflight);
}

static void wp9p_vm_state(void *opaque, bool running, RunState state)
{
    Webpod9p *s = opaque;
    VirtIODevice *vdev = VIRTIO_DEVICE(s);

    s->running = running;
    /* Requests that waited in the virtqueue while stopped (or since before a snapshot). */
    if (running && (vdev->status & VIRTIO_CONFIG_S_DRIVER_OK)) {
        wp9p_kick(s);
    }
}

static void wp9p_reset(VirtIODevice *vdev)
{
    wp9p_drop_requests(WEBPOD_9P(vdev));
}

static void wp9p_realize(DeviceState *dev, Error **errp)
{
    VirtIODevice *vdev = VIRTIO_DEVICE(dev);
    Webpod9p *s = WEBPOD_9P(dev);
    uint32_t cap = s->ring_size;
    size_t region;

    if (!s->tag || !*s->tag || strlen(s->tag) > 255 || !s->channel) {
        error_setg(errp, "virtio-9p-webpod: mount_tag (1..255 bytes) and channel are required");
        return;
    }
    if (cap & (cap - 1) || cap < (1 << 17) || cap > (1u << 30)) {
        error_setg(errp, "virtio-9p-webpod: ring-size must be a power of two >= 128 KiB");
        return;
    }
    virtio_init(vdev, VIRTIO_ID_9P, sizeof(struct virtio_9p_config) + strlen(s->tag));
    s->vq = virtio_add_queue(vdev, WP9P_QUEUE, wp9p_handle_output);
    region = WP_RING_HEADER + cap;
    s->mem = qemu_memalign(64, 2 * region);
    memset(s->mem, 0, 2 * region);
    wp_ring_init(&s->rsp, s->mem, cap);
    wp_ring_init(&s->req, (uint8_t *)s->mem + region, cap);
    s->buf = g_malloc(wp_ring_max_message(&s->req));
    s->pending = g_new0(VirtQueueElement *, 65536);
    g_queue_init(&s->backlog);
    s->bh = qemu_bh_new(wp9p_bh, s);
    s->running = runstate_is_running();
    s->vm_state = qemu_add_vm_change_state_handler(wp9p_vm_state, s);
    qemu_thread_create(&s->thread, "webpod-9p", wp9p_thread, s, QEMU_THREAD_JOINABLE);

    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ id: UTF8ToString($0), rx: $1, tx: $2, capacity: $3, kind: "9p" });
        (Module.webpodChannels = Module.webpodChannels || {})[info.id] = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, s->channel, s->rsp.base, s->req.base, cap);
}

static void wp9p_unrealize(DeviceState *dev)
{
    VirtIODevice *vdev = VIRTIO_DEVICE(dev);
    Webpod9p *s = WEBPOD_9P(dev);

    __atomic_store_n(&s->stop, true, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(wp_ring_word(&s->rsp, WP_RING_HEAD), INT_MAX);
    emscripten_futex_wake(&s->scheduled, INT_MAX);
    qemu_thread_join(&s->thread);
    qemu_del_vm_change_state_handler(s->vm_state);
    qemu_bh_delete(s->bh);
    wp9p_drop_requests(s);
    g_free(s->pending);
    g_free(s->buf);
    qemu_vfree(s->mem);
    virtio_delete_queue(s->vq);
    virtio_cleanup(vdev);
}

/* Requests in flight cannot be saved (see the top of this file): refuse rather than lose them. */
static int wp9p_pre_save(void *opaque)
{
    Webpod9p *s = opaque;

    if (s->inflight) {
        error_report("webpod 9p %s: %u requests in flight; stop the VM and save once p9_inflight "
                     "is 0", s->channel, s->inflight);
        return -EBUSY;
    }
    return 0;
}

/*
 * Snapshots are taken with no request in flight (pre_save). The name and the fields are those of
 * QEMU's virtio-9p: build-time snapshots are made natively with virtio-9p-pci (same PCI ids,
 * queue, features and config) in this device's place (webpod-build snapshot).
 */
static const VMStateDescription vmstate_wp9p = {
    .name = "virtio-9p",
    .minimum_version_id = 1,
    .version_id = 1,
    .pre_save = wp9p_pre_save,
    .fields = (VMStateField[]) {
        VMSTATE_VIRTIO_DEVICE,
        VMSTATE_END_OF_LIST()
    },
};

static Property wp9p_properties[] = {
    DEFINE_PROP_STRING("mount_tag", Webpod9p, tag),
    DEFINE_PROP_STRING("channel", Webpod9p, channel),
    DEFINE_PROP_UINT32("ring-size", Webpod9p, ring_size, 2 << 20),
    DEFINE_PROP_UINT32("spin-us", Webpod9p, spin_us, 200),
    DEFINE_PROP_UINT32("spin-max-us", Webpod9p, spin_max_us, 500),
    DEFINE_PROP_UINT32("spin-stats", Webpod9p, spin_stats, 0),
    DEFINE_PROP_END_OF_LIST(),
};

static void wp9p_class_init(ObjectClass *klass, void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    VirtioDeviceClass *vdc = VIRTIO_DEVICE_CLASS(klass);

    device_class_set_props(dc, wp9p_properties);
    dc->vmsd = &vmstate_wp9p;
    set_bit(DEVICE_CATEGORY_STORAGE, dc->categories);
    vdc->realize = wp9p_realize;
    vdc->unrealize = wp9p_unrealize;
    vdc->get_features = wp9p_get_features;
    vdc->get_config = wp9p_get_config;
    vdc->reset = wp9p_reset;
}

static const TypeInfo wp9p_info = {
    .name = TYPE_WEBPOD_9P,
    .parent = TYPE_VIRTIO_DEVICE,
    .instance_size = sizeof(Webpod9p),
    .class_init = wp9p_class_init,
};

/* PCI proxy */

#define TYPE_WEBPOD_9P_PCI "virtio-9p-webpod-pci-base"

typedef struct Webpod9pPCI {
    VirtIOPCIProxy parent_obj;
    Webpod9p vdev;
} Webpod9pPCI;

DECLARE_INSTANCE_CHECKER(Webpod9pPCI, WEBPOD_9P_PCI, TYPE_WEBPOD_9P_PCI)

static void wp9p_pci_realize(VirtIOPCIProxy *vpci_dev, Error **errp)
{
    Webpod9pPCI *dev = WEBPOD_9P_PCI(vpci_dev);

    qdev_realize(DEVICE(&dev->vdev), BUS(&vpci_dev->bus), errp);
}

static Property wp9p_pci_properties[] = {
    DEFINE_PROP_UINT32("vectors", VirtIOPCIProxy, nvectors, 2),
    DEFINE_PROP_END_OF_LIST(),
};

static void wp9p_pci_class_init(ObjectClass *klass, void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    PCIDeviceClass *pcidev_k = PCI_DEVICE_CLASS(klass);
    VirtioPCIClass *k = VIRTIO_PCI_CLASS(klass);

    k->realize = wp9p_pci_realize;
    pcidev_k->vendor_id = PCI_VENDOR_ID_REDHAT_QUMRANET;
    pcidev_k->device_id = PCI_DEVICE_ID_VIRTIO_9P;
    pcidev_k->revision = VIRTIO_PCI_ABI_VERSION;
    pcidev_k->class_id = 0x2;
    set_bit(DEVICE_CATEGORY_STORAGE, dc->categories);
    device_class_set_props(dc, wp9p_pci_properties);
}

static void wp9p_pci_instance_init(Object *obj)
{
    Webpod9pPCI *dev = WEBPOD_9P_PCI(obj);

    virtio_instance_init_common(obj, &dev->vdev, sizeof(dev->vdev), TYPE_WEBPOD_9P);
}

static const VirtioPCIDeviceTypeInfo wp9p_pci_info = {
    .base_name = TYPE_WEBPOD_9P_PCI,
    .generic_name = "virtio-9p-webpod-pci",
    .instance_size = sizeof(Webpod9pPCI),
    .instance_init = wp9p_pci_instance_init,
    .class_init = wp9p_pci_class_init,
};

static void wp9p_register(void)
{
    type_register_static(&wp9p_info);
    virtio_pci_types_register(&wp9p_pci_info);
}

type_init(wp9p_register)
