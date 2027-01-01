import os
import re
import tempfile
import unittest
from pathlib import Path
from pypdf import PdfReader

from generate_workflow_document_pdf import DOCUMENT_KIND_LABELS, build_document_pdf
from pdf_common import FONT, pdf_page_count, pdfmetrics, styles

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_LOGIC_PATH = REPO_ROOT / "forms" / "workflow.logic.js"


class WorkflowDocumentPdfTests(unittest.TestCase):
    def test_thai_text_styles_enable_complex_script_shaping(self):
        self.assertTrue(
            pdfmetrics.getFont(FONT).shapable,
            "the registered Thai font must have HarfBuzz shaping available",
        )
        for style_name in ["DocTitle", "DocBody", "DocSmall", "DocMoney"]:
            with self.subTest(style=style_name):
                self.assertEqual(
                    styles[style_name].shaping,
                    1,
                    f"{style_name} must enable HarfBuzz shaping for Thai combining marks",
                )

    def test_shaped_thai_pdf_keeps_original_text_searchable(self):
        extracted = self.pdf_text({
            "documentKind": "purchase_order",
            "title": "ใบสั่งซื้อ",
            "businessPurpose": "สั่งซื้อสินค้า",
            "lines": [{"description": "สินค้าไทย", "quantity": 1, "unitCost": "10.00", "lineTotal": "10.00"}],
            "totals": {"grossAmount": "10.00"},
        })
        self.assertIn("ใบสั่งซื้อ", extracted)
        self.assertIn("สั่งซื้อสินค้า", extracted)
        self.assertNotIn("\ue000", extracted)
        self.assertNotIn("\ue001", extracted)

    def pdf_text(self, payload):
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "document.pdf"
            build_document_pdf(payload, str(output_path))
            return "\n".join(page.extract_text() for page in PdfReader(output_path).pages)

    def test_legacy_prices_stay_unclassified(self):
        extracted = self.pdf_text({
            "documentKind": "cash_spend_declaration",
            "lines": [{"description": "Legacy", "quantity": 2, "unitCost": "50.00", "lineTotal": "100.00"}],
            "totals": {"grossAmount": "100.00"},
        })
        self.assertIn("ยังไม่ระบุ VAT", extracted)
        self.assertIn("50.00", extracted)
        self.assertIn("100.00", extracted)
        self.assertNotIn("VAT 0.00", extracted)
        self.assertNotIn("VAT 7%", extracted)

    def test_payment_voucher_line_does_not_show_unspecified_vat_label(self):
        extracted = self.pdf_text({
            "documentKind": "payment_voucher",
            "lines": [{"description": "ค่าขนส่ง", "quantity": 1, "unitCost": "120.00", "lineTotal": "120.00"}],
            "totals": {"grossAmount": "120.00"},
        })
        line_text = extracted.split("รายการ", 1)[-1].split("ยอดก่อน VAT", 1)[0]
        self.assertNotIn("ยังไม่ระบุ VAT", line_text)
        self.assertIn("ค่าขนส่ง", line_text)

    def test_stock_cost_voucher_includes_payee_acknowledgement(self):
        extracted = self.pdf_text({
            "documentKind": "payment_voucher",
            "stockCostSettlement": True,
            "payeeName": "ผู้ขายตัวอย่าง",
            "vendorSnapshot": {"taxId": "1234567890123", "address": "12 ถนนทดสอบ"},
            "paymentDate": "2026-11-02",
            "lines": [{"description": "ค่าสต๊อกเดิม", "quantity": 1, "unitCost": "800.00", "lineTotal": "800.00"}],
            "totals": {"grossAmount": "800.00", "netPayment": "800.00"},
        })
        for value in ["1234567890123", "12 ถนนทดสอบ", "2026-11-02", "ลงชื่อผู้รับเงิน", "ลงชื่อผู้อนุมัติ"]:
            with self.subTest(value=value):
                self.assertIn(value, extracted)

    def test_expense_vendor_heading_names_a_tax_invoice_only_when_there_is_one(self):
        payload = {
            "documentKind": "payment_voucher",
            "payeeName": "ผู้เบิก",
            "expenseVendorName": "คนขับตัวอย่าง",
            "evidenceFiles": {"reimbursementSlip": [{"storedName": "slip.pdf"}]},
            "lines": [{"description": "ค่าขนส่ง", "quantity": 1, "unitCost": "100.00", "lineTotal": "100.00"}],
            "totals": {"grossAmount": "100.00", "vatAmount": "0.00"},
        }
        extracted = self.pdf_text(payload)
        self.assertIn("ผู้ขาย/ผู้ให้บริการ", extracted)
        self.assertIn("คนขับตัวอย่าง", extracted)
        self.assertNotIn("ใบกำกับภาษี", extracted)
        for known in [{"expenseVendorTaxInvoice": True},
                      {"evidenceFiles": {"fullTaxInvoice": [{"storedName": "invoice.pdf"}]}}]:
            with self.subTest(known=known):
                extracted = self.pdf_text({**payload, **known})
                self.assertIn("ผู้ขายตามใบกำกับภาษี", extracted)
                self.assertNotIn("ผู้ขาย/ผู้ให้บริการ", extracted)

    def test_approver_prints_only_the_name_and_position_locked_at_approval(self):
        snapshot = {"userId": "account-7", "name": "สมชาย ทดสอบ", "position": "ผู้จัดการทดสอบ"}
        payload = {"documentKind": "payment_voucher", "requesterName": "ผู้จัดทำทดสอบ", "approvedBy": "LINE name",
                   "lines": [{"description": "x", "quantity": 1, "unitCost": "10.00", "lineTotal": "10.00"}], "totals": {"grossAmount": "10.00"}}
        named = self.pdf_text({**payload, "approverSnapshot": snapshot})
        self.assertIn("(สมชาย ทดสอบ)", named)
        self.assertIn("ตำแหน่ง: ผู้จัดการทดสอบ", named)
        blank = self.pdf_text(payload)
        self.assertNotIn("ตำแหน่ง:", blank)
        # The signature and date lines stay empty for a hand-written signature.
        date_line = "วันที่ ........../........../.........."
        self.assertIn(date_line, blank)
        self.assertEqual(named.count(date_line), blank.count(date_line))
        for text in (named, blank):
            self.assertNotIn("LINE name", text)
            self.assertNotIn("account-7", text)

    def test_every_governed_document_prints_the_approver(self):
        import generate_expense_pdfs
        import substitute_receipt_pdf
        payload = {"requesterName": "ผู้ขอทดสอบ", "lines": [], "totals": {"grossAmount": "10.00"},
                   "approverSnapshot": {"userId": "account-7", "name": "สมชาย ทดสอบ", "position": "ผู้จัดการทดสอบ"}}
        for build in (generate_expense_pdfs.build_reimbursement_outputs, substitute_receipt_pdf.build_substitute_receipt_outputs):
            with self.subTest(build.__name__), tempfile.TemporaryDirectory() as folder:
                raw = Path(folder) / "raw"
                raw.mkdir()
                build(payload, Path(folder), raw)
                text = "".join(page.extract_text() for page in PdfReader(str(next(Path(folder).glob("01_*.pdf")))).pages)
                self.assertIn("(สมชาย ทดสอบ)", text)
                self.assertIn("ตำแหน่ง: ผู้จัดการทดสอบ", text)
                self.assertNotIn("account-7", text)
        date_line = "วันที่ ........../........../.........."
        for kind in DOCUMENT_KIND_LABELS:
            with self.subTest(kind):
                document = {**payload, "documentKind": kind, "payeeName": "ผู้รับเงินทดสอบ"}
                text = self.pdf_text(document)
                blank = self.pdf_text({**document, "approverSnapshot": None})
                # In the approver's cell only, with the date left to write by hand.
                self.assertRegex(text, r"\(สมชาย ทดสอบ\)\s*ลงชื่อผู้อนุมัติ")
                self.assertRegex(text, r"\(ผู้ขอทดสอบ\)\s*ลงชื่อผู้จัดทำ")
                self.assertNotRegex(text, r"\(สมชาย ทดสอบ\)\s*ลงชื่อผู้(?!อนุมัติ)")
                self.assertIn("ตำแหน่ง: ผู้จัดการทดสอบ", text)
                self.assertIn(date_line, blank)
                self.assertEqual(text.count(date_line), blank.count(date_line))
                self.assertNotIn("account-7", text)
                self.assertNotIn("ตำแหน่ง:", blank)

    def test_preparer_signature_prints_the_requester_name(self):
        for kind in DOCUMENT_KIND_LABELS:
            with self.subTest(kind=kind):
                payload = {
                    "documentKind": kind,
                    "requesterName": "สมชาย ทดสอบ",
                    "lines": [{"description": "รายการ", "quantity": 1, "unitCost": "10.00", "lineTotal": "10.00"}],
                    "totals": {"grossAmount": "10.00"},
                }
                extracted = self.pdf_text(payload)
                self.assertIn("(สมชาย ทดสอบ)", extracted)
                # Without a name, the preparer is one more blank. The PDF holds all text twice.
                unnamed = self.pdf_text({**payload, "requesterName": ""})
                self.assertGreater(extracted.count("(....."), 0)
                self.assertEqual(unnamed.count("(....."), 2 + extracted.count("(....."))

    def test_goods_receipt_shows_the_date_the_goods_arrived(self):
        payload = {
            "documentKind": "goods_receipt",
            "documentDate": "2026-10-09",
            "receivedDate": "2026-10-12",
            "lines": [{"description": "สินค้า", "quantity": 4, "unitCost": "125.00", "lineTotal": "500.00"}],
            "totals": {"grossAmount": "500.00"},
        }
        extracted = self.pdf_text(payload)
        self.assertIn("วันที่รับสินค้าจริง", extracted)
        self.assertIn("2026-10-12", extracted)
        self.assertNotIn("วันที่รับสินค้าจริง", self.pdf_text({**payload, "documentKind": "purchase_order"}))

    def test_purchase_order_line_does_not_show_unspecified_vat_label(self):
        extracted = self.pdf_text({
            "documentKind": "purchase_order",
            "lines": [{"description": "สินค้า", "quantity": 1, "unitCost": "120.00", "lineTotal": "120.00"}],
            "totals": {"grossAmount": "120.00"},
        })
        line_text = extracted.split("รายการ", 1)[-1].split("ยอดก่อน VAT", 1)[0]
        self.assertNotIn("ยังไม่ระบุ VAT", line_text)
        self.assertIn("สินค้า", line_text)

    def test_purchase_order_does_not_print_unspecified_vat_label_anywhere(self):
        extracted = self.pdf_text({
            "documentKind": "purchase_order",
            "lines": [{"description": "สินค้า", "quantity": 1, "unitCost": "120.00", "lineTotal": "120.00"}],
            "totals": {"grossAmount": "120.00"},
        })
        self.assertNotIn("ยังไม่ระบุ VAT", extracted)

    def test_inclusive_vat_and_net_payment_are_printed_for_every_kind(self):
        for kind in DOCUMENT_KIND_LABELS:
            with self.subTest(kind=kind):
                extracted = self.pdf_text({
                    "documentKind": kind,
                    "lines": [{"description": "Inclusive", "quantity": 1, "unitCost": "107.00", "lineTotal": "107.00",
                               "vatMode": "inclusive", "vatRate": "7", "amountBeforeVat": "100.00", "vatAmount": "7.00",
                               "withholdingTax": "3.00", "netPayment": "104.00"}],
                    "totals": {"amountBeforeVat": "100.00", "vatAmount": "7.00", "grossAmount": "107.00",
                               "withholdingTax": "3.00", "netPayment": "104.00", "vatStatus": "specified"},
                })
                for expected in ["ราคา/หน่วยรวม VAT 7%", "ก่อน VAT 100.00", "VAT 7.00", "107.00", "3.00", "104.00", "ยอดสุทธิ"]:
                    self.assertIn(expected, extracted)
                self.assertNotIn("ยังไม่ระบุ VAT", extracted)

    def test_mixed_vat_keeps_known_line_breakdown_and_unknown_summary(self):
        extracted = self.pdf_text({
            "documentKind": "cash_spend_declaration",
            "lines": [
                {"description": "Known", "quantity": 1, "unitCost": "100.00", "lineTotal": "107.00",
                 "vatMode": "exclusive", "vatRate": "7", "amountBeforeVat": "100.00", "vatAmount": "7.00"},
                {"description": "Unknown", "quantity": 1, "unitCost": "20.00", "lineTotal": "20.00", "vatMode": "unspecified",
                 "amountBeforeVat": None, "vatAmount": None},
            ],
            "totals": {"amountBeforeVat": None, "vatAmount": None, "grossAmount": "127.00",
                       "withholdingTax": "0.00", "netPayment": "127.00", "vatStatus": "partial"},
        })
        for expected in ["ราคา/หน่วยก่อน VAT 7%", "ก่อน VAT 100.00", "VAT 7.00", "ยังไม่ระบุ VAT", "127.00"]:
            self.assertIn(expected, extracted)
        self.assertNotIn("VAT 0.00", extracted)

    def test_large_manual_vat_totals_remain_complete(self):
        extracted = self.pdf_text({
            "documentKind": "payment_voucher",
            "lines": [{"description": "Manual", "quantity": 1, "unitCost": "1234567890.00", "lineTotal": "1320987642.30",
                       "vatMode": "manual", "vatRate": None, "amountBeforeVat": "1234567890.00", "vatAmount": "86419752.30"}],
            "totals": {"amountBeforeVat": "1234567890.00", "vatAmount": "86419752.30", "grossAmount": "1320987642.30",
                       "withholdingTax": "0.00", "netPayment": "1320987642.30", "vatStatus": "specified"},
        })
        for expected in ["ระบุ VAT เอง", "1,234,567,890.00", "86,419,752.30", "1,320,987,642.30"]:
            self.assertIn(expected, extracted)

    def test_explicit_no_vat_prints_zero_without_unknown_warning(self):
        extracted = self.pdf_text({
            "documentKind": "goods_receipt",
            "lines": [{"description": "No VAT", "quantity": 1, "unitCost": "50.00", "lineTotal": "50.00",
                       "vatMode": "none", "vatRate": None, "amountBeforeVat": "50.00", "vatAmount": "0.00"}],
            "totals": {"amountBeforeVat": "50.00", "vatAmount": "0.00", "grossAmount": "50.00",
                       "withholdingTax": "0.00", "netPayment": "50.00", "vatStatus": "specified"},
        })
        self.assertIn("ไม่มี VAT", extracted)
        self.assertIn("VAT 0.00", extracted)
        self.assertNotIn("ยังไม่ระบุ VAT", extracted)

    def test_each_line_shows_its_own_positive_withholding(self):
        extracted = self.pdf_text({
            "documentKind": "payment_voucher",
            "lines": [
                {"description": "First service", "quantity": 1, "unitCost": "100.00", "lineTotal": "107.00",
                 "vatMode": "exclusive", "vatRate": "7", "amountBeforeVat": "100.00", "vatAmount": "7.00",
                 "withholdingTax": "3.00", "netPayment": "104.00"},
                {"description": "Second service", "quantity": 1, "unitCost": "200.00", "lineTotal": "200.00",
                 "vatMode": "unspecified", "amountBeforeVat": None, "vatAmount": None,
                 "withholdingTax": "10.00", "netPayment": "190.00"},
            ],
            "totals": {"amountBeforeVat": None, "vatAmount": None, "grossAmount": "307.00",
                       "withholdingTax": "13.00", "netPayment": "294.00", "vatStatus": "partial"},
        })
        first_line, second_line = extracted.split("Second service", 1)
        self.assertIn("หัก ณ ที่จ่าย 3.00 บาท", first_line)
        self.assertNotIn("หัก ณ ที่จ่าย 10.00 บาท", first_line)
        self.assertIn("หัก ณ ที่จ่าย 10.00 บาท", second_line)
        self.assertIn("13.00", second_line)

    def test_build_document_pdf_creates_payment_voucher_pdf(self):
        payload = {
            "documentKind": "payment_voucher",
            "documentNo": "PV-2026-09-0001",
            "title": "คืนเงินกรรมการ",
            "documentDate": "2026-09-06",
            "businessPurpose": "คืนเงินสำรองจ่าย",
            "requesterName": "คุณต้า",
            "payeeName": "กรรมการ",
            "lines": [{"description": "ค่าส่งเข้าคลัง", "quantity": 1, "unitCost": "120.00", "lineTotal": "120.00"}],
            "totals": {"grossAmount": "120.00"},
        }
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "document.pdf"
            build_document_pdf(payload, str(output_path))
            self.assertTrue(output_path.exists())
            self.assertGreater(os.path.getsize(output_path), 0)
            self.assertGreaterEqual(pdf_page_count(str(output_path)), 1)

    def test_vendor_tax_id_is_printed_for_every_lightweight_document_kind(self):
        for kind in DOCUMENT_KIND_LABELS:
            with self.subTest(kind=kind):
                extracted = self.pdf_text({
                    "documentKind": kind,
                    "payeeName": "บริษัทผู้ขายตัวอย่าง",
                    "vendorSnapshot": {"taxId": "0105551234567"},
                    "lines": [{"description": "สินค้า", "quantity": 1, "unitCost": "10.00", "lineTotal": "10.00"}],
                    "totals": {"grossAmount": "10.00"},
                })
                self.assertIn("เลขประจำตัวผู้เสียภาษีผู้ขาย", extracted)
                self.assertIn("0105551234567", extracted)

    def test_build_document_pdf_shows_transaction_number_when_present(self):
        payload = {
            "documentKind": "purchase_order",
            "documentNo": "PO-2026-09-0001",
            "title": "สั่งซื้อสินค้า",
            "documentDate": "2026-09-06",
            "businessPurpose": "สั่งซื้อสินค้าเข้าคลัง",
            "payeeName": "ร้านค้า",
            "transactionNo": "TXN-2026-09-0001",
            "lines": [{"description": "สินค้า A", "quantity": 2, "unitCost": "50.00", "lineTotal": "100.00"}],
            "totals": {"grossAmount": "100.00"},
        }
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "document.pdf"
            build_document_pdf(payload, str(output_path))
            self.assertTrue(output_path.exists())
            self.assertGreater(os.path.getsize(output_path), 0)

    def test_payment_voucher_pdf_omits_transaction_number(self):
        extracted = self.pdf_text({
            "documentKind": "payment_voucher",
            "documentNo": "PV-2026-09-0001",
            "transactionNo": "TXN-2026-09-0001",
            "payeeName": "ผู้รับเงิน",
            "lines": [{"description": "ค่าใช้จ่าย", "quantity": 1, "unitCost": "100.00", "lineTotal": "100.00"}],
            "totals": {"grossAmount": "100.00"},
        })
        self.assertNotIn("เลขที่ธุรกรรม", extracted)
        self.assertNotIn("TXN-2026-09-0001", extracted)

    def test_goods_receipt_pdf_omits_unspecified_vat_line_label_and_transaction_number(self):
        extracted = self.pdf_text({
            "documentKind": "goods_receipt",
            "documentNo": "GR-2026-09-0001",
            "transactionNo": "TXN-2026-09-0001",
            "payeeName": "ผู้ส่งสินค้า",
            "lines": [{"description": "สินค้า", "quantity": 1, "unitCost": "100.00", "lineTotal": "100.00"}],
            "totals": {"grossAmount": "100.00"},
        })
        line_text = extracted.split("รายการ", 1)[-1].split("ยอดก่อน VAT", 1)[0]
        self.assertNotIn("ยังไม่ระบุ VAT", line_text)
        self.assertIn("ยอดก่อน VAT (บาท): ยังไม่ระบุ VAT", extracted)
        self.assertNotIn("เลขที่ธุรกรรม", extracted)
        self.assertNotIn("TXN-2026-09-0001", extracted)

    def test_build_document_pdf_handles_every_lightweight_kind(self):
        kinds = [
            "purchase_order",
            "payment_voucher",
            "cash_spend_declaration",
            "payee_acknowledgement",
            "goods_receipt",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for kind in kinds:
                payload = {
                    "documentKind": kind,
                    "documentNo": f"XX-2026-09-0001",
                    "title": f"ทดสอบ {kind}",
                    "documentDate": "2026-09-06",
                    "businessPurpose": "ทดสอบ",
                    "payeeName": "ผู้ทดสอบ",
                    "lines": [{"description": "รายการ", "quantity": 1, "unitCost": "10.00", "lineTotal": "10.00"}],
                    "totals": {"grossAmount": "10.00"},
                }
                output_path = Path(tmp) / f"{kind}.pdf"
                build_document_pdf(payload, str(output_path))
                self.assertTrue(output_path.exists(), f"missing pdf for {kind}")
                self.assertGreater(os.path.getsize(output_path), 0, f"empty pdf for {kind}")

    def test_build_document_pdf_handles_missing_optional_fields(self):
        payload = {
            "documentKind": "goods_receipt",
            "documentNo": "GR-2026-09-0001",
            "lines": [],
            "totals": {},
        }
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "document.pdf"
            build_document_pdf(payload, str(output_path))
            self.assertTrue(output_path.exists())
            self.assertGreater(os.path.getsize(output_path), 0)


class WorkflowDocumentLabelDriftTests(unittest.TestCase):
    """Nothing previously asserted that DOCUMENT_KIND_LABELS here still matches
    the labels forms/workflow.logic.js defines for the same five lightweight
    document kinds. This is a cheap text-level check against that drift — it
    does not execute the JS, just confirms the Thai label strings agree."""

    def test_pdf_labels_match_workflow_logic_definitions(self):
        source = WORKFLOW_LOGIC_PATH.read_text(encoding="utf-8")
        self.assertTrue(DOCUMENT_KIND_LABELS, "DOCUMENT_KIND_LABELS must not be empty")

        for document_kind, expected_label in DOCUMENT_KIND_LABELS.items():
            match = re.search(
                r"%s:\s*\{[^}]*?label:\s*\"([^\"]+)\"" % re.escape(document_kind),
                source,
            )
            self.assertIsNotNone(
                match,
                f"no DOCUMENT_TYPE_DEFINITIONS entry found for '{document_kind}' in workflow.logic.js",
            )
            self.assertEqual(
                match.group(1),
                expected_label,
                f"label drift for '{document_kind}': "
                f"generate_workflow_document_pdf.py says '{expected_label}' but "
                f"workflow.logic.js says '{match.group(1)}'",
            )


if __name__ == "__main__":
    unittest.main()
