# 50-line timing test (QUA)

Goal: measure add -> price -> write back for 50 lines, and see where the time goes.
Files: `docs/samples/pricing-50-lines-ORAR00125-N7H07.csv` (Americas quote, e.g. 235063; origin SMA) or
`docs/samples/pricing-50-lines-OR1600810-V9005.csv` (Europe quote; origin SAP). Both are Product ID + Quantity only (50 different quantities).

Use a quote with NO items (or delete them first). Do not press Write Back twice: if something looks wrong, Reload from C4C first.

## Steps (note the clock time of each action)
1. Open the quote tab. Wait until the grid is shown. Press the ruler icon (Timings) and copy it -> **A: opening**.
2. **Import** -> paste/upload the CSV -> Import. Wait until "Looking up…" has gone. Copy Timings -> **B: import + lookups**
   (look for the line `▶ Lines ready — … lookups (50 lines)`).
3. Type a **Margin %** of 30 in the first line (or leave empty for cost only). Press **Calculate Cost & Price**. Wait for the message.
   Copy Timings -> **C: calculate** (`▶ Calculate — press to results on screen (50 lines)`, plus `price` and `fetchItemAttributes`).
4. Press **Write Back to C4C**, confirm. Wait for the message. Copy Timings -> **D: write back**
   (`▶ Write Back — confirm to result message (50 lines)` and `writeBackToC4C … POST $batch`).
5. Refresh the quote in C4C and count the Products tab: expect 50 items, numbers 10…500.
6. Press **Write Back** again WITHOUT changes (an update of the same 50 items) -> copy Timings -> **E: update**.
7. Optional: close and reopen the tab within 20 minutes -> copy Timings -> **F: reopen (cache)**.

## Report
A–F as text, the exact messages shown after steps 3, 4 and 6, and the clock times. Also the `cf logs tss-pricing-srv --recent | grep timing` lines if you can.

## What to expect (estimates, not measurements)
| Step | Expected |
|---|---|
| Import + lookups | 3–6 s |
| Calculate | 5–15 s (depends on the gateway for 50 lines) |
| Write back, 50 new items | ~2–2½ min at 2.7 s/item (C4C's own work) |
| Write back, 50 updates | ~1 min |
