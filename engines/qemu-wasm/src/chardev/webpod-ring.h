/*
 * webpod SPSC message ring, C side. Byte layout and protocol: docs/design/abi.md ("SPSC message ring")
 * in https://github.com/webpodjs/webpod; Rust reference implementation: crates/webpod-abi.
 *
 * SPDX-License-Identifier: Apache-2.0 OR GPL-2.0-or-later
 */
#ifndef WEBPOD_RING_H
#define WEBPOD_RING_H

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define WP_RING_MAGIC 0x47525057u /* "WPRG" */
#define WP_RING_VERSION 1u
#define WP_RING_HEADER 256u
#define WP_RING_HEAD 64u
#define WP_RING_TAIL 128u
#define WP_RING_CONSUMER_WAITING 192u
#define WP_RING_PRODUCER_WAITING 196u
#define WP_RING_PAD 0xffffffffu

typedef struct WpRing {
    uint8_t *base;     /* 64-byte aligned region */
    uint32_t capacity; /* data area size, power of two */
    uint32_t pos;      /* own index: head for a producer, tail for a consumer */
} WpRing;

static inline uint32_t *wp_ring_word(const WpRing *r, uint32_t off)
{
    return (uint32_t *)(r->base + off);
}

static inline uint8_t *wp_ring_data(const WpRing *r, uint32_t pos)
{
    return r->base + WP_RING_HEADER + (pos & (r->capacity - 1));
}

static inline uint32_t wp_pad4(uint32_t n)
{
    return (n + 3) & ~3u;
}

static inline uint32_t wp_ring_max_message(const WpRing *r)
{
    return r->capacity / 2 - 4;
}

/* Formats a ring in a zeroed, 64-byte aligned region of WP_RING_HEADER + capacity bytes. */
static inline void wp_ring_init(WpRing *r, void *base, uint32_t capacity)
{
    r->base = base;
    r->capacity = capacity;
    r->pos = 0;
    memset(base, 0, WP_RING_HEADER);
    __atomic_store_n(wp_ring_word(r, 8), capacity, __ATOMIC_RELAXED);
    __atomic_store_n(wp_ring_word(r, 4), WP_RING_VERSION, __ATOMIC_RELAXED);
    __atomic_store_n(wp_ring_word(r, 0), WP_RING_MAGIC, __ATOMIC_RELEASE);
}

/*
 * Producer: copies msg into the ring. Returns 0 on success, -1 if the ring is full (retry
 * later), -2 if len is too large, -3 if the consumer corrupted the ring. *notify is set when the
 * consumer sleeps on the head word and must be woken.
 */
static inline int wp_ring_push(WpRing *r, const void *msg, uint32_t len, bool *notify)
{
    uint32_t cap = r->capacity, head = r->pos, tail, used, record, to_end, skip;

    *notify = false;
    if (len > wp_ring_max_message(r)) {
        return -2;
    }
    tail = __atomic_load_n(wp_ring_word(r, WP_RING_TAIL), __ATOMIC_ACQUIRE);
    used = head - tail;
    if (used > cap || (tail & 3)) {
        return -3;
    }
    record = 4 + wp_pad4(len);
    to_end = cap - (head & (cap - 1));
    skip = to_end < record ? to_end : 0;
    if (skip + record > cap - used) {
        return -1;
    }
    if (skip) {
        uint32_t pad = WP_RING_PAD;
        memcpy(wp_ring_data(r, head), &pad, 4);
        head += skip;
    }
    memcpy(wp_ring_data(r, head), &len, 4);
    memcpy(wp_ring_data(r, head + 4), msg, len);
    r->pos = head + record;
    __atomic_store_n(wp_ring_word(r, WP_RING_HEAD), r->pos, __ATOMIC_SEQ_CST);
    *notify = __atomic_exchange_n(wp_ring_word(r, WP_RING_CONSUMER_WAITING), 0,
                                  __ATOMIC_SEQ_CST) != 0;
    return 0;
}

