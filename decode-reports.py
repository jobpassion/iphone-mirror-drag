# Created by jeffery on 2026/11/26.
"""Decode captured reports against the actual UniversalHID descriptor fragment."""
import collections
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent


def records(name):
    for line in (ROOT / 'evidence' / name).read_text().splitlines():
        try:
            yield json.loads(line).get('payload', {})
        except (ValueError, AttributeError):
            continue


def unhex(dump):
    return bytes.fromhex(' '.join(line.split('  ')[1] for line in dump.splitlines()))


def fields(data):
    state = {'page': 0, 'size': 0, 'count': 0, 'id': 0, 'minimum': 0, 'maximum': 0}
    stack, usages, offsets, result = [], [], collections.defaultdict(int), []
    index = 0
    while index < len(data):
        prefix = data[index]
        index += 1
        if prefix == 0xfe:
            size = data[index]
            index += size + 2
            continue
        size = (0, 1, 2, 4)[prefix & 3]
        value = int.from_bytes(data[index:index + size], 'little')
        signed = int.from_bytes(data[index:index + size], 'little', signed=True)
        index += size
        kind, tag = (prefix >> 2) & 3, prefix >> 4
        if kind == 1:
            names = {0: 'page', 1: 'minimum', 2: 'maximum', 7: 'size', 8: 'id', 9: 'count'}
            if tag in names:
                state[names[tag]] = signed if tag == 1 or (tag == 2 and state['minimum'] < 0) else value
            elif tag == 10:
                stack.append(state.copy())
            elif tag == 11:
                state = stack.pop()
        elif kind == 2 and tag == 0:
            usages.append(value)
        elif kind == 0:
            if tag == 8:
                for item in range(state['count']):
                    usage = usages[min(item, len(usages) - 1)] if usages else None
                    result.append({**state, 'usage': usage, 'offset': offsets[state['id']], 'flags': value})
                    offsets[state['id']] += state['size']
            usages = []
    return result, offsets


descriptor = [r for r in records('report-audit.log') if r.get('kind') == 'descriptor-bytes'][-1]
schema, bits = fields(unhex(descriptor['bytes']))
schema = [field for field in schema if field['id'] == 9]
capture = sys.argv[1] if len(sys.argv) > 1 else 'attach-observe.log'
reports = [unhex(r['bytes']) for r in records(capture) if r.get('kind') == 'report-payload']
violations, samples = [], []
for number, report in enumerate(reports):
    if len(report) != (bits[9] + 7) // 8 + 1 or report[0] != 9:
        violations.append({'report': number, 'length': len(report), 'id': report[0]})
        continue
    packed = int.from_bytes(report[1:], 'little')
    decoded = []
    for field in schema:
        value = (packed >> field['offset']) & ((1 << field['size']) - 1)
        if field['minimum'] < 0 and value & (1 << (field['size'] - 1)):
            value -= 1 << field['size']
        decoded.append({**field, 'value': value})
        if not field['flags'] & 1 and not field['minimum'] <= value <= field['maximum']:
            violations.append({'report': number, 'field': field, 'value': value})
    if number < 4 or number == len(reports) - 1:
        samples.append({'report': number, 'headerAndFirstContact': decoded[:8]})

print(json.dumps({'descriptorLength': descriptor.get('end', descriptor.get('length')),
                  'capture': capture,
                  'reportID': 9, 'payloadBits': bits[9], 'expectedBytesWithID': (bits[9] + 7) // 8 + 1,
                  'reportsChecked': len(reports), 'violations': violations, 'samples': samples,
                  'limit': 'Descriptor fragment and local report captures only; no remote acceptance proof.'},
                 ensure_ascii=False, indent=2))
