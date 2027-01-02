#!/usr/bin/env python3
import argparse
import json
import os
from copy import copy

from reportlab.lib.units import mm
from reportlab.platypus import KeepTogether, Paragraph, Spacer, TableStyle

from pdf_common import (
    document_header, detail_grid, totals_table, signature_table as shared_signatures, approver_role,
    account_rows, approver_signer, configured_signer, prints_signers, submitted_signer,
    amount,
    baht,
    build_audit_packet_with_annexes,
    build_doc,
    money_paragraph,
    paragraph,
    pdf_page_count,
    styled_table,
    styles,
)
from substitute_receipt_pdf import build_substitute_receipt_outputs


def signature_table(payload):
    if prints_signers(payload):
        return shared_signatures([
            submitted_signer(payload, "ผู้ขอเบิก", payload.get("requesterName"), payload.get("requesterRole")),
            configured_signer(payload, "ผู้ตรวจเอกสารบัญชี", "reviewer"), approver_signer(payload),
        ], compact=True)
    return shared_signatures([
        ("ผู้ขอเบิก", payload.get("requesterName")),
        ("ผู้ตรวจเอกสารบัญชี", ""), approver_role(payload), ("ผู้จ่ายเงิน", ""),
    ], compact=True)


def build_reimbursement_story(payload):
    lines = payload.get("expenseLines") or []
    story = [
        document_header(payload, "ใบเบิกจ่ายค่าใช้จ่าย"),
        detail_grid([
            ("ผู้ขอเบิก", payload.get("requesterName")),
            ("ผู้รับเงิน/ผู้ขาย", payload.get("paymentTargetName")),
            ("ประเภทคำขอ", payload.get("requestTypeLabel")),
            ("วัตถุประสงค์ทางธุรกิจ", payload.get("businessPurpose")),
            *([
                ("ชื่อชุด", payload.get("requestTitle")),
                ("เดือนบัญชี / จำนวนบิล", f"{payload.get('accountingMonth') or '-'} / {len(lines)} บิล"),
                *([("Ref ID", payload["expenseSet"]["refId"])] if payload["expenseSet"].get("refId") else []),
            ] if payload.get("expenseSet") else []),
            *account_rows(payload.get("requesterAccount")),
        ]),
        paragraph("รายการค่าใช้จ่าย", "DocHeading"),
    ]

    if payload.get("expenseSet"):
        # Kept with a table longer than a page, the heading would leave the first page empty.
        story[-1].style = copy(story[-1].style)
        story[-1].style.keepWithNext = 0
        # A signature on a page of its own would not say what was signed.
        return story + bill_tables(payload) + [KeepTogether([reimbursement_summary(payload), signature_table(payload)])]

    # Not every entry channel asks for a category. Show the column only when there is one.
    has_category = any(str(line.get("category") or "").strip() for line in lines)
    expense_rows = [[
        paragraph("ลำดับ"),
        paragraph("วันที่"),
        *([paragraph("หมวด")] if has_category else []),
        paragraph("รายละเอียด"),
        paragraph("ก่อน VAT"),
        paragraph("VAT"),
        paragraph("หัก ณ ที่จ่าย"),
        paragraph("จ่ายสุทธิ"),
    ]]
    for index, line in enumerate(lines, 1):
        gross = amount(line.get("amountBeforeVat")) + amount(line.get("vatAmount"))
        net = gross - amount(line.get("withholdingTax"))
        expense_rows.append([
            paragraph(index),
            paragraph(line.get("date")),
            *([paragraph(line.get("category"))] if has_category else []),
            paragraph(line.get("description")),
            money_paragraph(line.get("amountBeforeVat")),
            money_paragraph(line.get("vatAmount")),
            money_paragraph(line.get("withholdingTax")),
            money_paragraph(net),
        ])

    story.extend([
        styled_table(
            expense_rows,
            col_widths=[width * mm for width in ((12, 24, 28, 31, 23, 20, 21, 23) if has_category else (12, 24, 59, 23, 20, 21, 23))],
            align_right_cols=[4, 5, 6, 7] if has_category else [3, 4, 5, 6],
            compact=True,
        ),
        reimbursement_summary(payload),
        signature_table(payload),
    ])
    return story