/* Producer: call after a full push, before sleeping on the tail word; false means retry now. */
static inline bool wp_ring_producer_prepare_wait(WpRing *r, uint32_t len)
{
    uint32_t cap = r->capacity, head = r->pos, tail, record, to_end, skip;

    __atomic_store_n(wp_ring_word(r, WP_RING_PRODUCER_WAITING), 1, __ATOMIC_SEQ_CST);
    tail = __atomic_load_n(wp_ring_word(r, WP_RING_TAIL), __ATOMIC_SEQ_CST);
    record = 4 + wp_pad4(len);
    to_end = cap - (head & (cap - 1));
    skip = to_end < record ? to_end : 0;
    if (head - tail > cap || skip + record <= cap - (head - tail)) {
        __atomic_store_n(wp_ring_word(r, WP_RING_PRODUCER_WAITING), 0, __ATOMIC_RELAXED);
        return false;
    }
    return true;
}

/*
 * Consumer: peeks at the oldest message. Returns 1 and sets msg and len, 0 if empty, -3 if the
 * producer corrupted the ring. The message stays in the ring until wp_ring_release().
 */
static inline int wp_ring_peek(WpRing *r, const uint8_t **msg, uint32_t *len)
{
    uint32_t cap = r->capacity, tail = r->pos, head, avail, l, record;

    head = __atomic_load_n(wp_ring_word(r, WP_RING_HEAD), __ATOMIC_ACQUIRE);
    avail = head - tail;
    if (avail == 0) {
        return 0;
    }
    if (avail > cap || (avail & 3)) {
        return -3;
    }
    memcpy(&l, wp_ring_data(r, tail), 4);
    if (l == WP_RING_PAD) {
        uint32_t skip = cap - (tail & (cap - 1));
        if (skip >= avail) {
            return -3;
        }
        tail += skip;
        avail -= skip;
        r->pos = tail; /* the PAD is ours to skip; published with the next release */
        memcpy(&l, wp_ring_data(r, tail), 4);
    }
    if (l > wp_ring_max_message(r)) {
        return -3;
    }
    record = 4 + wp_pad4(l);
    if (record > avail || (tail & (cap - 1)) + record > cap) {
        return -3;
    }
    *msg = wp_ring_data(r, tail + 4);
    *len = l;
    return 1;
}

/* Consumer: consumes the message returned by the last wp_ring_peek(). Returns true if the
 * producer sleeps on the tail word and must be woken. */
static inline bool wp_ring_release(WpRing *r, uint32_t len)
{
    r->pos += 4 + wp_pad4(len);
    __atomic_store_n(wp_ring_word(r, WP_RING_TAIL), r->pos, __ATOMIC_SEQ_CST);
    return __atomic_exchange_n(wp_ring_word(r, WP_RING_PRODUCER_WAITING), 0,
                               __ATOMIC_SEQ_CST) != 0;
}

/*
 * Consumer side, safe to call from a thread other than the one that peeks and releases: compares
 * the published words only (a PAD is always followed by a record, so head != tail means data).
 */
static inline bool wp_ring_has_messages(const WpRing *r)
{
    return __atomic_load_n(wp_ring_word(r, WP_RING_HEAD), __ATOMIC_SEQ_CST) !=
           __atomic_load_n(wp_ring_word(r, WP_RING_TAIL), __ATOMIC_SEQ_CST);
}

/* Consumer: call when empty, before sleeping on the head word; false means a message arrived.
 * Like wp_ring_has_messages(), safe from another thread. */
static inline bool wp_ring_consumer_prepare_wait(WpRing *r)
{
    __atomic_store_n(wp_ring_word(r, WP_RING_CONSUMER_WAITING), 1, __ATOMIC_SEQ_CST);
    if (wp_ring_has_messages(r)) {
        __atomic_store_n(wp_ring_word(r, WP_RING_CONSUMER_WAITING), 0, __ATOMIC_RELAXED);
        return false;
    }
    return true;
}

/*
 * Consumer: as wp_ring_consumer_prepare_wait(), for a thread that waits a moment beside the ring's
 * own consumer, which may be asleep on the head word: sets the flag and never clears it (cleared
 * when a message arrived, the producer could skip the wake-up the other one sleeps for; left set,
 * it costs the producer's next push a wake-up). False means a message arrived.
 */
static inline bool wp_ring_consumer_announce_wait(WpRing *r)
{
    __atomic_store_n(wp_ring_word(r, WP_RING_CONSUMER_WAITING), 1, __ATOMIC_SEQ_CST);
    return !wp_ring_has_messages(r);
}

#endif
