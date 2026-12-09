# config/ — pricing rules as code

No database: the rules live in the repo and reach PROD through a deploy.

1. Change the rules in **QUA** (Admin screens). The change lives in memory until the service restarts.
2. Admin → **Export configuration** downloads the config as JSON.
3. Save each kind as `config/<kind>.json` (`region-config`, `supplier-config`, `region-route`, `party-config`,
   `connection-config`) — an array of documents, exactly as exported. Commit and deploy.
4. On boot the service applies these files (the code seeds NOTHING — no demo suppliers or customers either). A version that already exists is skipped; a new
   version takes over from its `validFrom`. An invalid document stops the boot with the file named.

`TSS_ENVIRONMENT=PROD` is read-only by default (`TSS_CONFIG_EDIT=true` overrides). The code seeds no suppliers or
customers: the supplier terms come from `config/supplier-config.json` (and `party-config.json` if ever needed). `connection-config` documents are stamped with the environment they were saved under
and apply only there. Set `TSS_CONFIG_DIR` to read another folder.

## What is in this folder today

| File | Content |
|---|---|
| `region-config.json` | EUROPE, CHINA, INDIA and AMERICAS (three effective-dated versions) — rules tables, rates, stock-class rules, default warehouses, Additional Cost map, order rules (MOLV), currency. **A region missing here cannot be priced; the service logs a loud warning at boot if the file is absent.** |
| `region-route.json` | Origin of Data (SAP, SMA, CN, IN) -> pricing region and legal entity |
| `connection-config.json` | the API6 cost sources (source name -> service type, endpoint path, Origin of Data). **Add a row here (or on the Connections tab) when API6 delivers the next endpoint** — see `docs/COST_SOURCES.md`. No URL, mode or credentials in it |
| `supplier-config.json` | the 158 SAP suppliers' freight/duty percentages (placeholders until live rates come from API6), built by `scripts/build-supplier-terms.py` |

The tests run against copies of `region-config.json` and `region-route.json` only (not the supplier file), so pinned prices do not depend on the placeholder rates.

## MOLV (minimum order line value) behaviour

Each MOLV rule is a `FLOOR` entry in a region's `constraints`:

- `mode` not set = **price mode**: the unit price is raised so the line reaches the minimum; quantity and cost stay.
- `"mode": "QUANTITY"` = the quantity is raised instead; the price stays.
- `"repriceAtNewQuantity": true` (quantity mode only) = the line is then priced **again** at the new quantity — new cost
  tier, pick spread over more pieces — and the minimum is checked again; repeats until the quantity stops changing
  (at most 3 passes). The trace carries `repricing`.
- `"on": "SELL_PRICE"` (quantity mode only) checks the selling price instead of the landed cost.

All of these can be edited in Administration → Region rules → "Minimum order value".


## Private config (not in git)

Some data must not be committed to the repository (the repository is public) — for example a business's confidential supplier terms.
Put the same kind of `<kind>.json` files in **`config-private/`** (git-ignored; or any folder named by `TSS_CONFIG_DIR_PRIVATE`). It is applied
after `config/` on every boot and a missing folder is fine. The AEROSPACE region is built this way:

    python3 scripts/build-aerospace-config.py <aerospace-workbook.xlsx> config-private

The script reads every number (SCM, packaging, carriage, pick, supplier terms) from the workbook; none of them is in the repository.
`config-private/` has to be present where the app runs (it is NOT in a git clone) — copy it next to `config/` before `mbt build`,
or set `TSS_CONFIG_DIR_PRIVATE`. Never commit it, and take care that an `mbt` build archive containing it is not shared.
