/*
 * emscripten fiber coroutine initialization code
 * based on coroutine-ucontext.c
 *
 * Copyright (C) 2006  Anthony Liguori <anthony@codemonkey.ws>
 * Copyright (C) 2011  Kevin Wolf <kwolf@redhat.com>
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2.0 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, see <http://www.gnu.org/licenses/>.
 */

/*
 * webpod: coroutine backends for the emscripten build of QEMU.
 *
 * Default: emscripten fibers (Asyncify), as in ktock/qemu-wasm (below, unchanged).
 *
 * With WEBPOD_COROUTINE_THREADS: every coroutine is a pthread, and a
 * switch hands over between threads with a futex word (one runs, the other waits). The coroutine
 * thread runs with the identity of the thread that entered it: its __tls_base (all __thread and
 * coroutine-TLS variables, e.g. the BQL flag, the current AioContext, rcu reader state) and its
 * emscripten thread pointer (pthread_self, errno, mutex owner ids). So code in a coroutine sees
 * the same thread state as with fibers; only the C stack and the JS realm differ. A thread waits
 * with its own identity.
 */

#ifdef WEBPOD_COROUTINE_THREADS

#include "qemu/osdep.h"
#include "qemu/coroutine_int.h"
#include "qemu/coroutine-tls.h"

#include <emscripten/threading.h>
#include <math.h>
#include <pthread.h>

/* emscripten libc thread state (system/lib/pthread/emscripten_thread_state.S). */
uintptr_t __get_tp(void);
void __set_thread_state(pthread_t ptr, int is_main, int is_runtime, int can_block);
int _emscripten_thread_supports_atomics_wait(void);

typedef struct {
    void *tls;          /* __tls_base */
    uintptr_t tp;       /* thread pointer: pthread_self() */
    int is_main;
    int is_runtime;
    int can_block;
} ThreadIdentity;

static ThreadIdentity identity_get(void)
{
    return (ThreadIdentity) {
        .tls = __builtin_wasm_tls_base(),
        .tp = __get_tp(),
        .is_main = emscripten_is_main_browser_thread(),
        .is_runtime = emscripten_is_main_runtime_thread(),
        .can_block = _emscripten_thread_supports_atomics_wait(),
    };
}

/*
 * Not inlined, and callers must not keep TLS addresses across it: QEMU already reloads
 * coroutine-TLS after every switch (qemu/coroutine-tls.h) because coroutines may move between
 * threads.
 */
static void __attribute__((noinline)) identity_set(ThreadIdentity id)
{
    __asm__ volatile(".globaltype __tls_base, i32\n\t"
                     "local.get %0\n\t"
                     "global.set __tls_base" : : "r"(id.tls) : "memory");
    __set_thread_state((pthread_t)id.tp, id.is_main, id.is_runtime, id.can_block);
}

typedef struct {
    Coroutine base;
    int go;                 /* handoff word: 1 = run */
    bool exiting;
    bool has_thread;
    pthread_t thread;
    ThreadIdentity own;     /* the coroutine thread's (or the leader's) own identity */
    ThreadIdentity run;     /* identity to run with: that of the thread that switched to it */
    CoroutineAction action;
} CoroutineThread;

QEMU_DEFINE_STATIC_CO_TLS(Coroutine *, current);
QEMU_DEFINE_STATIC_CO_TLS(CoroutineThread *, leader);

static void handoff_post(int *go)
{
    __atomic_store_n(go, 1, __ATOMIC_RELEASE);
    emscripten_futex_wake(go, 1);
}

/*
 * Spin first: the other side often hands back within microseconds, and waking a Worker parked in
 * Atomics.wait can cost far more (hundreds of microseconds on a loaded Linux host). Spin for at
 * most HANDOFF_SPIN_MS, then park.
 */
#ifndef HANDOFF_SPIN_MS
#define HANDOFF_SPIN_MS 0.05
#endif

static void handoff_wait(int *go)
{
    double until = 0;

    for (unsigned i = 1;; i++) {
        if (__atomic_load_n(go, __ATOMIC_RELAXED) &&
            __atomic_exchange_n(go, 0, __ATOMIC_ACQUIRE)) {
            return;
        }
        if ((i & 255) == 0) {
            double now = emscripten_get_now();
            if (until == 0) {
                until = now + HANDOFF_SPIN_MS;
            } else if (now > until) {
                break;
            }
        }
    }
    while (!__atomic_exchange_n(go, 0, __ATOMIC_ACQUIRE)) {
        emscripten_futex_wait(go, 0, INFINITY);
    }
}

static void *coroutine_thread(void *opaque)
{
    CoroutineThread *co = opaque;

    co->own = identity_get();
    handoff_wait(&co->go);
    if (co->exiting) {
        return NULL;
    }
    identity_set(co->run);
    while (true) {
        co->base.entry(co->base.entry_arg);
        qemu_coroutine_switch(&co->base, co->base.caller, COROUTINE_TERMINATE);
    }
    return NULL;
}

static CoroutineThread *self_thread(void);

Coroutine *qemu_coroutine_new(void)
{
    CoroutineThread *co = g_new0(CoroutineThread, 1);
    CoroutineThread *self = self_thread();
    ThreadIdentity id = identity_get();
    pthread_attr_t attr;
    int ret;

    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, COROUTINE_STACK_SIZE);
    /* Create it as the thread we really are. */
    identity_set(self->own);
    ret = pthread_create(&co->thread, &attr, coroutine_thread, co);
    identity_set(id);
    pthread_attr_destroy(&attr);
    if (ret != 0) {
        fprintf(stderr, "coroutine: pthread_create: %s\n", strerror(ret));
        abort();
    }
    co->has_thread = true;
    return &co->base;
}

