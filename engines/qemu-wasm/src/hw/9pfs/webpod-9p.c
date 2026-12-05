/*
 * webpod 9p transport: a virtio-9p device whose 9P2000.L messages are forwarded unchanged over a
 * pair of webpod SPSC rings (docs/design/workspace-fs.md, docs/abi.md channel mode). QEMU's own 9p
 * server is not used; the host (webpod-fs WorkspaceFs in the FS Worker) owns the protocol.
 *
 *   -device virtio-9p-webpod-pci,mount_tag=TAG,channel=ID[,ring-size=2097152]
 *
 * Each request element popped from the virtqueue becomes one ring message (size[4] type[1]
 * tag[2] ...); the reply with the same tag completes it, in any order. On realize the rings are
 * announced through Module.onWebpodChannel({ id, rx, tx, capacity, kind: "9p" }); rx carries
 * replies, tx requests.
 *
 *   -device virtio-9p-webpod-pci,...,spin-us=N
 *
 * After the guest's kick the vCPU waits up to spin-us microseconds (default 200, 0: not at all)
 * for the host's reply and completes it there, before it returns to the guest: the host answers
 * most requests (those its metadata answers) in well under that, and a reply that comes back
 * through this device's thread, a bottom half on the main loop and the guest's interrupt took
 * 0.85-1.6 ms a request from the guest.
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

/* Whether a reply came within spin-us. */
static bool wp9p_spin(Webpod9p *s)
{
    double until = emscripten_get_now() + s->spin_us / 1000.0;

    for (unsigned i = 1;; i++) {
        if (wp_ring_has_messages(&s->rsp)) {
            return true;
        }
        if ((i & 63) == 0 && emscripten_get_now() > until) {
            return false;
        }
    }
}

static void wp9p_handle_output(VirtIODevice *vdev, VirtQueue *vq)
{
    Webpod9p *s = WEBPOD_9P(vdev);

    wp9p_kick(s);
    /*
     * The reply, completed before the vCPU returns to the guest (see the top). The bottom half
     * this device's thread schedules for it finds the ring empty then; both run under the BQL.
     */
    if (s->spin_us && s->inflight && !s->corrupt && wp9p_spin(s)) {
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
