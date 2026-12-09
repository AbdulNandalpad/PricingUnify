#!/usr/bin/env python3
"""Build the AEROSPACE region configuration from the aerospace business's quote workbook (.xlsx).

Usage: python3 scripts/build-aerospace-config.py <workbook.xlsx> <out-dir> [--charge-currency GBP] [--valid-from YYYY-MM-DD] [--version 2026.12.1]

Writes <out-dir>/region-config.json (an array with one document). Point <out-dir> at the PRIVATE config folder
(`config-private/`, git-ignored, or TSS_CONFIG_DIR_PRIVATE): the workbook is confidential, so NO number from it is kept in this
script or committed to the repository — every value (SCM, packaging, carriage, pick, supplier terms) is read from the workbook here.

What the workbook does, and where it lands in the region configuration (see CLAUDE.md, Decision Log 2026-12-04):
  converted cost = MAX(cost, supplier MOV / qty) x FX     -> exceptions.costMinimum (minRef mov) + fx (convert at base to the price currency)
  SCM on the converted cost                                -> common MARKUP step (rules table, markup %)
  freight & duty (one % per supplier) on the converted cost -> exceptions.steps SUPPLIER_FREIGHT_DUTY (rateRef freightDuty, from supplierTerms)
  margin per customer                                      -> typed per line (customer margin table is NOT built)
  packaging, carriage (by incoterm) - after margin         -> exceptions.steps ADDER / PER_LINE flagged afterMargin; pick -> the common PICK_CHARGE (afterMargin)
  minimum line value per supplier and currency (price)     -> exceptions.constraints MLV (FLOOR, PRICE mode, on SELL_PRICE)
  lead time = supplier + tooling + per-supplier buffer     -> exceptions.leadTime
  tooling / NRC line (item type ZTOL)                      -> exceptions.marginRules 25 %, no packaging/carriage/pick, +1 week
ASSUMPTION: the workbook's packaging and carriage amounts carry no currency (the pick is 30 EUR). They are declared in --charge-currency
(default GBP, the workbook being UK-based) and converted to the quote currency, which the workbook itself does not do for them.
"""
import argparse, datetime, json, re, sys, zipfile
import xml.etree.ElementTree as ET
from decimal import Decimal

M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

