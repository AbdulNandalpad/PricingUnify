# Cowork test run — TSS Pricing write-back to C4C (QUA)

You are testing the **TSS Pricing** app, embedded in SAP C4C **QUA** (`https://my352500.crm.ondemand.com`) as the **"Pricing APP"** tab on a Sales Quote, and also standalone. This run checks the new **write-back**: the app writes priced items to the C4C quote/opportunity in ONE OData `$batch` request. Please run the cases in order, record exactly what you see, and report back in the format at the end.

## Ground rules
- Use ONLY the test objects below. Do **not** open, change or write back to any other quote or opportunity.
- **Never press Write Back a second time to "retry"** after an error or a gateway/timeout message. First reload the quote from C4C and count the items, then report. (A blind retry can create duplicate items.)
- Do not change any configuration (Administration / Connections / Region rules) and do not change the C4C layout.
- Copy messages **verbatim** (text, not a paraphrase). Take a screenshot whenever a case says so.
- If the app shows a **Sign in** bar, use it (popup), then continue.

## Test objects (the owner fills these in before the run)
- Test quote ID: `<TEST_QUOTE_ID>` — a QUA quote with **no items** (or only items you may delete)
- Test opportunity ID: `<TEST_OPPORTUNITY_ID>` — a QUA opportunity with no items
- Test products (exist in the C4C product master): `ORAR00125-N7H07` (Origin of Data SMA, Americas) and `OR1600810-V9005` (Origin of Data SAP, Europe)

## How to read the timings
In the items toolbar of the app there is a small **ruler icon ("Timings")**. It lists the last calls, newest first, with the time in the browser and on the server. Open it right after each Write Back / Reload and **copy its text** (the block for `writeBackToC4C` and `fetchC4cObject`). The write should appear as **one** `POST $batch` line — not several `POST SalesQuoteItemCollection` lines.

---

## TC0 — Preflight
1. Open the test quote in C4C QUA → tab **Pricing APP**.
2. Expected: the app loads inside the tab (no login page, no "app not available"); the items grid is visible; the quote loads with no items (or its existing items).
3. Record: what you see; any red/orange message bar (verbatim).

## TC1 — Build lines with quantity breaks
1. Click **Add item**. Product: type `ORAR00125-N7H07` and pick the suggestion. Quantity `1`. Tick **Add quantity breaks**, break quantities `10, 25, 50`. Confirm.
2. Expected: 4 lines, numbered **10, 20, 30, 40**. Lines 20/30/40 have **Brk** ticked and **Alt.** = `10`. Origin of Data, Warehouse, Supplier ID, Stock type fill in by themselves within a few seconds (a "Looking up…" indicator may show).
3. Record: the 4 rows (item no., qty, Brk, Alt., origin, warehouse, supplier, stock type, UoM, item type).

## TC2 — Calculate
1. Type a **Margin %** of `30` on line 10 (and on the other lines too if the Margin cell is empty). Press **Calculate Cost & Price**.
2. Expected: all 4 lines **Status = priced** (OK), with Cost / Landed cost / Price / Margin % filled. No message saying "API6 is in Recorded mode".
3. Record: per line — quantity, landed cost, price, margin %, status. Screenshot the grid.
   - If a line is MISSING: copy the reason from the line details (ⓘ → calculation / "Request sent to API6"), then continue only with the priced lines.

## TC3 — Write Back (create)
1. Press **Write Back to C4C**, confirm the dialog.
2. Expected: a success message such as "4 lines written back to C4C … (4 created)". **No gateway timeout.** The item numbers in the grid stay 10/20/30/40 (or the message names any renumbering — copy it).
3. Open **Timings**, copy the text. Record the total time of `writeBackToC4C` and whether the write is **one `POST $batch`**.
4. Record: the success/error message **verbatim**, incl. any warning text (e.g. about the write user or about item numbers).

## TC4 — Verify in C4C (the Products tab)
Save/refresh the quote in C4C, open the **Products** tab. Expected, for each of the 4 items:
- exactly **4 items** (no duplicates), Item IDs **10, 20, 30, 40**
- Product, Quantity, UoM as in the app; Origin of Data and Warehouse as in the app
- Items 20/30/40: **Price break** flag set and **Alternative to** item = 10
- **Item type** = AGN (Product)
- Cost, Price and Margin % match what the app showed (within rounding); cost/price per **100** pieces if the app unit is 100
- Description / explanation texts filled (e.g. the cost description starts with the unit cost and ends with `[config …, <user> <date>]`) — open an item's details if needed
- Additional Cost = **0** on the written items
- In **Change History**: the new items were changed by **Technical User (_C4C_DEV_ODA)**
Record PASS/FAIL per bullet; screenshot the Products tab and one item's detail.

## TC5 — Reload from C4C
1. In the app press **Reload from C4C** (the small reload icon in the items toolbar).
2. Expected: the same 4 lines come back, each marked **Saved**, with cost / price / margin % / unit filled from C4C, in the right order with the same Alt./Brk values. No duplicates.
3. Record: the rows; the `fetchC4cObject` Timings block.

## TC6 — Write Back again (update, not create)
1. Without changing anything, press **Calculate**, then **Write Back** again.
2. Expected: success message with **0 created** (the items are updated); in C4C still exactly **4 items**.
3. Record: message verbatim; Timings (`writeBackToC4C` — time, and one `POST $batch`); item count in C4C.

## TC7 — Change and write again
1. Change the quantity of line 10 from `1` to `2`; the line should turn **Outdated**. Press **Calculate**, then **Write Back**.
2. Expected: only a quantity/price update, still 4 items; in C4C item 10 shows quantity 2 and the new price.
3. Record: before/after values; message; timing.

## TC8 — TSS item ID and item type on a new line
1. Add one more item `OR1600810-V9005`, qty `5`. Open its line details (ⓘ) and set **TSS item ID** = `COWORK-TEST-1`. Calculate (margin 30), Write Back.
2. Expected: item 50 is created; in C4C its **TSS Custom Item ID** (field `ItemID_KUT`) = `COWORK-TEST-1`, item type AGN. Existing items 10–40 unchanged.
3. Record: PASS/FAIL, message, what C4C shows.

## TC9 — Opportunity (cost only)
1. Open the test opportunity → the app tab (or open the app with `objectType=OPPORTUNITY&objectId=<TEST_OPPORTUNITY_ID>` if there is no tab).
2. Expected: the button reads **Calculate Cost** (no price/margin columns). Add `ORAR00125-N7H07` qty `1` and `OR1600810-V9005` qty `5` (no quantity breaks). Calculate Cost. Write Back.
3. Expected in C4C (opportunity → Products): 2 items with product, quantity, UoM, **cost** (and cost unit 100); **no price or margin**.
4. Record: message verbatim; Timings; what C4C shows; screenshot.

## TC10 — Clean up (only if the owner says so)
Delete the items you created from the test quote/opportunity in C4C, and record that you did.

---

## What to report back (use exactly this format)
1. A table: **TC | PASS / FAIL / BLOCKED | one-line result**.
2. For every FAIL or surprise: the **verbatim message**, the **Timings text**, and a screenshot.
3. The **Timings text** for TC3, TC5, TC6, TC7 (copied as text).
4. Anything odd you noticed even if it passed (slow steps, wrong order, wrong numbers, warnings).
5. Do **not** try to fix or work around problems — just report.

## Known limits (not failures)
- Kits (ZKIT/ZCOM) are not written back.
- An opportunity item records no calculation text and no price/margin (that entity has none).
- If the first write after a deploy is slow because the app was cold, run TC6 and compare.