def bill_tables(payload):
    """One row per bill of a set, then the total of each category."""
    # Files shown with another document of the set are numbered there, not here.
    here = {item.get("attachmentNo") for item in payload["expenseSet"].get("evidence") or []
            if item.get("showOn") == "expense_request"}
    rows = [[paragraph(label) for label in (
        "ลำดับ", "วันที่", "หมวด", "จุดประสงค์", "ผู้ขาย", "เลขบิล", "ยอดจ่าย", "หมายเหตุ", "ไฟล์แนบ")]]
    for index, line in enumerate(payload.get("expenseLines") or [], 1):
        rows.append([
            paragraph(index),
            paragraph(line.get("date")),
            paragraph(line.get("category")),
            paragraph(line.get("purpose")),
            paragraph(line.get("vendor")),
            paragraph(line.get("billNo") or "-"),
            money_paragraph(line.get("paidAmount")),
            paragraph(line.get("note") or "-"),
            paragraph(", ".join(no for no in line.get("attachmentNos") or [] if no in here) or "-"),
        ])
    totals = [[paragraph("หมวด"), paragraph("จำนวนบิล"), paragraph("ยอดจ่าย")]] + [
        [paragraph(row.get("category")), paragraph(row.get("billCount")), money_paragraph(row.get("amount"))]
        for row in payload["expenseSet"].get("categoryTotals") or []
    ]
    bills = styled_table(rows, col_widths=[width * mm for width in (10, 19, 21, 30, 28, 22, 18, 17, 17)],
                         align_right_cols=[6], compact=True)
    # Nine columns need the room that wider tables leave empty.
    bills.setStyle(TableStyle([("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3)]))
    return [
        bills,
        paragraph("สรุปยอดแยกหมวด", "DocHeading"),
        styled_table(totals, col_widths=[92 * mm, 40 * mm, 50 * mm], align_right_cols=[2], compact=True),
    ]


def reimbursement_summary(payload):
    totals = payload.get("totals") or {}
    return totals_table([
        ("ยอดก่อน VAT", totals.get("amountBeforeVat")),
        ("VAT", totals.get("vatAmount")),
        ("ยอดรวม", totals.get("grossAmount")),
        ("หัก ณ ที่จ่าย", totals.get("withholdingTax")),
        ("ยอดจ่ายสุทธิ (บาท)", totals.get("netPayment")),
    ])


def build_reimbursement_outputs(payload, output_dir, raw_dir, groups=None):
    reimbursement_path = os.path.join(output_dir, "01_ใบเบิกจ่าย.pdf")
    audit_path = os.path.join(output_dir, "02_ชุดรวมส่งตรวจ_audit-packet.pdf")

    build_doc(
        reimbursement_path,
        "ใบเบิกจ่ายค่าใช้จ่าย",
        payload,
        build_reimbursement_story(payload),
    )
    audit_metadata = build_audit_packet_with_annexes(
        audit_path,
        payload,
        raw_dir,
        reimbursement_path,
        groups,
    )
    return [reimbursement_path, audit_path], {audit_path: audit_metadata}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--raw-dir", required=True)
    parser.add_argument("--annexes", type=json.loads)
    args = parser.parse_args()

    with open(args.payload, "r", encoding="utf-8") as handle:
        payload = json.load(handle)

    os.makedirs(args.output_dir, exist_ok=True)
    if payload.get("documentKind") == "substitute_receipt":
        output_paths, metadata_by_path = build_substitute_receipt_outputs(payload, args.output_dir, args.raw_dir, args.annexes)
    else:
        output_paths, metadata_by_path = build_reimbursement_outputs(payload, args.output_dir, args.raw_dir, args.annexes)

    result = []
    for file_path in output_paths:
        metadata = {
            "name": os.path.basename(file_path),
            "path": f"pdf/{os.path.basename(file_path)}",
            "absolutePath": file_path,
            "size": os.path.getsize(file_path),
            "pageCount": pdf_page_count(file_path),
            "annexedRawFiles": 0,
        }
        metadata.update(metadata_by_path.get(file_path, {}))
        result.append(metadata)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
