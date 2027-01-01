#!/usr/bin/env python3
import argparse
import json
import os
from copy import copy

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.platypus import CondPageBreak, KeepTogether, Spacer

from pdf_common import (
    document_header, detail_grid, totals_table, signature_table, approver_role,
    account_rows, approver_signer, certified_bill_table, configured_signer, prints_signers, set_reference_rows,
    signature_date, submitted_signer,
    build_doc,
    amount,
    baht,
    money_paragraph,
    paragraph,
    pdf_page_count,
    styled_table,
    text,
)

# Mirrors DOCUMENT_TYPE_DEFINITIONS labels in forms/workflow.logic.js for the
# five lightweight, standalone document kinds this generator serves.
DOCUMENT_KIND_LABELS = {
    "purchase_order": "ใบสั่งซื้อ",
    "payment_voucher": "ใบสำคัญจ่าย",
    "cash_spend_declaration": "ใบรับรองการจ่ายเงินสดส่วนตัว",
    "payee_acknowledgement": "ใบสำคัญรับเงิน/ใบรับเงินคืนค่าใช้จ่าย",
    "goods_receipt": "ใบรับของ/ใบรับสินค้าเข้าคลัง",
}


def document_title(payload):
    document_kind = payload.get("documentKind")
    return DOCUMENT_KIND_LABELS.get(document_kind, document_kind or "เอกสาร")


def _printed_signers(payload, stock_cost_settlement):
    document_kind = payload.get("documentKind")
    proof = payload.get("transferProof") or {}
    received = signature_date(payload.get("receivedDate"))
    roles = [submitted_signer(payload, "ผู้จัดทำ", payload.get("requesterName"), payload.get("requesterRole")), approver_signer(payload)]
    if document_kind == "payment_voucher":
        paid = signature_date(proof.get("date") or (stock_cost_settlement and payload.get("paymentDate")) or "")
        roles.append(configured_signer(payload, "ผู้จ่ายเงิน", "payer", paid))
        if stock_cost_settlement:
            roles.append(("ผู้รับเงิน", payload.get("payeeName"), "", paid))
    elif document_kind == "payee_acknowledgement":
        roles.append(("ผู้รับเงิน", payload.get("payeeName"), "", received))
    elif document_kind == "goods_receipt":
        roles.append(("ผู้รับสินค้า", payload.get("receiverName"), payload.get("receiverPosition"), received))
    return roles


def _signature_table(payload, stock_cost_settlement):
    if prints_signers(payload):
        return signature_table(_printed_signers(payload, stock_cost_settlement), compact=bool(payload.get("transferProof")))
    roles = [("ผู้จัดทำ", payload.get("requesterName")), approver_role(payload)]
    if stock_cost_settlement:
        roles.append(("ผู้รับเงิน", payload.get("payeeName")))
    return signature_table(roles, compact=bool(payload.get("transferProof")))


def _line_description(line, document_kind=None):
    mode = line.get("vatMode") or "unspecified"
    rate = text(line.get("vatRate"), "")
    mode_label = {
        "exclusive": "ราคา/หน่วยก่อน VAT",
        "inclusive": "ราคา/หน่วยรวม VAT",
        "none": "ไม่มี VAT",
        "manual": "ราคา/หน่วยก่อน VAT - ระบุ VAT เอง",
    }.get(mode, "ยังไม่ระบุ VAT")
    if mode in ("exclusive", "inclusive") and rate:
        mode_label += f" {rate}%"
    details = [paragraph(line.get("description"))]
    if mode != "unspecified":
        details.append(paragraph(mode_label, "DocSmall"))
    # An unclassified historical amount is not evidence of a zero VAT charge.
    if mode != "unspecified":
        values = []
        if line.get("amountBeforeVat") is not None:
            values.append(f"ก่อน VAT {baht(line['amountBeforeVat'])}")
        if line.get("vatAmount") is not None:
            values.append(f"VAT {baht(line['vatAmount'])}")
        if values:
            details.append(paragraph(" | ".join(values), "DocSmall"))
    if amount(line.get("withholdingTax")) > 0:
        details.append(paragraph(f"หัก ณ ที่จ่าย {baht(line['withholdingTax'])} บาท", "DocSmall"))
    return details


