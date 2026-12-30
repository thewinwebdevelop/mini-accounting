"""Extract only identity columns of the Sweet House sales_info export."""
from pathlib import Path
import json
import sys
import xml.etree.ElementTree as ET
import zipfile


def read_rows(path):
    # Shopee marks the frozen pane as bottom_left, which some Excel readers reject.
    with zipfile.ZipFile(path) as book:
        def xml(name):
            return ET.fromstring(book.read('xl/' + name + '.xml'))

        def text(cell):
            return ''.join(t.text or '' for t in cell.findall('.//{*}t'))

        strings = ([text(e) for e in xml('sharedStrings')]
                   if 'xl/sharedStrings.xml' in book.namelist() else [])

        def value(cell):
            raw = cell.findtext('{*}v', '')
            if cell.get('t') == 's':
                return strings[int(raw)]
            return text(cell) if cell.get('t') == 'inlineStr' else raw

        return [{c.get('r').rstrip('0123456789'): value(c) for c in r.findall('{*}c')}
                for r in xml('worksheets/sheet1').findall('.//{*}row')]


def extract(path):
    rows = read_rows(path)
    fields = ['product_id', 'product_name', 'variation_id', 'variation_name',
              'parent_sku', 'variation_sku']
    if (rows[1]['D'] != '6817250' or rows[1]['A'] != 'sales_info'
            or [rows[0][k] for k in 'ABCDEF'] != ['et_title_' + k for k in fields]):
        raise ValueError('Expected Sweet House Shopee sales export')
    variants = []
    for row in rows[6:]:
        if not row.get('A', '').isdigit():
            raise ValueError('Missing product ID')
        variants.append(dict(shop='sweethouse.cute', productId=row['A'], title=row['B'],
                             variationId=row.get('C',''), option=row.get('D',''),
                             parent=row.get('E',''), sku=row.get('F','')))
    return dict(source=Path(path).name, variants=variants)


if __name__ == '__main__':
    data = extract(sys.argv[1])
    Path(sys.argv[2]).write_text(json.dumps(data, ensure_ascii=False))