void qemu_coroutine_delete(Coroutine *co_)
{
    CoroutineThread *co = DO_UPCAST(CoroutineThread, base, co_);

    if (co->has_thread) {
        co->exiting = true;
        handoff_post(&co->go);
        pthread_join(co->thread, NULL);
    }
    g_free(co);
}

CoroutineAction qemu_coroutine_switch(Coroutine *from_, Coroutine *to_,
                                      CoroutineAction action)
{
    CoroutineThread *from = DO_UPCAST(CoroutineThread, base, from_);
    CoroutineThread *to = DO_UPCAST(CoroutineThread, base, to_);

    set_current(to_);
    to->action = action;
    to->run = identity_get();
    identity_set(from->own);
    handoff_post(&to->go);
    handoff_wait(&from->go);
    if (from->exiting) {
        pthread_exit(NULL);
    }
    identity_set(from->run);
    return from->action;
}

static CoroutineThread *self_thread(void)
{
    return DO_UPCAST(CoroutineThread, base, qemu_coroutine_self());
}

Coroutine *qemu_coroutine_self(void)
{
    Coroutine *self = get_current();

    if (!self) {
        CoroutineThread *leaderp = get_leader();
        if (!leaderp) {
            leaderp = g_new0(CoroutineThread, 1);
            leaderp->own = leaderp->run = identity_get();
            set_leader(leaderp);
        }
        self = &leaderp->base;
        set_current(self);
    }
    return self;
}

bool qemu_in_coroutine(void)
{
    Coroutine *self = get_current();

    return self && self->caller;
}

#else /* !WEBPOD_COROUTINE_THREADS: emscripten fibers */


#include "qemu/osdep.h"
#include "qemu/coroutine_int.h"
#include "qemu/coroutine-tls.h"

#include <emscripten/fiber.h>

typedef struct {
    Coroutine base;
    void *stack;
    size_t stack_size;

    void *asyncify_stack;
    size_t asyncify_stack_size;

    CoroutineAction action;
    
    emscripten_fiber_t fiber;
} CoroutineEmscripten;

/**
 * Per-thread coroutine bookkeeping
 */
QEMU_DEFINE_STATIC_CO_TLS(Coroutine *, current);
QEMU_DEFINE_STATIC_CO_TLS(CoroutineEmscripten *, leader);
size_t leader_asyncify_stack_size = COROUTINE_STACK_SIZE;

static void coroutine_trampoline(void *co_)
{
    Coroutine *co = co_;

    while (true) {
        co->entry(co->entry_arg);
        qemu_coroutine_switch(co, co->caller, COROUTINE_TERMINATE);
    }
}

Coroutine *qemu_coroutine_new(void)
{
    CoroutineEmscripten *co;

    co = g_malloc0(sizeof(*co));

    co->stack_size = COROUTINE_STACK_SIZE;
    co->stack = qemu_alloc_stack(&co->stack_size);

    co->asyncify_stack_size = COROUTINE_STACK_SIZE;
    co->asyncify_stack = g_malloc0(co->asyncify_stack_size);
    emscripten_fiber_init(&co->fiber, coroutine_trampoline, &co->base,
                          co->stack, co->stack_size, co->asyncify_stack, co->asyncify_stack_size);
    
    return &co->base;
}

void qemu_coroutine_delete(Coroutine *co_)
{
    CoroutineEmscripten *co = DO_UPCAST(CoroutineEmscripten, base, co_);

    qemu_free_stack(co->stack, co->stack_size);
    g_free(co->asyncify_stack);
    g_free(co);
}

#include "../tcg/wasm32.h"

CoroutineAction qemu_coroutine_switch(Coroutine *from_, Coroutine *to_,
                      CoroutineAction action)
{
    CoroutineEmscripten *from = DO_UPCAST(CoroutineEmscripten, base, from_);
    CoroutineEmscripten *to = DO_UPCAST(CoroutineEmscripten, base, to_);

#if defined(EMSCRIPTEN) && !defined(CONFIG_TCG_INTERPRETER)
    set_unwinding_flag();
#endif
    
    set_current(to_);
    to->action = action;
    emscripten_fiber_swap(&from->fiber, &to->fiber);
    return from->action;
}

Coroutine *qemu_coroutine_self(void)
{
    Coroutine *self = get_current();

    if (!self) {
        CoroutineEmscripten *leaderp = get_leader();
        if (!leaderp) {
            leaderp = g_malloc0(sizeof(*leaderp));
            leaderp->asyncify_stack = g_malloc0(leader_asyncify_stack_size);
            leaderp->asyncify_stack_size = leader_asyncify_stack_size;
            emscripten_fiber_init_from_current_context(&leaderp->fiber, leaderp->asyncify_stack, leaderp->asyncify_stack_size);
            leaderp->stack = leaderp->fiber.stack_limit;
            leaderp->stack_size = leaderp->fiber.stack_base - leaderp->fiber.stack_limit;
            set_leader(leaderp);
        }
        self = &leaderp->base;
        set_current(self);
    }
    return self;
}

bool qemu_in_coroutine(void)
{
    Coroutine *self = get_current();

    return self && self->caller;
}

#endif
