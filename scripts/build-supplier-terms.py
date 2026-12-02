#!/usr/bin/env python3
"""Build config/supplier-config.json from the SAP freight/duty sheet (placeholder rates until API6 serves live ones).
Usage: python3 scripts/build-supplier-terms.py <LandedCost_freight.xlsx>
Sheet columns: ORIGIN_OF_DATA_ID, SUPPLIER_MAIN_CDE, BU_NBR, FREIGHT_COST_PCT, DUTY_COST_PCT (fractions: 0.0107 = 1.07 %).
"""
import json, sys, datetime
from decimal import Decimal
import openpyxl

WAREHOUSES = ['1020']          # BU_NBR 'L1' is not a warehouse code; rates are applied to these SAP warehouses
VERSION = '2026-12-02-sap-placeholder'
VALID_FROM = '2026-12-02'

ws = openpyxl.load_workbook(sys.argv[1], data_only=True).active
rows = list(ws.iter_rows(values_only=True))[1:]
dec = lambda v: '0' if v is None else format(Decimal(str(v)).normalize(), 'f')   # blank duty/freight -> 0 (no charge on file)
docs, seen = [], set()
for ood, sup, bu, fr, du, *_ in rows:
    sup = str(sup).strip()
    if sup in seen: raise SystemExit(f'duplicate supplier {sup}')
    seen.add(sup)
    docs.append({
        'supplier': sup, 'version': VERSION, 'status': 'ACTIVE', 'validFrom': VALID_FROM, 'validTo': None,
        'originOfData': (ood or 'SAP').strip(),
        'warehouses': {w: {'freight': dec(fr), 'duty': dec(du)} for w in WAREHOUSES},
        'provenance': {'source': 'IMPORTED', 'authoredBy': 'LandedCost_freight.xlsx (placeholder)', 'authoredAt': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')},
    })
json.dump(docs, open('config/supplier-config.json', 'w'), indent=1)
print(len(docs), 'suppliers written')
