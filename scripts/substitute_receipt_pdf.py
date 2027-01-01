import os
from copy import copy
import tempfile
from decimal import Decimal

from pypdf import PdfWriter
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.platypus import KeepTogether, Spacer

from pdf_common import (
    FORM_PAGES_KEY,
    document_header, detail_grid, totals_table, signature_table as shared_signatures, approver_role,
    approver_signer, certified_bill_table, prints_signers, set_reference_rows, submitted_signer,
    amount,
    append_pdf,
    annexes_of,
    append_raw_annexes,
    build_doc,
    company_info,
    money_paragraph,
    paragraph,
    styled_table,
    text,
    replacing,
)

RECEIPT_TYPE_LABELS = {
    "stock_purchase": "ซื้อสต๊อกสินค้า",
    "general_expense": "รายจ่ายทั่วไป",
}


_THAI_DIGITS = ["ศูนย์", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"]
_THAI_POSITIONS = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"]


def _read_six_digit_group(group):
    text_value = ""
    length = len(group)
    for index, char in enumerate(group):
        digit = int(char)
        if digit == 0:
            continue
        position = length - index - 1
        if position == 0 and digit == 1 and length > 1:
            text_value += "เอ็ด"
        elif position == 1 and digit == 2:
            text_value += "ยี่"
        elif position == 1 and digit == 1:
            text_value += ""
        else:
            text_value += _THAI_DIGITS[digit]
        text_value += _THAI_POSITIONS[position]
    return text_value


def _read_integer(number_str):
    number_str = number_str.lstrip("0")
    if not number_str:
        return "ศูนย์"
    groups = []
    remaining = number_str
    while remaining:
        groups.insert(0, remaining[-6:])
        remaining = remaining[:-6]
    parts = []
    for index, group in enumerate(groups):
        remaining_groups = len(groups) - index - 1
        group_text = _read_six_digit_group(group.lstrip("0"))
        if not group_text:
            continue
        parts.append(group_text + ("ล้าน" * remaining_groups))
    return "".join(parts) if parts else "ศูนย์"


def baht_text(value):
    decimal_value = amount(value).quantize(Decimal("0.01"))
    negative = decimal_value < 0
    decimal_value = abs(decimal_value)
    baht_part = int(decimal_value)
    satang_part = int((decimal_value - baht_part) * 100)
    result = _read_integer(str(baht_part)) + "บาท"
    result += (_read_integer(str(satang_part)) + "สตางค์") if satang_part else "ถ้วน"
    return ("ลบ" if negative else "") + result


def _substitute_signature_table(payload):
    prepared_by = payload.get("preparedBy") or payload.get("requesterName") or ""
    prepared_role = payload.get("preparedByRole") or payload.get("requesterRole") or ""
    if prints_signers(payload):
        return shared_signatures([submitted_signer(payload, "ผู้จ่ายเงิน/ผู้รับรอง", prepared_by, prepared_role), approver_signer(payload)])
    return shared_signatures(
        [("ผู้จ่ายเงิน/ผู้รับรอง", prepared_by), approver_role(payload)],
        preparer_position=bool(prepared_role),
        preparer_position_value=prepared_role,
    )


def paragraph_text(value):
    return "" if value is None else str(value).strip()


def _payee_table(payload, bills):
    if bills:
        # Every bill has its own payee, in the table below.
        return detail_grid([*set_reference_rows(payload), ("จำนวนบิล", f"{len(bills)} บิล"), ("ช่องทางชำระเงิน", payload.get("paymentChannel"))])
    return detail_grid([
        ("ชื่อผู้รับเงิน/ผู้ขาย", payload.get("payeeName")),
        ("เลขประจำตัวผู้เสียภาษี", payload.get("payeeTaxId")),
        ("ประเภท", payload.get("receiptTypeLabel") or RECEIPT_TYPE_LABELS.get(payload.get("receiptType"), "ซื้อสต๊อกสินค้า")),
        ("ช่องทางชำระเงิน", payload.get("paymentChannel")),
    ])


def _totals_box(total_amount):
    return totals_table([("รวมทั้งสิ้น (บาท)", total_amount)], note=f"(ตัวอักษร) {baht_text(total_amount)}")


def build_substitute_receipt_story(payload):
    lines = payload.get("lines") or []
    totals = payload.get("totals") or {}
    company = company_info(payload)
    receipt_type = payload.get("receiptType") or "stock_purchase"
    is_stock_purchase = receipt_type == "stock_purchase"

    set_ref = payload.get("setRef") or {}
    bills = set_ref.get("bills") or []
    business_purpose = set_ref.get("businessPurpose") or payload.get("businessPurpose")

    story = [
        document_header(payload, "ใบรับรองแทนใบเสร็จรับเงิน", date=payload.get("receiptDate")),
        _payee_table(payload, bills),
        paragraph("รายการ", "DocHeading"),
    ]

    if bills:
        # Kept with a table longer than a page, the heading would leave the first page empty.
        story[-1].style = copy(story[-1].style)
        story[-1].style.keepWithNext = 0
    elif is_stock_purchase:
        item_rows = [[
            paragraph("ลำดับ"), paragraph("รายละเอียด"), paragraph("จำนวน"),
            paragraph("ต้นทุน/หน่วย"), paragraph("ยอดรวม"), paragraph("หมายเหตุ"),
        ]]
        for index, line in enumerate(lines, 1):
            item_rows.append([
                paragraph(index), paragraph(line.get("description")), paragraph(line.get("quantity")),
                money_paragraph(line.get("unitCost")), money_paragraph(line.get("lineTotal")),
                paragraph("-"),
            ])
        col_widths = [14 * mm, 78 * mm, 18 * mm, 25 * mm, 27 * mm, 20 * mm]
        align_right_cols = [2, 3, 4]
    else:
        item_rows = [[
            paragraph("ลำดับ"), paragraph("รายละเอียดรายจ่าย"), paragraph("จำนวน"),
            paragraph("ราคา/หน่วย"), paragraph("ยอดรวม"), paragraph("หมายเหตุ"),
        ]]
        for index, line in enumerate(lines, 1):
            item_rows.append([
                paragraph(index), paragraph(line.get("description")),
                paragraph(line.get("quantity")), money_paragraph(line.get("unitCost")), money_paragraph(line.get("lineTotal")),
                paragraph("-"),
            ])
        col_widths = [14 * mm, 60 * mm, 18 * mm, 27 * mm, 33 * mm, 30 * mm]
        align_right_cols = [2, 3, 4]

    total_amount = set_ref.get("amount") if bills else totals.get("totalAmount")
    note = paragraph_text(payload.get("paymentNote") or payload.get("additionalNote"))
    story.extend([
        certified_bill_table(bills) if bills else styled_table(item_rows, col_widths=col_widths, align_right_cols=align_right_cols, header_shade=True),
        Spacer(1, 4),
        _totals_box(total_amount),
        Spacer(1, 6),
        paragraph(f"หมายเหตุเพิ่มเติม: {note or '-'}"),
        Spacer(1, 10),
        paragraph(f"วัตถุประสงค์ทางธุรกิจ: {paragraph_text(business_purpose) or '-'}"),
    ])

    prepared_by = paragraph_text(payload.get("preparedBy") or payload.get("requesterName"))
    prepared_role = paragraph_text(payload.get("preparedByRole") or payload.get("requesterRole"))
    declarant = "ข้าพเจ้า"
    if prepared_by:
        declarant += f" {prepared_by} (ผู้เบิกจ่าย)"
    if prepared_role:
        declarant += f" ตำแหน่ง {prepared_role}"
    declarant += " ขอรับรองว่า"

    certification_start = text(payload.get("certificationStartDate") or payload.get("receiptDate"))
    certification_end = text(payload.get("certificationEndDate") or payload.get("receiptDate"))
    if bills:
        # From the first bill to the last one.
        certification_start, certification_end = min(b["date"] for b in bills), max(b["date"] for b in bills)
    # A signature on a page of its own would not say what was signed.
    story.extend([
        Spacer(1, 6),
        KeepTogether([paragraph(
            f"{declarant} รายจ่ายข้างต้นนี้ไม่อาจเรียกเก็บใบเสร็จรับเงินจากผู้รับได้ "
            f"และข้าพเจ้าได้จ่ายไปในงานของทาง {company['name']} โดยแท้ "
            f"ตั้งแต่วันที่ {certification_start} ถึงวันที่ {certification_end} "
            "ทั้งนี้ ได้แนบหลักฐานการชำระเงิน/การสั่งซื้อประกอบไว้ในชุดเอกสารนี้แล้ว",
            "DocSmall",
        ),
        Spacer(1, 12),
        _substitute_signature_table(payload)]),
    ])
    return story


def build_substitute_receipt_outputs(payload, output_dir, raw_dir, groups=None):
    receipt_path = os.path.join(output_dir, "01_ใบรับรองแทนใบเสร็จรับเงิน.pdf")
    annexes = annexes_of(payload, raw_dir, groups)

    with tempfile.TemporaryDirectory() as temp_dir:
        body_path = os.path.join(temp_dir, "receipt-body.pdf")
        build_doc(body_path, "ใบรับรองแทนใบเสร็จรับเงิน", payload, build_substitute_receipt_story(payload), page_size=A4)

        writer = PdfWriter()
        append_pdf(writer, body_path)
        # The workflow packet takes only the certificate itself and adds the evidence once.
        writer.add_metadata({FORM_PAGES_KEY: str(len(writer.pages))})
        problems = append_raw_annexes(writer, payload, annexes, temp_dir)

        with replacing(receipt_path) as part:
            writer.write(part)

    metadata_by_path = {
        receipt_path: {"annexedRawFiles": len(annexes), "problemFiles": problems},
    }
    return [receipt_path], metadata_by_path
