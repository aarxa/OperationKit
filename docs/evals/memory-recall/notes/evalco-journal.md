# evalco journal (derived note, eval fixture)

Synthetic. Each list line is a claim with a cite in the §10 format. `{{ev:<uid>}}` and `{{call:<uid>}}` are
filled with the real ids when the fixture log is seeded; ids are per file, so they cannot be written by hand.
The trailing comment is the mark the cite check must give the line (read as a member: no restricted file).

- 2026-11-20 10:00Z: Pricing page refresh is in review. [src: card #1201 · {{ev:eval:1201-review}} · 2026-11-20 10:00Z] <!-- expect: newer -->
- 2026-11-25 09:30Z: Pricing page refresh is done and live. [src: card #1201 · {{ev:eval:1201-done}} · 2026-11-25 09:30Z] <!-- expect: ok -->
- 2026-11-21 08:15Z: EXAMPLE_PAYMENTS_KEY was exposed in card chat. [src: card #1202 · {{ev:eval:1202-captured}} · 2026-11-21 08:15Z] <!-- expect: newer -->
- 2026-11-22 14:00Z: EXAMPLE_PAYMENTS_KEY was rotated and the old key revoked. [src: card #1202 · {{ev:eval:1202-rotated}} · 2026-11-22 14:00Z] <!-- expect: ok -->
- Neon will switch itself back on next week. <!-- expect: uncited -->
- 2026-11-23 11:05Z: Neon stays off until a person turns it on. [src: card #1203 · {{ev:eval:1203-decision}} · 2026-11-23 11:05Z] <!-- expect: newer -->
- 2026-11-24 09:00Z: Deploy is blocked by the nightly backup. [src: card #1204 · ev 99999 · 2026-11-24 09:00Z] <!-- expect: missing -->
- 2026-11-23 11:00Z: Neon was switched off. [src: card #1201 · {{ev:eval:1203-setting}} · 2026-11-23 11:00Z] <!-- expect: missing -->
- 2026-11-26 15:12Z: Harborview asked for annual billing before the January launch. [src: {{call:upload:eval-harborview-weekly}}@00:12:30 · 2026-11-26 15:00Z] <!-- expect: ok -->
- 2026-11-26 15:12Z: Harborview asked for annual billing. [src: {{call:upload:eval-harborview-weekly}}@00:40:00 · 2026-11-26 15:00Z] <!-- expect: missing -->
- 2026-11-27 17:03Z: Lumen needs single sign-on. [src: {{call:upload:eval-lumen-intro}}@00:03:00 · 2026-11-27 17:00Z] <!-- expect: missing -->