def _document_totals(payload):
    totals = payload.get("totals") or {}
    rows = []
    notes = ["สกุลเงิน: บาท (THB)"]
    # The shared totals helper accepts numeric values only. Keep unknown VAT
    # explicit in its note area rather than passing None through as zero.
    for label, key in [("ยอดก่อน VAT (บาท)", "amountBeforeVat"), ("VAT (บาท)", "vatAmount")]:
        if totals.get(key) is not None:
            rows.append((label, totals[key]))
        elif payload.get("documentKind") != "purchase_order":
            notes.append(f"{label}: ยังไม่ระบุ VAT")
    gross = totals.get("grossAmount") or "0.00"
    withholding = totals.get("withholdingTax") or "0.00"
    rows.append(("ยอดรวม (บาท)", gross))
    if amount(withholding) > 0 or payload.get("documentKind") in (
        "payment_voucher", "cash_spend_declaration", "payee_acknowledgement"
    ):
        rows.append(("หัก ณ ที่จ่าย (บาท)", withholding))
    net = totals.get("netPayment")
    rows.append(("ยอดสุทธิ (บาท)", net if net is not None else amount(gross) - amount(withholding)))
    return totals_table(rows, note="\n".join(notes))


def _expense_vendor_label(payload):
    # Without a tax invoice on file, the heading must not claim there is one.
    evidence = payload.get("evidenceFiles") or {}
    if payload.get("expenseVendorTaxInvoice") or evidence.get("fullTaxInvoice"):
        return "ผู้ขายตามใบกำกับภาษี"
    return "ผู้ขาย/ผู้ให้บริการ"


def _vendor_tax_id(payload):
    snapshot = payload.get("vendorSnapshot") or {}
    for value in [
        snapshot.get("taxId"),
        payload.get("vendorTaxId"),
        payload.get("payeeTaxId"),
        payload.get("paymentTargetTaxId"),
    ]:
        value = text(value, "")
        if value:
            return value
    return ""


