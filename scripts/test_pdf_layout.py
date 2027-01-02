"""Layout checks shared by the documents an approver reads."""
import os
import tempfile
import unittest
from decimal import Decimal

import pdfplumber
from pypdf import PdfReader
from pypdf.generic import ContentStream
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, Table

from generate_expense_pdfs import build_reimbursement_story
from generate_workflow_document_pdf import build_document_story
from pdf_common import build_doc, file_names
from substitute_receipt_pdf import build_substitute_receipt_story

FOOTER_Y = 9 * mm
LINE = {"date": "2026-11-01", "description": "กระดาษ", "quantity": "1", "unitCost": "100", "lineTotal": "100.00", "amountBeforeVat": "100", "vatAmount": "7"}


def expense(*categories):
    return {"requestNo": "EXP-2026-11-0001", "expenseLines": [{**LINE, "category": c} for c in categories]}


def receipt(receipt_type):
    return {"receiptNo": "SR-2026-11-0001", "receiptDate": "2026-11-01", "receiptType": receipt_type, "lines": [LINE], "totals": {"totalAmount": "100.00"}}


def workflow_document(kind):
    return {"documentKind": kind, "documentNo": "DOC-2026-11-0001", "documentDate": "2026-11-01", "lines": [LINE], "totals": {"grossAmount": "100.00"}}


def documents():
    yield "expense", expense(""), build_reimbursement_story
    yield "expense with category", expense("ค่าบริการ"), build_reimbursement_story
    yield "stock receipt", receipt("stock_purchase"), build_substitute_receipt_story
    yield "general receipt", receipt("general_expense"), build_substitute_receipt_story
    for kind in ("payment_voucher", "cash_spend_declaration", "payee_acknowledgement"):
        yield kind, workflow_document(kind), build_document_story


def text_draws(path):
    """(y, render mode) of every text drawn on the first page."""
    reader = PdfReader(path)
    mode, stack, y, draws = 0, [], 0, []
    for operands, operator in ContentStream(reader.pages[0].get_contents(), reader).operations:
        if operator == b"q":
            stack.append(mode)
        elif operator == b"Q":
            mode = stack.pop()
        elif operator == b"Tr":
            mode = int(operands[0])
        elif operator == b"Tm":
            y = Decimal(operands[5])
        elif operator in (b"Tj", b"TJ"):
            draws.append((float(y), mode))
    return draws


class PdfLayoutTests(unittest.TestCase):
    def test_document_and_page_numbers_in_the_footer_are_visible(self):
        for name, payload, build_story in documents():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                path = os.path.join(tmp, "document.pdf")
                build_doc(path, name, payload, build_story(payload))
                draws = text_draws(path)
                footer = [mode for y, mode in draws if abs(y - FOOTER_Y) < 0.1]
                self.assertEqual(footer, [0] * len(footer))
                self.assertGreaterEqual(len(footer), 2)
                self.assertIn(3, [mode for _, mode in draws], "the search layer stays hidden")

    def test_item_number_heading_fits_on_one_line(self):
        for name, payload, build_story in documents():
            with self.subTest(name):
                tables = [t for t in build_story(payload) if isinstance(t, Table)
                          and isinstance(t._cellvalues[0][0], Paragraph) and t._cellvalues[0][0].text == "ลำดับ"]
                self.assertEqual(len(tables), 1)
                table = tables[0]
                style = table._cellStyles[0][0]
                heading = table._cellvalues[0][0]
                heading.wrap(table._argW[0] - style.leftPadding - style.rightPadding, 1000)
                self.assertEqual(len(heading.blPara.lines), 1)
                self.assertAlmostEqual(sum(table._argW), 182 * mm, places=3)

    def test_a_long_set_starts_on_the_first_page_and_lists_every_bill(self):
        count = 30
        payload = {**expense(), "requestTitle": "งวด ก.ย. 2026", "accountingMonth": "2026-09", "expenseSet": {"categoryTotals": [
            {"category": "ค่าส่ง/ขนส่ง", "billCount": count, "amount": "3210.00"}]}}
        payload["expenseLines"] = [{
            "date": f"2026-09-{i:02}", "category": "ค่าส่ง/ขนส่ง", "purpose": "ส่งของ", "vendor": "Lalamove", "billNo": f"BILL-{i:02}",
            "paidAmount": "107.00", "note": "", "attachmentNos": [f"A1-{i:03}", f"A3-{i:03}"]} for i in range(1, count + 1)]
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "set.pdf")
            build_doc(path, "ใบเบิกจ่าย", payload, build_reimbursement_story(payload))
            pages = [page.extract_text() for page in PdfReader(path).pages]
        self.assertIn("BILL-01", pages[0])
        for i in range(1, count + 1):
            self.assertIn(f"BILL-{i:02}", "".join(pages))
            self.assertIn(f"A3-{i:03}", "".join(pages))
        self.assertIn("3,210.00", pages[-1])

    def test_many_file_names_stay_within_one_table_row(self):
        names = [f"A1_receipt_{i:03}.png" for i in range(1, 91)]
        self.assertEqual(file_names(names[:20]), ", ".join(names[:20]))
        self.assertIn("และอีก 70 ไฟล์", file_names(names))
        self.assertNotIn(names[20], file_names(names))

    def test_category_column_needs_a_real_category(self):
        def rendered(payload):
            with tempfile.TemporaryDirectory() as tmp:
                path = os.path.join(tmp, "expense.pdf")
                build_doc(path, "ใบเบิกจ่าย", payload, build_reimbursement_story(payload))
                with pdfplumber.open(path) as pdf:
                    return "\n".join(page.extract_text() or "" for page in pdf.pages)

        self.assertNotIn("หมวด", rendered(expense("", None)))
        mixed = rendered(expense("ค่าบริการ", ""))
        self.assertIn("หมวด", mixed)
        self.assertIn("ค่าบริการ", mixed)


if __name__ == "__main__":
    unittest.main()
