import tempfile
import unittest
from pathlib import Path

from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.annotations import Text
from pypdf.generic import RectangleObject
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

from generate_workflow_document_pdf import build_document_pdf
from generate_workflow_packet_pdf import build_packet_pdf
from pdf_common import attachment_no, build_audit_packet_with_annexes, evidence_image
from substitute_receipt_pdf import build_substitute_receipt_outputs


def words(page):
    return " ".join((page.extract_text() or "").split())


def original_pdf(path, text="ORIGINAL BILL", pages=1, pagesize=A4):
    page = canvas.Canvas(str(path), pagesize=pagesize)
    for number in range(1, pages + 1):
        page.drawString(60, 300, f"{text} {number}")
        page.showPage()
    page.save()


class EvidencePacketTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def document(self, kind, number, raw=(), **more):
        folder = self.root / number
        (folder / "raw").mkdir(parents=True)
        form = folder / f"01_{kind}.pdf"
        payload = {"documentKind": kind, "documentNo": number, "title": "เอกสารทดสอบ", "rawFiles": list(raw), **more}
        build_document_pdf(payload, str(form))
        return payload, form, folder / "raw"

    def packet(self, payload, form, raw_dir):
        path = form.parent / "02_ชุดรวมเอกสาร_audit-packet.pdf"
        return build_audit_packet_with_annexes(str(path), payload, str(raw_dir), str(form)), PdfReader(path).pages

    def child(self, payload, form, raw_dir):
        stored = sorted(file.name for file in raw_dir.iterdir())
        names = list(dict.fromkeys([*payload["rawFiles"], *stored]))
        return {**payload, "workflowStepId": payload["documentKind"], "annexes": [{"dir": str(raw_dir), "files": [{"name": name} for name in names]}],
                "pdfFiles": [{"name": file.name, "absolutePath": str(file)} for file in sorted(form.parent.glob("*.pdf"))],
                "rawFiles": [{"name": file.name, "absolutePath": str(file)} for file in sorted(raw_dir.iterdir())]}

    def workflow(self, *children, **options):
        path = self.root / "packet.pdf"
        transaction = {"transactionNo": "TXN-2027-01-0001", "title": "ชุดทดสอบ", "status": "completed",
                       "steps": [{"stepId": child["workflowStepId"], "documentKind": child["documentKind"], "workflowStatus": "completed"} for child in children]}
        return build_packet_pdf(transaction, list(children), str(path), **options), PdfReader(path).pages

    def test_attachment_numbers_are_the_ones_the_expense_lines_use(self):
        self.assertEqual(attachment_no("A1_receipt_002.jpg", 7), "A1-002")
        self.assertEqual(attachment_no("A2_full-tax-invoice_013.pdf", 7), "A2-013")
        self.assertEqual(attachment_no("slip.jpg", 7), "7")

    def test_original_pages_follow_the_form_directly_and_carry_their_number(self):
        payload, form, raw = self.document("payment_voucher", "PV-2027-01-0001", ["A1_receipt_001.pdf", "A1_receipt_002.jpg"])
        original_pdf(raw / "A1_receipt_001.pdf", pages=2)
        Image.new("RGB", (800, 1200), "white").save(raw / "A1_receipt_002.jpg")
        result, pages = self.packet(payload, form, raw)
        evidence = [words(page) for page in pages[result["includedFormPages"]:]]
        self.assertEqual(len(evidence), 3)
        for page, text in zip(evidence, ["ORIGINAL BILL 1", "ORIGINAL BILL 2"]):
            self.assertIn(text, page)
            self.assertIn("A1-001", page)
        self.assertIn("A1-002", evidence[2])
        self.assertEqual(result["problemFiles"], [])

    def test_a_rotated_page_keeps_its_content_and_an_upright_number(self):
        payload, form, raw = self.document("payment_voucher", "PV-2027-01-0001", ["A1_receipt_001.pdf"])
        original_pdf(self.root / "flat.pdf")
        writer = PdfWriter(clone_from=str(self.root / "flat.pdf"))
        writer.pages[0].rotate(90)
        writer.write(str(raw / "A1_receipt_001.pdf"))
        _, pages = self.packet(payload, form, raw)
        page = pages[-1]
        self.assertEqual(page.rotation, 0)
        self.assertGreater(float(page.cropbox.width), float(page.cropbox.height))
        positions = {}
        page.extract_text(visitor_text=lambda text, _cm, matrix, *_: positions.update({text.strip(): matrix[:4]}) if "A1-001" in text else None)
        self.assertTrue(positions)
        self.assertTrue(all(abs(matrix[1]) < 0.01 for matrix in positions.values()), positions)

    def test_a_phone_photo_is_reduced_and_turned_upright(self):
        path = self.root / "photo.jpg"
        exif = Image.Exif()
        exif[0x0112] = 6
        Image.effect_noise((4032, 3024), 60).convert("RGB").save(path, quality=90, exif=exif)
        data, size = evidence_image(str(path))
        self.assertEqual(max(size), 2000)
        self.assertGreater(size[1], size[0])
        self.assertLess(len(data), path.stat().st_size / 2)

    def test_files_that_are_missing_or_do_not_open_are_named(self):
        names = ["A1_receipt_001.jpg", "A1_receipt_002.pdf", "A1_receipt_003.jpg", "A1_receipt_004.pdf", "A1_receipt_005.heic"]
        payload, form, raw = self.document("payment_voucher", "PV-2027-01-0001", names)
        (raw / "A1_receipt_002.pdf").write_bytes(b"%PDF-1.4 cut off")
        photo = self.root / "photo.jpg"
        Image.effect_noise((900, 900), 60).save(photo)
        (raw / "A1_receipt_003.jpg").write_bytes(photo.read_bytes()[:5000])
        original_pdf(self.root / "open.pdf")
        locked = PdfWriter(clone_from=str(self.root / "open.pdf"))
        locked.encrypt("secret", algorithm="RC4-128")
        locked.write(str(raw / "A1_receipt_004.pdf"))
        (raw / "A1_receipt_005.heic").write_bytes(b"not a picture")
        result, pages = self.packet(payload, form, raw)
        self.assertEqual([(item["name"], item["reason"]) for item in result["problemFiles"]], [
            (names[0], "ไม่พบไฟล์"), (names[1], "เปิดไฟล์ PDF ไม่ได้"), (names[2], "เปิดไฟล์รูปไม่ได้"),
            (names[3], "ไฟล์ PDF มีรหัสผ่าน"), (names[4], "เปิดไฟล์รูปไม่ได้"),
        ])
        for name, page in zip(names, pages[result["includedFormPages"]:]):
            self.assertIn(name, words(page))

        # The packets inside the children are not trusted for the checklist.
        summary, pages = self.workflow(self.child(payload, form, raw))
        self.assertEqual([item["name"] for item in summary["problemFiles"]], names)
        cover = words(pages[0])
        for name in names:
            self.assertIn(name, cover)
        self.assertNotIn("หลักฐานอยู่ครบ", cover)

    def test_three_documents_have_one_checklist_and_all_their_evidence(self):
        request = self.document("purchase_order", "PO-2027-01-0001", ["A1_receipt_001.pdf", "A1_receipt_002.pdf"])
        for number in (1, 2):
            original_pdf(request[2] / f"A1_receipt_00{number}.pdf", f"REQUEST BILL {number} PAGE")
        self.packet(*request)
        voucher = self.document("payment_voucher", "PV-2027-01-0001", ["A4_reimbursement-slip_001.pdf"])
        original_pdf(voucher[2] / "A4_reimbursement-slip_001.pdf", "TRANSFER SLIP")
        self.packet(*voucher)

        folder = self.root / "SR"
        (folder / "raw").mkdir(parents=True)
        original_pdf(folder / "raw" / "A1_receipt_001.pdf", "CERTIFICATE BILL")
        receipt = {"documentKind": "substitute_receipt", "receiptNo": "SR-2027-01-0001", "documentNo": "SR-2027-01-0001", "rawFiles": ["A1_receipt_001.pdf"]}
        (receipt_path,), _ = build_substitute_receipt_outputs(receipt, str(folder), str(folder / "raw"))

        summary, pages = self.workflow(self.child(*request), self.child(receipt, Path(receipt_path), folder / "raw"), self.child(*voucher))
        text = [words(page) for page in pages]
        self.assertEqual(summary, {"pageCount": len(pages), "evidenceFileCount": 4, "problemFiles": []})
        self.assertEqual(sum("รายการไฟล์หลักฐาน" in page for page in text), 1)
        self.assertIn("หลักฐานอยู่ครบ 4 ไฟล์", text[0])
        self.assertFalse(any("สารบัญ" in page or "หน้าถัดไปคือ" in page for page in text))
        found = [name for page in text for name in ("REQUEST BILL 1", "REQUEST BILL 2", "CERTIFICATE BILL", "TRANSFER SLIP") if name in page]
        self.assertEqual(found, ["REQUEST BILL 1", "REQUEST BILL 2", "CERTIFICATE BILL", "TRANSFER SLIP"])

    def test_the_packet_of_a_monthly_set_starts_with_its_first_document(self):
        request = self.document("purchase_order", "PO-2027-01-0001", ["A1_receipt_001.pdf"])
        original_pdf(request[2] / "A1_receipt_001.pdf", "REQUEST BILL")
        voucher = self.document("payment_voucher", "PV-2027-01-0001", ["A4_reimbursement-slip_001.pdf"])
        original_pdf(voucher[2] / "A4_reimbursement-slip_001.pdf", "TRANSFER SLIP")
        children = [self.child(*request), self.child(*voucher)]
        whole, old = self.workflow(*children)
        old = [words(page) for page in old]
        summary, pages = self.workflow(*children, summary_page=False)
        text = [words(page) for page in pages]
        self.assertEqual(text, old[1:])
        self.assertEqual(summary, {"pageCount": whole["pageCount"] - 1, "evidenceFileCount": 2, "problemFiles": []})
        self.assertIn("PO-2027-01-0001", text[0])
        self.assertFalse(any("ชุดรวมเอกสาร Workflow" in page or "รายการไฟล์หลักฐาน" in page for page in text))

    def test_a_monthly_set_without_a_summary_page_still_names_what_is_missing(self):
        request = self.document("purchase_order", "PO-2027-01-0001", ["A1_receipt_001.pdf"])
        voucher = self.document("payment_voucher", "PV-2027-01-0001")
        children = [self.child(*request), self.child(*voucher), {"documentKind": "goods_receipt", "documentNo": "GR-1", "workflowStepId": "x", "pdfFiles": []}]
        voucher[1].write_bytes(b"%PDF-1.4 cut off")
        summary, pages = self.workflow(*children, summary_page=False)
        names = ["A1_receipt_001.pdf", voucher[1].name, "PDF ของ GR-1"]
        self.assertEqual(sorted(item["name"] for item in summary["problemFiles"]), sorted(names))
        text = [words(page) for page in pages]
        self.assertNotIn("ยังไม่สมบูรณ์", text[0])
        gaps = [page for page in text if "ยังไม่สมบูรณ์" in page]
        self.assertEqual(len(gaps), 3)
        for name, page in zip(names, gaps):
            self.assertIn(name, page)

    def test_a_document_of_a_set_shows_the_files_it_was_given_in_that_order(self):
        # Every file of a monthly set is stored with its request. The list says who shows it.
        _, _, raw = self.document("purchase_order", "REQ-2027-01-0001")
        for name in ("A1_receipt_001", "A1_receipt_002", "A5_business-evidence_001"):
            original_pdf(raw / f"{name}.pdf", f"PAGE OF {name[:2]}{name[-1]}")
        shows = {"REQ-2027-01-0001": ["A1_receipt_002"], "SR-2027-01-0001": ["A5_business-evidence_001", "A1_receipt_001", "A1_receipt_009"]}
        for number, names in shows.items():
            folder = self.root / f"certificate-{number}"
            (folder / "raw").mkdir(parents=True)
            groups = [{"dir": str(raw), "files": [{"name": f"{name}.pdf", "label": "หลักฐานของบิล"} for name in names]}]
            receipt = {"documentKind": "substitute_receipt", "receiptNo": number, "documentNo": number, "rawFiles": []}
            (form,), made = build_substitute_receipt_outputs(receipt, str(folder), str(folder / "raw"), groups)
            text = [words(page) for page in PdfReader(form).pages]
            found = [name for page in text for name in ("A11", "A12", "A51") if f"PAGE OF {name}" in page]
            self.assertEqual(found, [f"{name[:2]}{name[-1]}" for name in names if not name.endswith("9")])
            stamped = [page for page in text if "หลักฐานของบิล" in page]
            self.assertEqual(len(stamped), len(found))
            self.assertTrue(all(number in page for page in stamped))
            self.assertEqual([item["name"] for item in made[form]["problemFiles"]], [f"{name}.pdf" for name in names if name.endswith("9")])

    def headed(self, heading, *names):
        """The evidence pages of a certificate whose files have this heading."""
        folder = self.root / "SR-2027-01-0001"
        (folder / "raw").mkdir(parents=True, exist_ok=True)
        groups = [{"dir": str(self.root), "files": [{"name": name, "label": "สลิปจ่ายเงินให้ผู้ขาย", "heading": heading} for name in names]}]
        receipt = {"documentKind": "substitute_receipt", "receiptNo": folder.name, "documentNo": folder.name, "rawFiles": []}
        (form,), made = build_substitute_receipt_outputs(receipt, str(folder), str(folder / "raw"), groups)
        pages = PdfReader(form)
        return list(pages.pages)[int(pages.metadata["/SweetHouseFormPages"]):], made[form]["problemFiles"]

    def heading_bottom(self, page):
        """Where the lowest line of the heading stands."""
        found = []
        page.extract_text(visitor_text=lambda text, cm, tm, *_: found.append(cm[3] * tm[5] + cm[5]) if "แนบ A" in text else None)
        self.assertEqual(len(found), 1)
        return found[0]

    def evidence_matrix(self, page):
        operations = [operands for operands, operator in page.get_contents().operations if operator == b"cm"]
        return next([float(value) for value in matrix] for matrix in operations if 0.5 < float(matrix[0]) < 1)

    def test_every_page_of_a_bill_carries_the_name_of_its_folder_above_the_evidence(self):
        heading = "บิล 02 - 2027-01-05 - ร้านกล่อง - 450.00"
        bill = canvas.Canvas(str(self.root / "A3_vendor-payment-slip_002.pdf"), pagesize=A4)
        for number in (1, 2):
            bill.drawString(2, A4[1] - 8, f"INV-77 TOTAL 450.00 PAGE {number}")
            bill.showPage()
        bill.save()
        original = (self.root / "A3_vendor-payment-slip_002.pdf").read_bytes()
        pages, problems = self.headed(heading, "A3_vendor-payment-slip_002.pdf")
        self.assertEqual((len(pages), problems), (2, []))
        for number, page in enumerate(pages, 1):
            text = words(page)
            self.assertIn(f"INV-77 TOTAL 450.00 PAGE {number}", text)
            self.assertIn(f"{heading} แนบ A3-002 · สลิปจ่ายเงินให้ผู้ขาย · SR-2027-01-0001", text)
            self.assertEqual([float(value) for value in page.cropbox], [0, 0, *map(float, page.cropbox.upper_right)])
            self.assertAlmostEqual(float(page.cropbox.height), A4[1], 1)
            scale, _, _, _, left, bottom = self.evidence_matrix(page)
            self.assertGreater(scale, 0.9)
            self.assertGreaterEqual(left, 0)
            self.assertGreaterEqual(bottom, 0)
            self.assertLess(A4[1] * scale + bottom, self.heading_bottom(page))
        self.assertEqual((self.root / "A3_vendor-payment-slip_002.pdf").read_bytes(), original)

    def test_the_heading_is_bold_larger_and_goes_on_to_a_new_line(self):
        long = f"บิล 07 - 2027-01-05 - บริษัท {'ตัวอย่างบรรจุภัณฑ์ ' * 5}จำกัด - 1450.00"
        original_pdf(self.root / "A1_receipt_001.pdf")
        Image.new("RGB", (900, 2400), "white").save(self.root / "A1_receipt_002.jpg")
        pages, _ = self.headed(long, "A1_receipt_001.pdf", "A1_receipt_002.jpg")
        self.assertEqual(len(pages), 2)
        for page in pages:
            lines = []
            page.extract_text(visitor_text=lambda text, _cm, _tm, font, size: lines.append((text.strip(), font["/BaseFont"], size)) if text.strip() and font else None)
            top = lines[next(index for index, line in enumerate(lines) if line[0].startswith("บิล 07")):]
            below = next(index for index, line in enumerate(top) if line[0].startswith("แนบ A1"))
            self.assertGreater(below, 1)
            self.assertEqual(" ".join(line[0] for line in top[:below]).replace("ํา", "ำ"), long)
            for _, font, size in top[:below]:
                self.assertIn("SemiBold", font)
                self.assertGreater(size, top[below][2])

    def test_small_turned_and_cropped_pages_keep_their_size_and_stay_below_the_heading(self):
        original_pdf(self.root / "A1_receipt_001.pdf", pagesize=(227, 500))
        original_pdf(self.root / "A1_receipt_002.pdf", pagesize=(300, 320))
        original_pdf(self.root / "flat.pdf")
        writer = PdfWriter(clone_from=str(self.root / "flat.pdf"))
        writer.pages[0].rotate(90)
        writer.write(str(self.root / "A1_receipt_003.pdf"))
        writer = PdfWriter(clone_from=str(self.root / "flat.pdf"))
        writer.pages[0].cropbox = RectangleObject((50, 100, 500, 700))
        writer.add_annotation(0, Text(text="จ่ายแล้ว", rect=(450, 660, 498, 698)))
        writer.write(str(self.root / "A1_receipt_004.pdf"))
        pages, problems = self.headed("หลักฐานใช้ร่วมหลายบิล - บิล 02, 05", *[f"A1_receipt_00{number}.pdf" for number in range(1, 5)])
        self.assertEqual(problems, [])
        sizes = [(round(float(page.cropbox.width)), round(float(page.cropbox.height))) for page in pages]
        self.assertEqual(sizes, [(227, 500), (300, 320), (842, 595), (450, 600)])
        for page in pages:
            self.assertIn("หลักฐานใช้ร่วมหลายบิล - บิล 02, 05", words(page))
            self.assertIn("ORIGINAL BILL 1", words(page))
            scale, *_, bottom = self.evidence_matrix(page)
            self.assertLess(float(page.cropbox.top) * scale + bottom, self.heading_bottom(page))
        scale, _, _, _, left, bottom = self.evidence_matrix(pages[3])
        self.assertAlmostEqual(50 * scale + left - 50, 500 - (500 * scale + left), 1)
        self.assertAlmostEqual(100 * scale + bottom, 100, 1)
        remark = [float(value) for value in pages[3]["/Annots"][0].get_object()["/Rect"]]
        self.assertAlmostEqual(remark[3], 698 * scale + bottom, 1)

    def test_the_page_in_place_of_missing_evidence_names_the_bill_too(self):
        pages, problems = self.headed("บิล 01 - 2027-01-05 - ร้าน - 1.00", "A1_receipt_009.jpg")
        self.assertEqual((len(pages), len(problems)), (1, 1))
        self.assertIn("บิล 01 - 2027-01-05 - ร้าน - 1.00", words(pages[0]))

    def test_a_certificate_made_before_this_version_is_not_given_its_evidence_twice(self):
        folder = self.root / "SR"
        (folder / "raw").mkdir(parents=True)
        original_pdf(folder / "raw" / "A1_receipt_001.pdf", "CERTIFICATE BILL")
        original_pdf(folder / "01_old.pdf", "OLD CERTIFICATE WITH CERTIFICATE BILL")
        receipt = {"documentKind": "substitute_receipt", "documentNo": "SR-2026-09-0001", "rawFiles": ["A1_receipt_001.pdf"]}
        summary, pages = self.workflow(self.child(receipt, folder / "01_old.pdf", folder / "raw"))
        self.assertEqual(sum("CERTIFICATE BILL" in words(page) for page in pages), 1)
        self.assertEqual(summary["problemFiles"], [])

    def test_a_document_without_its_pdf_is_named(self):
        payload, form, raw = self.document("payment_voucher", "PV-2027-01-0001")
        child = self.child(payload, form, raw)
        form.unlink()
        summary, pages = self.workflow(child, {"documentKind": "purchase_order", "documentNo": "PO-1", "workflowStepId": "x", "pdfFiles": []})
        self.assertEqual([item["name"] for item in summary["problemFiles"]], [form.name, "PDF ของ PO-1"])
        self.assertIn("PDF ของ PO-1", words(pages[0]))


if __name__ == "__main__":
    unittest.main()