def build_document_story(payload):
    lines = payload.get("lines") or []
    document_kind = payload.get("documentKind")
    stock_cost_settlement = document_kind == "payment_voucher" and payload.get("stockCostSettlement") is True
    header_payload = payload
    if document_kind in ("payment_voucher", "goods_receipt") and text(payload.get("transactionNo"), ""):
        header_payload = dict(payload)
        header_payload.pop("transactionNo", None)

    header_rows = [
        ("ผู้รับเงิน/คู่ค้า", payload.get("payeeName")),
    ]
    if document_kind == "payment_voucher" and payload.get("expenseVendorName"):
        header_rows.append((_expense_vendor_label(payload), payload["expenseVendorName"]))
    proof = payload.get("transferProof")
    if document_kind == "payment_voucher" and proof:
        header_rows.append(("โอนเมื่อ / เลขอ้างอิง", f"{proof['date']} · {proof['reference']}"))
    vendor_tax_id = _vendor_tax_id(payload)
    if vendor_tax_id:
        tax_id_label = "เลขบัตรประชาชนผู้รับเงิน" if stock_cost_settlement else "เลขประจำตัวผู้เสียภาษีผู้ขาย"
        header_rows.append((tax_id_label, vendor_tax_id))
    if stock_cost_settlement:
        header_rows.extend([
            ("ที่อยู่ผู้รับเงิน", (payload.get("vendorSnapshot") or {}).get("address")),
            ("วันที่โอนเงินจริง", payload.get("paymentDate") or "........../........../.........."),
        ])
    if document_kind == "goods_receipt" and text(payload.get("receivedDate"), ""):
        header_rows.append(("วันที่รับสินค้าจริง", payload.get("receivedDate")))
    set_ref = payload.get("setRef") or {}
    bills = set_ref.get("bills") if document_kind == "cash_spend_declaration" else None
    if bills:
        header_rows = []
    header_rows.extend(set_reference_rows(payload))
    header_rows.extend(account_rows(payload.get("payeeAccount")))
    header_rows.extend([
        ("ผู้ขอ/ผู้จัดทำ", payload.get("requesterName")),
        ("ชื่อเอกสาร", payload.get("title")),
    ])
    if text(payload.get("transactionNo"), ""):
        if document_kind not in ("payment_voucher", "goods_receipt"):
            header_rows.append(("เลขที่ธุรกรรม", payload.get("transactionNo")))
    header_rows.append(("วัตถุประสงค์ทางธุรกิจ", set_ref.get("businessPurpose") or payload.get("businessPurpose")))
    if bills:
        header_rows.append(("ช่วงวันที่จ่ายเงิน", f"{min(b['date'] for b in bills)} ถึง {max(b['date'] for b in bills)}"))
    story = [
        document_header(header_payload, document_title(payload)),
        detail_grid(header_rows),
        # Kept with a table longer than a page, the heading would leave the first page empty.
        CondPageBreak(45 * mm),
        paragraph("รายการ", "DocHeading"),
    ]
    story[-1].style = copy(story[-1].style)
    story[-1].style.keepWithNext = 0

    if bills:
        return story + [
            certified_bill_table(bills),
            Spacer(1, 4),
            # A signature on a page of its own would not say what was signed.
            KeepTogether([
                totals_table([("รวมทั้งสิ้น (บาท)", set_ref.get("amount"))]),
                Spacer(1, 8),
                _signature_table(payload, stock_cost_settlement),
            ]),
        ]

    item_rows = [[
        paragraph("ลำดับ"), paragraph("รายละเอียด"), paragraph("จำนวน"),
        paragraph("ราคา/หน่วย"), paragraph("ยอดรวม"),
    ]]
    for index, line in enumerate(lines, 1):
        item_rows.append([
            paragraph(index),
            _line_description(line, payload.get("documentKind")),
            paragraph(line.get("quantity")),
            money_paragraph(line.get("unitCost")),
            money_paragraph(line.get("lineTotal")),
        ])
    if len(item_rows) == 1:
        item_rows.append([paragraph("-"), paragraph("ไม่มีรายการ"), paragraph("-"), paragraph("-"), paragraph("-")])

    story.append(styled_table(
        item_rows,
        col_widths=[14 * mm, 84 * mm, 22 * mm, 31 * mm, 31 * mm],
        align_right_cols=[2, 3, 4], compact=bool(proof),
    ))
    story.append(Spacer(1, 2 if proof else 8))
    ending = [_document_totals(payload), Spacer(1, 3 if proof else 14)]
    if stock_cost_settlement:
        ending.append(paragraph("ข้าพเจ้าได้รับเงินตามยอดจ่ายสุทธิข้างต้นแล้ว"))
    ending.append(_signature_table(payload, stock_cost_settlement))
    story.append(KeepTogether(ending))
    return story


def build_document_pdf(payload, output_path):
    build_doc(output_path, document_title(payload), payload, build_document_story(payload), page_size=A4)
    return output_path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()

    with open(args.payload, "r", encoding="utf-8") as handle:
        payload = json.load(handle)

    os.makedirs(args.output_dir, exist_ok=True)
    document_kind = payload.get("documentKind") or "document"
    output_path = os.path.join(args.output_dir, f"01_{document_kind}.pdf")
    build_document_pdf(payload, output_path)

    result = [{
        "name": os.path.basename(output_path),
        "path": f"pdf/{os.path.basename(output_path)}",
        "absolutePath": output_path,
        "size": os.path.getsize(output_path),
        "pageCount": pdf_page_count(output_path),
        "annexedRawFiles": 0,
    }]
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
