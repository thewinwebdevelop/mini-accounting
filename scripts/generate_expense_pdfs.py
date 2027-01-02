#!/usr/bin/env python3
import argparse
import json
import os
from copy import copy

from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, Spacer, TableStyle

from pdf_common import (
    document_header, detail_grid, totals_table, signature_table as shared_signatures, approver_role,
    account_rows, approver_signer, configured_signer, prints_signers, submitted_signer,
    amount,
    baht,
    build_audit_packet_with_annexes,
    build_doc,
    evidence_rows, file_names,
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
        return story + bill_tables(payload) + [reimbursement_summary(payload), signature_table(payload)]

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
            paragraph(", ".join(line.get("attachmentNos") or []) or "-"),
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


def build_audit_story(payload, raw_dir):
    totals = payload.get("totals") or {}
    evidence = payload.get("evidence") or {}
    raw_files = payload.get("rawFiles") or []
    story = [
        document_header(payload, "ชุดรวมส่งตรวจเอกสารเบิกจ่าย"),
        detail_grid([
            ("ชื่อแฟ้ม", os.path.basename(payload.get("folderPath") or "")),
            ("ประเภทคำขอ", payload.get("requestTypeLabel")),
            ("ยอดจ่ายสุทธิ", f"{baht(totals.get('netPayment'))} บาท"),
            ("โฟลเดอร์ raw", "raw/"),
            ("จำนวนไฟล์หลักฐาน", f"{len(raw_files)} ไฟล์"),
        ]),
        Paragraph("รายการเอกสารในชุดรวม", styles["DocHeading"]),
        styled_table(
            [[paragraph("รหัส"), paragraph("เอกสาร"), paragraph("สถานะ"), paragraph("ไฟล์อ้างอิง")]]
            + [[
                paragraph("FORM"),
                paragraph("ใบเบิกจ่ายค่าใช้จ่าย"),
                paragraph("มี"),
                paragraph("01_ใบเบิกจ่าย.pdf"),
            ]]
            + evidence_rows(payload),
            col_widths=[16 * mm, 58 * mm, 30 * mm, 78 * mm],
        ),
        Paragraph("Tax & Accounting Review เบื้องต้น", styles["DocHeading"]),
        styled_table([
            [paragraph("รายการตรวจ"), paragraph("ผลตรวจ"), paragraph("หมายเหตุ")],
            [paragraph("รายจ่ายเกี่ยวข้องกับกิจการ"), paragraph("รอตรวจ"), paragraph("ตรวจจากวัตถุประสงค์และหลักฐาน raw")],
            [paragraph("ใบกำกับภาษีเต็มรูปครบถ้วน"), paragraph(evidence.get("fullTaxInvoice", {}).get("status", "รอตรวจ")), paragraph("ตรวจชื่อผู้ซื้อ เลขผู้เสียภาษี สาขา เลขที่ วันที่ รายการ และ VAT")],
            [paragraph("หลักฐานชำระเงินครบ"), paragraph("รอตรวจ"), paragraph("ตรวจสลิปจ่ายผู้ขาย/โอนคืนพนักงานตามประเภทคำขอ")],
            [paragraph("หัก ณ ที่จ่าย"), paragraph("รอตรวจ"), paragraph("พิจารณาจากประเภทค่าใช้จ่ายและผู้รับเงิน")],
            [paragraph("ไฟล์ raw ถูกจัดเก็บ"), paragraph("มี" if raw_files else "รอดำเนินการ"), paragraph(file_names(raw_files) if raw_files else "ยังไม่มีไฟล์ raw")],
        ], col_widths=[55 * mm, 32 * mm, 95 * mm]),
        Paragraph("สารบัญไฟล์ raw", styles["DocHeading"]),
    ]

    raw_rows = [[paragraph("ลำดับ"), paragraph("ชื่อไฟล์"), paragraph("สถานะ")]]
    for index, file_name in enumerate(raw_files, 1):
        raw_path = os.path.join(raw_dir, file_name)
        raw_rows.append([
            paragraph(index),
            paragraph(file_name),
            paragraph("พบไฟล์" if os.path.exists(raw_path) else "ไม่พบไฟล์"),
        ])
    if len(raw_rows) == 1:
        raw_rows.append([paragraph("-"), paragraph("ยังไม่มีไฟล์ raw"), paragraph("รอดำเนินการ")])
    story.append(styled_table(raw_rows, col_widths=[18 * mm, 122 * mm, 42 * mm]))
    story.extend([
        Spacer(1, 6),
        Paragraph(
            "หมายเหตุ: PDF ชุดรวมนี้เป็นแฟ้มสรุปสำหรับส่งตรวจและอ้างอิงไฟล์หลักฐานดิบ "
            "ไม่ทดแทนการเก็บใบกำกับภาษี/ใบเสร็จต้นฉบับตามรูปแบบที่ได้รับมา",
            styles["DocSmall"],
        ),
    ])
    return story


def build_reimbursement_outputs(payload, output_dir, raw_dir):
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
        audit_story_builder=build_audit_story,
    )
    return [reimbursement_path, audit_path], {audit_path: audit_metadata}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--raw-dir", required=True)
    args = parser.parse_args()

    with open(args.payload, "r", encoding="utf-8") as handle:
        payload = json.load(handle)

    os.makedirs(args.output_dir, exist_ok=True)
    if payload.get("documentKind") == "substitute_receipt":
        output_paths, metadata_by_path = build_substitute_receipt_outputs(payload, args.output_dir, args.raw_dir)
    else:
        output_paths, metadata_by_path = build_reimbursement_outputs(payload, args.output_dir, args.raw_dir)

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
