#pragma once
// The RAM line (ram_telemetry.c) as text, and the field measures the alive tag adds to it (#5478): counts and times only,
// no content or ids. Pure, header-only: the firmware and the host tests format the same line, and test_ram_line.c holds
// its longest form under the cable's log line bound (CABLE_LOG_LINE_MAX). Each measure saturates, so the line is bounded
// whatever the device has run: a time at FIELD_US_CAP, a total or a count at FIELD_COUNT_CAP.
#include <stdint.h>
#include <stdio.h>

#define FIELD_US_CAP 9999999u      // ~10 s: a lock held longer than that is the task watchdog's
#define FIELD_COUNT_CAP 99999999u  // ~3 years of seconds, and more wakes than any device makes

typedef struct {
    uint32_t int_free, int_min, int_largest, psram_free, psram_largest;
    uint32_t json_fallbacks, psram_failures;
    uint64_t json_fallback_bytes, psram_failure_bytes;
    const char *task;
    uint32_t stack_free_min;
} ram_values_t;

// The minute's longest times, and totals since boot.
typedef struct {
    uint32_t lock_wait_max_us, lock_hold_max_us, scene_max_us, send_max_us;
    uint32_t awake_s, asleep_s, wakes_touch, wakes_button, wakes_alert, wakes_update;
} field_measures_t;

static inline uint32_t field_cap(uint32_t v, uint32_t cap) { return v < cap ? v : cap; }

// The line, with the measures after it when `m` is given. Returns snprintf's count.
static inline int ram_line(char *out, size_t cap, const char *tag, const ram_values_t *v, const field_measures_t *m)
{
    int n = snprintf(out, cap,
                     "RAM tag=%s int_free=%u int_min=%u int_largest=%u psram_free=%u psram_largest=%u "
                     "json_fb=%u/%lluB psram_fail=%u/%lluB task=%s stack_free_min=%uB",
                     tag ? tag : "unknown", (unsigned)v->int_free, (unsigned)v->int_min, (unsigned)v->int_largest,
                     (unsigned)v->psram_free, (unsigned)v->psram_largest, (unsigned)v->json_fallbacks,
                     (unsigned long long)v->json_fallback_bytes, (unsigned)v->psram_failures,
                     (unsigned long long)v->psram_failure_bytes, v->task ? v->task : "?", (unsigned)v->stack_free_min);
    if (!m || n < 0 || (size_t)n >= cap) return n;
    const int more = snprintf(out + n, cap - (size_t)n,
                              " lock_wait_max_us=%u lock_hold_max_us=%u scene_max_us=%u send_max_us=%u awake_s=%u "
                              "asleep_s=%u wakes_touch=%u wakes_button=%u wakes_alert=%u wakes_update=%u",
                              (unsigned)field_cap(m->lock_wait_max_us, FIELD_US_CAP),
                              (unsigned)field_cap(m->lock_hold_max_us, FIELD_US_CAP),
                              (unsigned)field_cap(m->scene_max_us, FIELD_US_CAP),
                              (unsigned)field_cap(m->send_max_us, FIELD_US_CAP),
                              (unsigned)field_cap(m->awake_s, FIELD_COUNT_CAP),
                              (unsigned)field_cap(m->asleep_s, FIELD_COUNT_CAP),
                              (unsigned)field_cap(m->wakes_touch, FIELD_COUNT_CAP),
                              (unsigned)field_cap(m->wakes_button, FIELD_COUNT_CAP),
                              (unsigned)field_cap(m->wakes_alert, FIELD_COUNT_CAP),
                              (unsigned)field_cap(m->wakes_update, FIELD_COUNT_CAP));
    return more < 0 ? more : n + more;
}
