/*
 * webpod block driver: a protocol driver whose requests travel over a pair of webpod SPSC rings
 * in shared memory (docs/abi.md, channel mode, "Block requests"). The host serves them, for
 * example with webpod_fs::BlkServer on OPFS.
 *
 *   -drive if=none,id=D,format=raw,file.driver=webpod,file.channel=ID,file.size=BYTES
 *          [,file.ring-size=1048576][,readonly=on]
 *
 * On open the request ring (engine -> host) and the completion ring (host -> engine) are
 * allocated in QEMU's linear memory and announced through Module.onWebpodChannel({ id, rx, tx,
 * capacity, kind: "blk" }) on the main runtime thread; rx is the completion ring.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "qemu/osdep.h"
#include "block/block-io.h"
#include "block/block_int.h"
#include "qapi/error.h"
#include "qemu/coroutine.h"
#include "qemu/error-report.h"
#include "qemu/main-loop.h"
#include "qemu/memalign.h"
#include "qemu/module.h"
#include "qemu/option.h"
#include "qemu/thread.h"

#include <emscripten.h>
#include <emscripten/threading.h>

#include "../chardev/webpod-ring.h"

#define WP_BLK_REQ_HDR 24
#define WP_BLK_CPL_HDR 12
#define WP_BLK_MAX_TRANSFER (256 * 1024)

enum {
    WP_BLK_IN = 0,
    WP_BLK_OUT = 1,
    WP_BLK_FLUSH = 4,
    WP_BLK_DISCARD = 11,
    WP_BLK_WRITE_ZEROES = 13,
};

enum { WP_BLK_S_OK = 0, WP_BLK_S_IOERR = 1, WP_BLK_S_UNSUPP = 2 };

typedef struct WpBlkReq {
    uint32_t id;
    uint8_t op;
    QEMUIOVector *qiov; /* IN only */
    uint32_t len;       /* IN: expected data bytes */
    int ret;
    bool done;
    Coroutine *co;
    QLIST_ENTRY(WpBlkReq) next;
} WpBlkReq;

typedef struct BDRVWebpodState {
    char *channel;
    uint64_t size;
    void *mem;
    WpRing req, cpl;
    uint8_t *buf; /* request staging buffer */
    uint32_t next_id;
    QLIST_HEAD(, WpBlkReq) inflight;
    CoQueue wait_space;
    QEMUBH *bh;
    QemuThread thread;
    uint32_t scheduled;
    bool corrupt;
    bool stop;
} BDRVWebpodState;

static QemuOptsList runtime_opts = {
    .name = "webpod",
    .head = QTAILQ_HEAD_INITIALIZER(runtime_opts.head),
    .desc = {
        { .name = "channel", .type = QEMU_OPT_STRING, .help = "channel id announced to the host" },
        { .name = BLOCK_OPT_SIZE, .type = QEMU_OPT_SIZE, .help = "device size in bytes" },
        { .name = "ring-size", .type = QEMU_OPT_SIZE, .help = "ring capacity (power of two)" },
        { /* end of list */ }
    },
};

static void wp_blk_fail_all(BDRVWebpodState *s)
{
    WpBlkReq *r, *tmp;

    /* Woken coroutines remove themselves from the list. */
    QLIST_FOREACH_SAFE(r, &s->inflight, next, tmp) {
        if (!r->done) {
            r->done = true;
            r->ret = -EIO;
            aio_co_wake(r->co);
        }
    }
}

static void wp_blk_corrupt(BDRVWebpodState *s, const char *what)
{
    if (!s->corrupt) {
        s->corrupt = true;
        error_report("webpod block %s: %s, device stopped", s->channel, what);
        wp_blk_fail_all(s);
    }
}

/* Completions, on the main loop. */
static void wp_blk_bh(void *opaque)
{
    BDRVWebpodState *s = opaque;

    for (;;) {
        const uint8_t *msg;
        uint32_t len, id, dlen;
        WpBlkReq *r;
        int ret = wp_ring_peek(&s->cpl, &msg, &len);

        if (ret < 0) {
            wp_blk_corrupt(s, "completion ring corrupted by host");
            break;
        }
        if (ret == 0) {
            break;
        }
        if (len < WP_BLK_CPL_HDR) {
            wp_blk_corrupt(s, "short completion");
            break;
        }
        memcpy(&id, msg, 4);
        memcpy(&dlen, msg + 8, 4);
        QLIST_FOREACH(r, &s->inflight, next) {
            if (r->id == id && !r->done) {
                break;
            }
        }
        if (!r) {
            wp_blk_corrupt(s, "completion for unknown request");
            break;
        }
        if (dlen != len - WP_BLK_CPL_HDR) {
            wp_blk_corrupt(s, "completion length mismatch");
            break;
        }
        switch (msg[4]) {
        case WP_BLK_S_OK:
            if (r->op == WP_BLK_IN) {
                if (dlen != r->len) {
                    wp_blk_corrupt(s, "short read completion");
                    goto out;
                }
                qemu_iovec_from_buf(r->qiov, 0, msg + WP_BLK_CPL_HDR, dlen);
            }
            r->ret = 0;
            break;
        case WP_BLK_S_UNSUPP:
            r->ret = -ENOTSUP;
            break;
        default:
            r->ret = -EIO;
            break;
        }
        r->done = true;
        if (wp_ring_release(&s->cpl, len)) {
            emscripten_futex_wake(wp_ring_word(&s->cpl, WP_RING_TAIL), INT_MAX);
        }
        aio_co_wake(r->co);
    }
out:
    __atomic_store_n(&s->scheduled, 0, __ATOMIC_SEQ_CST);
    emscripten_futex_wake(&s->scheduled, INT_MAX);
    /* The host consumed requests to produce these completions: retry blocked submitters. */
    qemu_co_enter_all(&s->wait_space, NULL);
}

