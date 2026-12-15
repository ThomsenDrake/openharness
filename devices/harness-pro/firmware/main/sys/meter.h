#pragma once
// A minute's longest time (#5478): noted by any task with a compare-and-swap, no lock and no log, so it costs a timer
// read or two where it is taken; the heartbeat takes it and starts the next minute at 0. Header-only: the firmware and
// the host tests both build it.
#include <stdatomic.h>
#include <stdint.h>

typedef struct { _Atomic uint32_t max_us; } meter_t;

static inline void meter_note(meter_t *m, int64_t us)
{
    const uint32_t v = us <= 0 ? 0 : us >= (int64_t)UINT32_MAX ? UINT32_MAX : (uint32_t)us;
    uint32_t seen = atomic_load_explicit(&m->max_us, memory_order_relaxed);
    while (v > seen && !atomic_compare_exchange_weak_explicit(&m->max_us, &seen, v, memory_order_relaxed,
                                                               memory_order_relaxed)) {
    }
}

// The minute's longest, and a new minute from 0.
static inline uint32_t meter_take(meter_t *m) { return atomic_exchange_explicit(&m->max_us, 0, memory_order_relaxed); }
