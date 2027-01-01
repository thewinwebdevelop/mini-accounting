"""Printed names, positions and dates, and the later documents of a monthly set."""
import os
import tempfile
import unittest

from pypdf import PdfReader

from generate_expense_pdfs import build_reimbursement_story
from generate_workflow_document_pdf import build_document_pdf
from pdf_common import build_doc
from substitute_receipt_pdf import build_substitute_receipt_story

SIGNERS = {"reviewer": {"name": "ผู้ตรวจ ตัวอย่าง", "position": "นักบัญชี", "reviewedAt": "2027-02-01T03:00:00.000Z"}}
PAYER = {"payer": {"name": "ผู้จ่าย ตัวอย่าง", "position": "การเงิน"}}
COMMON = {
    "requesterName": "ผู้เบิก ตัวอย่าง", "requesterRole": "กรรมการ", "status": "approved",
    "submittedAt": "2027-01-31T18:30:00.000Z",  # 1 February in Thailand
    "approvedAt": "2027-02-02T02:00:00.000Z", "approverSnapshot": {"name": "ผู้อนุมัติ ตัวอย่าง", "position": "กรรมการผู้จัดการ"},
}


def bills(count):
    return [{"billId": str(i), "date": f"2027-01-{i:02}", "vendor": f"คนขับ {i:02}", "purpose": "ส่งของ", "billNo": f"BILL-{i:02}",
             "paidAmount": "100.00", "note": f"เที่ยว {i:02}", "attachmentNos": [f"A3-{i:03}"]} for i in range(1, count + 1)]


def set_ref(count=3):
    return {"refId": "EXP20270101", "requestNo": "EXP-2027-01-0001", "requesterName": "ผู้เบิก ตัวอย่าง",
            "businessPurpose": "ค่าส่งประจำเดือน", "amount": f"{count * 100}.00", "bills": bills(count)}


def pages(build):
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "document.pdf")
        build(path)
        return [page.extract_text() for page in PdfReader(path).pages]


def visible_pages(build):
    """Without the search layer, which repeats the whole document at the edge of every page."""
    def visible(page):
        found = []
        page.extract_text(visitor_text=lambda value, cm, tm, *_: tm[4] * cm[0] + cm[4] > 10 and found.append(value))
        return "".join(found)
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "document.pdf")
        build(path)
        return [visible(page) for page in PdfReader(path).pages]


def story_text(build_story, payload):
    return "\n".join(pages(lambda path: build_doc(path, "เอกสาร", payload, build_story(payload))))


def document_text(payload):
    return "\n".join(pages(lambda path: build_document_pdf(payload, path)))


def blank_dates(result):
    """The shaped text is followed by a hidden layer for searching, so all text is there twice."""
    return result.count("วันที่ ....") / 2