static void *wp_blk_thread(void *opaque)
{
    BDRVWebpodState *s = opaque;

    while (!__atomic_load_n(&s->stop, __ATOMIC_SEQ_CST) && !s->corrupt) {
        uint32_t head;

        if (__atomic_load_n(&s->scheduled, __ATOMIC_SEQ_CST)) {
            emscripten_futex_wait(&s->scheduled, 1, 1000);
            continue;
        }
        if (wp_ring_has_messages(&s->cpl)) {
            __atomic_store_n(&s->scheduled, 1, __ATOMIC_SEQ_CST);
            qemu_bh_schedule(s->bh);
            continue;
        }
        head = __atomic_load_n(wp_ring_word(&s->cpl, WP_RING_HEAD), __ATOMIC_SEQ_CST);
        if (wp_ring_consumer_prepare_wait(&s->cpl)) {
            emscripten_futex_wait(wp_ring_word(&s->cpl, WP_RING_HEAD), head, 1000);
        }
    }
    return NULL;
}

/* Sends one request and waits for its completion. */
static int coroutine_fn wp_blk_submit(BlockDriverState *bs, uint8_t op, uint64_t offset,
                                      uint32_t len, QEMUIOVector *qiov)
{
    BDRVWebpodState *s = bs->opaque;
    uint32_t data = op == WP_BLK_OUT ? len : 0;
    uint64_t sector = offset >> BDRV_SECTOR_BITS;
    uint32_t field = (op == WP_BLK_DISCARD || op == WP_BLK_WRITE_ZEROES) ?
                     len >> BDRV_SECTOR_BITS : len;
    WpBlkReq r = { .op = op, .qiov = qiov, .len = len, .co = qemu_coroutine_self() };
    uint8_t *m = s->buf;
    bool notify;
    int ret;

    if (op == WP_BLK_FLUSH) {
        sector = 0;
        field = 0;
    }
    r.id = s->next_id++;
    for (;;) {
        if (s->corrupt) {
            return -EIO;
        }
        memset(m, 0, WP_BLK_REQ_HDR);
        memcpy(m, &r.id, 4);
        m[4] = op;
        memcpy(m + 8, &sector, 8);
        memcpy(m + 16, &field, 4);
        if (data) {
            qemu_iovec_to_buf(qiov, 0, m + WP_BLK_REQ_HDR, data);
        }
        ret = wp_ring_push(&s->req, m, WP_BLK_REQ_HDR + data, &notify);
        if (ret == 0) {
            break;
        }
        if (ret != -1) {
            wp_blk_corrupt(s, "request ring corrupted by host");
            return -EIO;
        }
        qemu_co_queue_wait(&s->wait_space, NULL);
    }
    QLIST_INSERT_HEAD(&s->inflight, &r, next);
    if (notify) {
        emscripten_futex_wake(wp_ring_word(&s->req, WP_RING_HEAD), INT_MAX);
    }
    while (!r.done) {
        qemu_coroutine_yield();
    }
    QLIST_REMOVE(&r, next);
    return r.ret;
}

static int coroutine_fn wp_blk_co_preadv(BlockDriverState *bs, int64_t offset, int64_t bytes,
                                         QEMUIOVector *qiov, BdrvRequestFlags flags)
{
    return wp_blk_submit(bs, WP_BLK_IN, offset, bytes, qiov);
}

static int coroutine_fn wp_blk_co_pwritev(BlockDriverState *bs, int64_t offset, int64_t bytes,
                                          QEMUIOVector *qiov, BdrvRequestFlags flags)
{
    return wp_blk_submit(bs, WP_BLK_OUT, offset, bytes, qiov);
}

static int coroutine_fn wp_blk_co_flush(BlockDriverState *bs)
{
    return wp_blk_submit(bs, WP_BLK_FLUSH, 0, 0, NULL);
}

static int coroutine_fn wp_blk_co_pdiscard(BlockDriverState *bs, int64_t offset, int64_t bytes)
{
    return wp_blk_submit(bs, WP_BLK_DISCARD, offset, bytes, NULL);
}

