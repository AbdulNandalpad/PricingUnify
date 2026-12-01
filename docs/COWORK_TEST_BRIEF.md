# Test brief for Cowork — TSS Pricing in C4C QUA

Goal: verify the new build, **record every time**, and report what feels slow or wrong. Do not change C4C configuration other than
what is listed. Use a quote that may be changed freely (e.g. 235063). Never type or paste passwords anywhere.

## 0. Which build is deployed
Open the quote's "Pricing APP" tab → **Timings** button. The first line must read `App build: 2026-12-01-chunked-write`.
If it does not, stop and report: the old build is still deployed (hard-refresh the tab once, then check again).

## 1. Upload (template .xlsx)
Files: `docs/samples/pricing-50-lines-ORAR00125-N7H07-template.xlsx` (the TSS template, 50 lines, Cal. Margin filled).
1. Import → choose the file. Expect a toast `Read sheet "Standard Template"`; press Import.
2. Check: 50 lines, item numbers 10…500, **Margin % filled (15/20/25/30 repeating)**, Per = 100, Addl. cost = 1.
3. Open the ⓘ of line 1 → panel "MORE — upload template columns" exists and opens.
4. Also try a template row with extra columns filled (Easy text, Length, NATO …) — see `docs/UPLOAD_TEMPLATE_MAPPING.md`.
Record: the `▶ Lines ready` line in Timings (seconds).

## 2. Calculate
Press **Calculate Cost & Price**. Expect Cost, Landed cost, Price and Margin % on every line (price = landed ÷ (1 − margin)).
Record: `▶ Calculate` (seconds) and the `price` / `API6 getPriceList` lines. Note lines that are MISSING and the reason (hover Status).

## 3. Write Back — create 50 items
Press **Write Back to C4C**, confirm. A progress dialog shows the percentage (requests of 10 new items). Record: `▶ Write Back` (seconds), the `POST $batch` line, and the message
("N lines written back … created/updated"). Then refresh the quote in C4C and check: 50 items, numbers kept, price-break links,
cost / price / margin and the description texts present, changed by `_C4C_DEV_ODA`.

## 4. Where does the write time go? (config only — Admin → Connections → C4C field map)
Repeat steps 3 on a **fresh quote or after deleting the 50 items in the app** (confirm the delete), each time with 50 NEW items:
- A: as is (baseline) — seconds per item = Write Back seconds ÷ 50.
- B: blank the four description names (`costDesc`, `priceDesc`, `marginDesc`, `sourceDesc`) → write again.
- C: restore B, blank `lineCost`, `lineMargin`, `lineMarginPct` (derived totals) → write again.
Record all three times. Restore the original values afterwards.

## 5. Update path
With the 50 items now in C4C: change a margin on all lines, Calculate, Write Back (this UPDATES). Record the seconds.

## 5b. Selective update (new)
With the 50 items in the grid: tick 2 lines → buttons read "(2 selected)". Type a different Margin % (or Price, or Cost) on one of them,
press **Calculate** → only the 2 ticked lines recalculate (others untouched). Press **Write Back** → confirm text says "2 selected";
check in C4C that only those 2 changed. Record both times.

## 6. Sync with the Products tab
Delete 2 items in C4C's Products tab, switch back to the Pricing APP tab → they must disappear from the app within a few seconds.
Remove 2 lines in the app → a warning asks to delete in C4C too; confirm → they are gone in C4C.

## Report format
For each step: seconds, what you saw, screenshots of any error text (exact message). End with the 3 slowest things and any
improvement you would make. Copy the full Timings text (Copy button) at the end.