def load(path):
    z = zipfile.ZipFile(path)
    ss = [''.join(t.text or '' for t in si.iter('{%s}t' % M)) for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('{%s}si' % M)]
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    rels = {r.get('Id'): r.get('Target') for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
    sheets = {}
    for sh in wb.find('{%s}sheets' % M):
        target = 'xl/' + rels[sh.get('{%s}id' % R)].lstrip('/').replace('xl/', '')
        cells = {}
        for c in ET.fromstring(z.read(target)).iter('{%s}c' % M):
            f, v = c.find('{%s}f' % M), c.find('{%s}v' % M)
            val = None if v is None else (ss[int(v.text)] if c.get('t') == 's' else v.text)
            cells[c.get('r')] = (f.text if f is not None else None, val)
        sheets[sh.get('name').replace('&amp;', '&')] = cells
    return sheets

def need(sheets, name):
    if name not in sheets: sys.exit(f'The workbook has no sheet "{name}" - is this the aerospace quote workbook?')
    return sheets[name]

def dec(v, places='0.0000001'):
    return format(Decimal(str(v)).quantize(Decimal(places)).normalize(), 'f')

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('workbook'); ap.add_argument('out')
    ap.add_argument('--charge-currency', default='GBP')
    ap.add_argument('--valid-from', default=datetime.date.today().isoformat())
    ap.add_argument('--version', default='2026.12.1')  # a NEW version number replaces an older one already deployed
    ap.add_argument('--europe-config', default='config/region-config.json', help='where the shared Additional Cost map is copied from')
    a = ap.parse_args()
    sheets = load(a.workbook)
    calc = need(sheets, 'AHE Calcs (Multi Source)')
    sup = need(sheets, 'Ref List - Suppliers')
    cur = need(sheets, 'Ref List - Currency')

    scm = dec(calc['O5'][1])
    packaging = re.search(r'"YES","([\d.]+)"', calc['U5'][0] or '')
    carriage = dict(re.findall(r'\$E\$3="(\w+)","([\d.]+)"', calc['V5'][0] or ''))
    if not packaging or not carriage: sys.exit('Could not read the packaging / carriage amounts from AHE Calcs (Multi Source) U5 / V5.')
    carriage_terms = sorted(k for k, v in carriage.items() if Decimal(v) > 0)
    carriage_amount = next(v for v in carriage.values() if Decimal(v) > 0)
    pick = cur['D4'][1]
    if cur.get('C4', (None, ''))[1] != 'EUR': sys.exit('Expected the fixed pick value on the EUR row of Ref List - Currency (D4).')

    currencies = {c: sup[f'{col}2'][1] for c, col in (('mlv_1', 'D'), ('mlv_2', 'E'), ('mlv_3', 'F'))}
    mlv_ccy = [currencies['mlv_1'], currencies['mlv_2'], currencies['mlv_3']]
    rows, alias_count = [], {}
    r = 3
    while f'A{r}' in sup and sup[f'A{r}'][1]:
        name = sup[f'A{r}'][1].strip()
        g = lambda col: (sup.get(f'{col}{r}') or (None, None))[1]
        base, _, nums = name.partition(' - ')
        aliases = [base.strip()] + [n.strip() for n in nums.split('/') if n.strip()]
        for al in set(aliases): alias_count[al.lower()] = alias_count.get(al.lower(), 0) + 1
        terms = {'mov': dec(g('B'), '0.01'), 'currency': g('C'), 'freightDuty': dec(g('G')), 'leadBuffer': dec(g('H'), '0.01'),
                 'mlv': {c: dec(g(col), '0.01') for c, col in zip(mlv_ccy, 'DEF')}}
        rows.append({'supplier': name, 'aliases': aliases, 'terms': terms})
        r += 1
    for row in rows:   # an alias that two suppliers share (e.g. a plant number) would be ambiguous: drop it
        row['aliases'] = [al for al in dict.fromkeys(row['aliases']) if alias_count[al.lower()] == 1 and al.lower() != row['supplier'].lower()]
        if not row['aliases']: del row['aliases']

    try:
        europe = [d for d in json.load(open(a.europe_config)) if d['region'] == 'EUROPE'][-1]
        add_cost_map = europe['additionalCostMap']
    except Exception as e:
        sys.exit(f'Could not copy the Additional Cost map from {a.europe_config}: {e}')

    prov = {'source': 'IMPORTED', 'authoredBy': 'aerospace-workbook', 'authoredAt': datetime.datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%SZ')}
    not_tooling = "item.itemType !== 'ZTOL'"
    scm_pct = dec(Decimal(scm) * 100, '0.00001')
    step = lambda id_, type_, **kw: {'id': id_, 'type': type_, **kw, 'provenance': prov}
    flags_off = {'freight': False, 'duty': False, 'tariff': False}
    doc = {
        'region': 'AEROSPACE', 'salesOrg': '*', 'version': a.version, 'status': 'ACTIVE', 'validFrom': a.valid_from, 'validTo': None, 'supersedes': None,
        'rounding': {'mode': 'HALF_UP', 'decimalPlaces': 2},
        'resolution': [],
        'fx': {'targetItemField': 'priceCurrency', 'convertAt': 'BASE'},
        'additionalCostMap': add_cost_map,
        # The SAME structure as every other region: the common charge steps, each switched on or off by the rules table.
        'buildUp': [
            step('BASE_COST', 'BASE'),
            step('MARKUP', 'FACTOR', basis=['BASE_COST'], when='item.includeMarkup !== false', ruleField='markupPct'),
            step('FREIGHT_DUTY', 'FACTOR', basis=['BASE_COST'], composite=True, allocatable=False, when='item.includeLandedCost !== false', ruleField='landedCostPct'),
            step('FREIGHT', 'FACTOR', basis=['BASE_COST'], when=['item.includeLandedCost !== false', 'rule.freight === true'], rateRef='freight'),
            step('DUTY', 'FACTOR', basis=['BASE_COST'], when=['item.includeLandedCost !== false', 'rule.duty === true'], rateRef='duty'),
            step('TARIFF', 'FACTOR', basis=['BASE_COST'], when=['item.includeLandedCost !== false', 'item.includeTariff !== false', 'rule.tariff === true'], rateRef='tariff'),
            step('ANTICIPATED_COST_INCREASE', 'FACTOR', basis=['BASE_COST', 'MARKUP'], when='item.includeMarkup !== false', ruleField='extraFactorPct'),
            step('PICK_CHARGE', 'PER_LINE', amount=pick, currency='EUR', afterMargin=True, timesItemField='picks', timesDefault='1',
                 when=['item.includePick !== false', 'rule.pick === true']),
        ],
        'ruleTable': {'rows': [
            {'no': 1, 'description': 'Tooling / NRC lines (item type ZTOL): no pick', 'when': {'itemType': 'ZTOL'},
             'result': {'markupPct': scm_pct, 'pick': False, **flags_off}, 'provenance': prov},
            {'no': 2, 'description': 'Every other aerospace line', 'when': {},
             'result': {'markupPct': scm_pct, 'pick': True, **flags_off}, 'provenance': prov},
        ]},
        # Only what aerospace alone needs: its own supplier terms, a minimum order value on the cost, a quoted lead time, a fixed
        # price unit, a tooling margin, a minimum line value, and the charges added after the margin.
        'exceptions': {
            'fixedPriceUnit': 1,
            'costMinimum': {'minRef': 'mov'},
            'marginRules': [{'id': 'NRC_TOOLING', 'when': "item.itemType === 'ZTOL'", 'marginPct': '25', 'provenance': prov}],
            'leadTime': {'baseField': 'leadTimeWeeks', 'roundUp': True, 'addWeeks': [
                {'label': 'Tooling lead time', 'itemField': 'toolingLeadTimeWeeks'},
                {'label': 'Buffer', 'weeksRef': 'leadBuffer', 'when': not_tooling},
                {'label': 'NRC buffer', 'weeks': '1', 'when': "item.itemType === 'ZTOL'"}]},
            'steps': [
                step('SUPPLIER_FREIGHT_DUTY', 'FACTOR', basis=['BASE_COST'], rateRef='freightDuty', when='item.includeLandedCost !== false'),
                step('PACKAGING', 'ADDER', amount=packaging.group(1), currency=a.charge_currency, afterMargin=True,
                     when=[not_tooling, 'item.individualPackaging !== false']),
                step('CARRIAGE', 'PER_LINE', amount=carriage_amount, currency=a.charge_currency, afterMargin=True,
                     when=[not_tooling, 'item.incoterm in ' + ','.join(carriage_terms + ['DPU'] if 'DPU' not in carriage_terms else carriage_terms)]),
            ],
            'constraints': [{'id': 'MLV', 'type': 'CONSTRAINT', 'kind': 'FLOOR', 'mode': 'PRICE', 'on': 'SELL_PRICE', 'minRef': 'mlv', 'provenance': prov}],
            'supplierTerms': rows,
        },
        'provenance': prov,
    }
    import os
    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, 'region-config.json')
    json.dump([doc], open(out, 'w'), indent=2, ensure_ascii=False)
    print(f'wrote {out}: {len(rows)} suppliers; SCM {scm}; carriage {carriage_amount} {a.charge_currency} for {",".join(carriage_terms)}; pick {pick} EUR; packaging {packaging.group(1)} {a.charge_currency}')

if __name__ == '__main__':
    main()