static int coroutine_fn wp_blk_co_pwrite_zeroes(BlockDriverState *bs, int64_t offset,
                                                int64_t bytes, BdrvRequestFlags flags)
{
    return wp_blk_submit(bs, WP_BLK_WRITE_ZEROES, offset, bytes, NULL);
}

static int64_t coroutine_fn wp_blk_co_getlength(BlockDriverState *bs)
{
    BDRVWebpodState *s = bs->opaque;

    return s->size;
}

static void wp_blk_refresh_limits(BlockDriverState *bs, Error **errp)
{
    bs->bl.request_alignment = BDRV_SECTOR_SIZE;
    bs->bl.max_transfer = WP_BLK_MAX_TRANSFER;
    bs->bl.max_pdiscard = 1u << 30;
    bs->bl.max_pwrite_zeroes = 1u << 30;
}

static int wp_blk_open(BlockDriverState *bs, QDict *options, int flags, Error **errp)
{
    BDRVWebpodState *s = bs->opaque;
    QemuOpts *opts = qemu_opts_create(&runtime_opts, NULL, 0, &error_abort);
    uint64_t cap;
    size_t region;
    int ret = 0;

    if (!qemu_opts_absorb_qdict(opts, options, errp)) {
        ret = -EINVAL;
        goto out;
    }
    s->channel = g_strdup(qemu_opt_get(opts, "channel"));
    s->size = qemu_opt_get_size(opts, BLOCK_OPT_SIZE, 0);
    cap = qemu_opt_get_size(opts, "ring-size", 1 << 20);
    if (!s->channel || !s->size || s->size % BDRV_SECTOR_SIZE) {
        error_setg(errp, "webpod block: channel and a size multiple of 512 are required");
        ret = -EINVAL;
        goto out;
    }
    if (cap & (cap - 1) || cap / 2 - 4 < WP_BLK_CPL_HDR + WP_BLK_MAX_TRANSFER ||
        cap > (1u << 30)) {
        error_setg(errp, "webpod block: ring-size must be a power of two >= 1 MiB");
        ret = -EINVAL;
        goto out;
    }
    region = WP_RING_HEADER + cap;
    s->mem = qemu_memalign(64, 2 * region);
    memset(s->mem, 0, 2 * region);
    wp_ring_init(&s->cpl, s->mem, cap);
    wp_ring_init(&s->req, (uint8_t *)s->mem + region, cap);
    s->buf = g_malloc(WP_BLK_REQ_HDR + WP_BLK_MAX_TRANSFER);
    QLIST_INIT(&s->inflight);
    qemu_co_queue_init(&s->wait_space);
    s->bh = aio_bh_new(bdrv_get_aio_context(bs), wp_blk_bh, s);
    qemu_thread_create(&s->thread, "webpod-blk", wp_blk_thread, s, QEMU_THREAD_JOINABLE);
    bs->supported_zero_flags = BDRV_REQ_MAY_UNMAP;

    MAIN_THREAD_ASYNC_EM_ASM({
        var info = ({ id: UTF8ToString($0), rx: $1, tx: $2, capacity: $3, kind: "blk" });
        (Module.webpodChannels = Module.webpodChannels || {})[info.id] = info;
        if (Module.onWebpodChannel) {
            Module.onWebpodChannel(info);
        }
    }, s->channel, s->cpl.base, s->req.base, (uint32_t)cap);
out:
    qemu_opts_del(opts);
    return ret;
}

static void wp_blk_close(BlockDriverState *bs)
{
    BDRVWebpodState *s = bs->opaque;

    if (s->bh) {
        __atomic_store_n(&s->stop, true, __ATOMIC_SEQ_CST);
        emscripten_futex_wake(wp_ring_word(&s->cpl, WP_RING_HEAD), INT_MAX);
        emscripten_futex_wake(&s->scheduled, INT_MAX);
        qemu_thread_join(&s->thread);
        qemu_bh_delete(s->bh);
        g_free(s->buf);
        qemu_vfree(s->mem);
    }
    g_free(s->channel);
}

static const char *const wp_blk_strong_runtime_opts[] = { "channel", BLOCK_OPT_SIZE, NULL };

static BlockDriver bdrv_webpod = {
    .format_name = "webpod",
    .protocol_name = "webpod",
    .instance_size = sizeof(BDRVWebpodState),
    .bdrv_file_open = wp_blk_open,
    .bdrv_close = wp_blk_close,
    .bdrv_co_getlength = wp_blk_co_getlength,
    .bdrv_refresh_limits = wp_blk_refresh_limits,
    .bdrv_co_preadv = wp_blk_co_preadv,
    .bdrv_co_pwritev = wp_blk_co_pwritev,
    .bdrv_co_flush_to_disk = wp_blk_co_flush,
    .bdrv_co_pdiscard = wp_blk_co_pdiscard,
    .bdrv_co_pwrite_zeroes = wp_blk_co_pwrite_zeroes,
    .strong_runtime_opts = wp_blk_strong_runtime_opts,
};

static void bdrv_webpod_init(void)
{
    bdrv_register(&bdrv_webpod);
}

block_init(bdrv_webpod_init);