class SignerPdfTests(unittest.TestCase):
    def request(self, **more):
        return {**COMMON, "signers": SIGNERS, "expenseLines": [], "totals": {"netPayment": "300.00"}, **more}

    def voucher(self, **more):
        return {**COMMON, "documentKind": "payment_voucher", "payeeName": "ผู้เบิก ตัวอย่าง", "signers": PAYER,
                "lines": [], "totals": {"netPayment": "300.00"}, **more}

    def test_request_prints_who_signs_and_when_without_a_payer(self):
        result = story_text(build_reimbursement_story, self.request())
        for value in ["ผู้เบิก ตัวอย่าง", "ตำแหน่ง: กรรมการ", "ผู้ตรวจ ตัวอย่าง", "ตำแหน่ง: นักบัญชี", "ผู้อนุมัติ ตัวอย่าง",
                      "วันที่ 2027-02-01", "วันที่ 2027-02-02"]:
            self.assertIn(value, result)
        self.assertNotIn("ลงชื่อผู้จ่ายเงิน", result)
        self.assertNotIn("2027-01-31", result, "dates are days in Thailand")
        self.assertNotIn("วันที่ ....", result)

    def test_review_that_was_not_pressed_leaves_a_blank_date(self):
        reviewer = {name: value for name, value in SIGNERS["reviewer"].items() if name != "reviewedAt"}
        result = story_text(build_reimbursement_story, self.request(signers={"reviewer": reviewer}))
        self.assertIn("ผู้ตรวจ ตัวอย่าง", result)
        self.assertEqual(blank_dates(result), 1)

    def test_nothing_is_made_up_when_nobody_is_configured(self):
        result = story_text(build_reimbursement_story, self.request(signers={}, requesterRole="", approvedAt="", approverSnapshot=None))
        self.assertEqual(blank_dates(result), 2)
        self.assertIn("ตำแหน่ง....", result)

    def test_document_sent_before_this_change_keeps_its_layout(self):
        old = self.request()
        del old["signers"]
        result = story_text(build_reimbursement_story, old)
        self.assertIn("ลงชื่อผู้จ่ายเงิน", result)
        self.assertNotIn("วันที่ 2027-02-02", result)
        old_voucher = self.voucher()
        del old_voucher["signers"]
        self.assertNotIn("ลงชื่อผู้จ่ายเงิน", document_text(old_voucher))

    def test_request_prints_the_account_with_its_last_digits_only(self):
        account = {"bankName": "ธนาคารตัวอย่าง", "accountName": "ผู้เบิก ตัวอย่าง", "accountNo": "0000001234", "last4": "1234"}
        result = story_text(build_reimbursement_story, self.request(requesterAccount=account, expenseSet={"refId": "EXP20270101", "categoryTotals": []}))
        self.assertIn("ธนาคารตัวอย่าง", result)
        self.assertIn("ลงท้าย 1234", result)
        self.assertIn("EXP20270101", result)
        self.assertNotIn("0000001234", result)

    def test_voucher_payer_signs_on_the_date_of_the_slip(self):
        account = {"bankName": "ธนาคารตัวอย่าง", "accountName": "ผู้เบิก ตัวอย่าง", "last4": "1234"}
        voucher = self.voucher(setRef=set_ref(), payeeAccount=account, paymentDate="2027-02-02")
        waiting = document_text(voucher)
        self.assertIn("ลงชื่อผู้จ่ายเงิน", waiting)
        self.assertIn("ผู้จ่าย ตัวอย่าง", waiting)
        self.assertEqual(blank_dates(waiting), 1, "not transferred yet")
        for value in ["EXP20270101", "EXP-2027-01-0001", "ค่าส่งประจำเดือน", "ลงท้าย 1234"]:
            self.assertIn(value, waiting)
        paid = document_text({**voucher, "transferProof": {"date": "2027-02-04", "reference": "REF1"}})
        self.assertIn("วันที่ 2027-02-02", paid)
        self.assertIn("วันที่ 2027-02-04", paid)
        self.assertNotIn("วันที่ ....", paid)

    def test_payee_and_goods_receiver_sign_on_the_day_they_received(self):
        payee = document_text({**COMMON, "documentKind": "payee_acknowledgement", "payeeName": "ผู้รับ ตัวอย่าง", "signers": {},
                               "receivedDate": "2027-02-05", "lines": [], "totals": {}})
        self.assertIn("ลงชื่อผู้รับเงิน", payee)
        self.assertIn("วันที่ 2027-02-05", payee)
        goods = document_text({**COMMON, "documentKind": "goods_receipt", "signers": {}, "receiverName": "ผู้รับของ ตัวอย่าง",
                               "receiverPosition": "คลังสินค้า", "receivedDate": "2027-02-06", "lines": [], "totals": {}})
        for value in ["ลงชื่อผู้รับสินค้า", "ผู้รับของ ตัวอย่าง", "ตำแหน่ง: คลังสินค้า", "วันที่ 2027-02-06", "ตำแหน่ง: กรรมการ"]:
            self.assertIn(value, goods)

    def test_certificates_list_every_bill_with_its_payee_date_and_evidence(self):
        ref = set_ref(30)
        common = {**COMMON, "signers": {}, "setRef": ref, "receiptDate": "2027-01-31", "lines": [], "totals": {}}
        for name, build in {
            "substitute": lambda path: build_doc(path, "ใบรับรอง", common, build_substitute_receipt_story(common)),
            "cash": lambda path: build_document_pdf({**common, "documentKind": "cash_spend_declaration"}, path),
        }.items():
            with self.subTest(name):
                shown = pages(build)
                result = "\n".join(shown)
                self.assertIn("BILL-01", shown[0])
                for bill in ref["bills"]:
                    for value in [bill["billNo"], bill["date"], bill["vendor"], bill["note"], bill["attachmentNos"][0]]:
                        self.assertIn(value, result)
                for value in ["EXP-2027-01-0001", "EXP20270101", "ค่าส่งประจำเดือน", "3,000.00", "วันที่ 2027-02-01"]:
                    self.assertIn(value, result)
                self.assertRegex(result, r"2027-01-01\s+ถึง(วันที่)?\s*2027-01-30")

    def test_signatures_and_headings_never_stand_alone_on_a_page(self):
        for count in range(1, 40):
            ref = set_ref(count)
            common = {**COMMON, "signers": {}, "setRef": ref, "receiptDate": "2027-01-31", "lines": [], "totals": {}}
            lines = [{"description": f"สินค้า {n}", "quantity": "1", "unitCost": "100", "lineTotal": "100", "amountBeforeVat": "100", "vatAmount": "0"} for n in range(count)]
            for name, build, before in [
                ("substitute", lambda path: build_doc(path, "ใบรับรอง", common, build_substitute_receipt_story(common)), "ขอรับรองว่า"),
                ("cash", lambda path: build_document_pdf({**common, "documentKind": "cash_spend_declaration"}, path), "รวมทั้งสิ้น"),
                ("voucher", lambda path: build_document_pdf(self.voucher(setRef=ref, lines=lines), path), "ยอดสุทธิ"),
                ("request", lambda path: build_doc(path, "ใบเบิกจ่าย", common, build_reimbursement_story({**common, "expenseSet": {"refId": "EXP20270101"}, "expenseLines": [
                    {"date": "2027-01-01", "billNo": f"BILL-{n + 1:02d}", "paidAmount": "100", "attachmentNos": ["A1-001"]} for n in range(count)]})), "ยอดจ่ายสุทธิ"),
            ]:
                with self.subTest(name, bills=count):
                    shown = visible_pages(build)
                    signed = [page for page in shown if "ลงชื่อ" in page]
                    self.assertEqual(len(signed), 1)
                    self.assertIn(before, signed[0])
                    self.assertRegex(next(page for page in shown if "รายการ" in page), r"(สินค้า 0|BILL-01)")


if __name__ == "__main__":
    unittest.main()
