/*
 * webpod engine statistics, in shared memory so the host can read them at any time without going
 * through QMP (the main loop may be starved). Announced once as
 * Module.onWebpodChannel({ kind: "stats", offset }). Layout v7 (little-endian):
 *
 * 0 f64 instantiate_ms time spent instantiating TB wasm modules
 *    8 i32 threshold          TCI executions before a TB is compiled (WEBPOD_JIT_THRESHOLD)
 *   12 u32 version            7
 *   16 u64 tci_execs          TB executions in the TCI interpreter
 *   24 u64 wasm_execs         calls into TB wasm modules (one call runs every TB of a region
 *                             until it leaves the region)
 *   32 u64 instantiations     TB modules instantiated (single TBs and regions)
 *   40 u64 rejects            TB module instantiations refused (instance limit)
 *   48 u64 main_loop_iters    main loop iterations
 * 56 f64 bql_wait_ms time spent waiting for a contended BQL
 *   64 u64 bql_contended      BQL acquisitions that had to wait
 *   72 u64 chardev_tx_full    guest -> host chardev writes that found the ring full
 *   80 u64 net_tx_full        guest frames that found the ring full
 *   88 u64 blk_ring_full      block requests that found the ring full
 *   96 u64 p9_ring_full       9p requests that found the ring full
 *  104 u32 main_loop_phase    0 dispatching, 1 acquiring the glib context, 2 in poll,
 *                             3 re-acquiring the BQL (where a starved main loop sits)
 *  108 i32 poll_timeout_ms    timeout of the last main loop poll (-1 = none)
 *  112 i32 jit_max_modules    TB modules kept alive at most (WEBPOD_JIT_MAX_MODULES; lowered
 *                             when an instantiation fails for lack of executable memory)
 *  116 u32 jit_live_modules   TB modules alive (instantiated and not yet garbage collected)
 *  120 u32 jit_failures       TB module instantiations that failed (executable memory)
 *  124 u32 watchdog_ticks     mailbox watchdog runs, written by the engine Worker (host/engine-worker.js):
 *                             frozen while the main loop is stuck means that Worker is blocked
 *  128 u64 poll_sleeps        main loop polls that found nothing ready and slept
 *  136 u32 p9_inflight        9p requests in flight (hw/9pfs/webpod-9p.c): save a snapshot once
 *                             it is 0 after stop
 *  140 u32 (reserved)
 *  144 i32 region_max         TBs per region at most (WEBPOD_TB_REGIONS, tb-regions.js; 0 or 1:
 *                             no regions)
 *  148 u32 region_fails       regions that could not be built (single-TB module instead)
 *  152 u64 regions            region modules instantiated (one module each, as jit_max_modules
 *                             and jit_live_modules count them)
 *  160 u64 region_tbs         TBs registered as region members
 *  168 u64 region_goto_tb     goto_tb sites in region members
 *  176 u64 region_direct      of those, sites that branch to their target within the region
 *  184 u64 jit_evicted        TB modules evicted from the JIT (instance limit or executable memory)
 *  192 u64 jit_rewarms        evicted TBs that ran again (back to TCI for half the threshold)
 *  200 u64 jit_second_chances entries kept by an eviction sweep because they ran since the last one
 *  208 u64 p9_spin_hits       9p kicks whose reply the vCPU waited for and got (hw/9pfs/webpod-9p.c)
 *  216 u64 p9_spin_misses     9p kicks whose reply did not come within the wait
 *  224 u64 p9_spin_skips      9p kicks not waited for (their type's replies are slower than spin-max-us)
 * 232 f64 p9_spin_ms time the vCPU waited for 9p replies
 * 240 f64 p9_spin_missed_ms of which in waits that missed their reply
 *
 * Counters are updated without atomics: approximate under MTTCG.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef QEMU_WEBPOD_STATS_H
#define QEMU_WEBPOD_STATS_H

typedef struct WebpodStats {
    double instantiate_ms;
    int32_t threshold;
    uint32_t version;
    uint64_t tci_execs;
    uint64_t wasm_execs;
    uint64_t instantiations;
    uint64_t rejects;
    uint64_t main_loop_iters;
    double bql_wait_ms;
    uint64_t bql_contended;
    uint64_t chardev_tx_full;
    uint64_t net_tx_full;
    uint64_t blk_ring_full;
    uint64_t p9_ring_full;
    uint32_t main_loop_phase;
    int32_t poll_timeout_ms;
    int32_t jit_max_modules;
    uint32_t jit_live_modules;
    uint32_t jit_failures;
    uint32_t watchdog_ticks;
    uint64_t poll_sleeps;
    uint32_t p9_inflight;
    uint32_t reserved;
    int32_t region_max;
    uint32_t region_fails;
    uint64_t regions;
    uint64_t region_tbs;
    uint64_t region_goto_tb;
    uint64_t region_direct;
    uint64_t jit_evicted;
    uint64_t jit_rewarms;
    uint64_t jit_second_chances;
    uint64_t p9_spin_hits;
    uint64_t p9_spin_misses;
    uint64_t p9_spin_skips;
    double p9_spin_ms;
    double p9_spin_missed_ms;
} WebpodStats;

/* Defined in system/webpod-ram.c; weak so code linked into tools without it still builds. */
extern WebpodStats webpod_stats __attribute__((weak));

#define WEBPOD_STAT_INC(field) \
    do { if (&webpod_stats) { webpod_stats.field++; } } while (0)

/*
 * Main loop wake-up word (util/qemu-timer.c): qemu_poll_ns() sleeps on it when nothing is ready,
 * event_notifier_set() increments it and wakes the sleeper.
 */
extern int webpod_main_wake;

#endif
