#!/usr/bin/env python3
import argparse
import json
import os
import tempfile

from pypdf import PdfReader, PdfWriter
from reportlab.lib.units import mm

from generate_workflow_document_pdf import DOCUMENT_KIND_LABELS
from pdf_common import (
    FORM_PAGES_KEY,
    annexes_of,
    append_pdf,
    append_raw_annexes,
    attachment_no,
    build_doc,
    build_note_annex,
    detail_grid,
    document_header,
    opened_pdf,
    paragraph,
    styled_table,
    replacing,
)

WORKFLOW_STEP_STATUS_LABELS = {
    "not_started": "ยังไม่เริ่ม",
    "in_progress": "กำลังดำเนินการ",
    "completed": "เสร็จสิ้น",
    "blocked": "รอขั้นตอนก่อนหน้า",
}

# Distinct from WORKFLOW_STEP_STATUS_LABELS above: a *transaction*'s own status
# only ever takes two values (in_progress/completed) and must mirror the label
# a transaction gets in forms/workflow.logic.browser.js's TRANSACTION_STATUS_LABELS
# ("เสร็จสมบูรณ์" for a completed transaction) — not the step-status label
# ("เสร็จสิ้น") that a completed *step* gets. The two used to be conflated
# here, so a completed transaction's own summary row printed a different word
# than the page showing the same state.
TRANSACTION_STATUS_LABELS = {
    "in_progress": "กำลังดำเนินการ",
    "completed": "เสร็จสมบูรณ์",
}

# DOCUMENT_KIND_LABELS (imported above) only covers the five lightweight
# document kinds generate_workflow_document_pdf.py itself renders. A workflow
# transaction's steps/childDocuments can also reference expense_request and
# substitute_receipt, each with its own dedicated PDF generator, so the two
# labels below are added here purely for this packet's summary tables. They
# mirror DOCUMENT_TYPE_DEFINITIONS in forms/workflow.logic.js.
ALL_DOCUMENT_KIND_LABELS = {
    **DOCUMENT_KIND_LABELS,
    "expense_request": "ใบเบิกค่าใช้จ่าย",
    "substitute_receipt": "ใบรับรองแทนใบเสร็จรับเงิน",
}


def document_kind_label(document_kind):
    return ALL_DOCUMENT_KIND_LABELS.get(document_kind, document_kind or "-")


def step_status_label(status):
    return WORKFLOW_STEP_STATUS_LABELS.get(status, status or "-")


def transaction_status_label(status):
    return TRANSACTION_STATUS_LABELS.get(status, status or "-")


def build_step_table(steps):
    rows = [[paragraph("ลำดับ"), paragraph("ประเภทเอกสาร"), paragraph("สถานะ")]]
    for index, step in enumerate(steps, 1):
        label = step.get("label") or document_kind_label(step.get("documentKind"))
        rows.append([
            paragraph(index),
            paragraph(label),
            paragraph(step_status_label(step.get("workflowStatus"))),
        ])
    if len(rows) == 1:
        rows.append([paragraph("-"), paragraph("ไม่มีขั้นตอนใน Workflow นี้"), paragraph("-")])
    return styled_table(rows, compact=True, col_widths=[16 * mm, 120 * mm, 46 * mm])


def build_child_document_table(child_documents):
    rows = [[paragraph("ประเภทเอกสาร"), paragraph("เลขที่เอกสาร"), paragraph("สถานะ")]]
    for doc in child_documents:
        label = document_kind_label(doc.get("documentKind"))
        status = doc.get("statusLabel") or doc.get("status") or "-"
        rows.append([
            paragraph(label),
            paragraph(doc.get("documentNo")),
            paragraph(status),
        ])
    if len(rows) == 1:
        rows.append([paragraph("-"), paragraph("ยังไม่มีเอกสารในธุรกรรมนี้"), paragraph("-")])
    return styled_table(rows, compact=True, col_widths=[70 * mm, 56 * mm, 56 * mm])


def evidence_table(files):
    rows = [[paragraph(text) for text in ("เลขไฟล์แนบ", "เอกสาร", "ชื่อไฟล์", "ตรวจไฟล์")]]
    for item in files:
        rows.append([
            paragraph(item["attachmentNo"]),
            paragraph(item["documentNo"]),
            paragraph(item["name"]),
            paragraph(item.get("reason") or "ครบ"),
        ])
    if len(rows) == 1:
        rows.append([paragraph("-"), paragraph("-"), paragraph("ยังไม่มีไฟล์หลักฐาน"), paragraph("-")])
    return styled_table(rows, compact=True, col_widths=[24 * mm, 40 * mm, 72 * mm, 46 * mm])


def completeness_note(files, problems):
    if not problems:
        return f"หลักฐานอยู่ครบ {len(files)} ไฟล์"
    names = ", ".join(f"{item['name']} ({item['reason']})" for item in problems[:20])
    more = f" และอีก {len(problems) - 20} ไฟล์" if len(problems) > 20 else ""
    return f"ชุดเอกสารยังไม่สมบูรณ์ มีปัญหา {len(problems)} ไฟล์: {names}{more}"


def build_packet_story(transaction, child_documents, files=(), problems=()):
    template_snapshot = transaction.get("templateSnapshot") or {}
    steps = transaction.get("steps") or []

    return [
        document_header({**transaction, "documentNo": transaction.get("transactionNo")}, "ชุดรวมเอกสาร Workflow"),
        detail_grid([
            ("ชื่อธุรกรรม", transaction.get("title")),
            ("Template", template_snapshot.get("name")),
            ("เดือนบัญชี", transaction.get("accountingMonth")),
            ("สถานะธุรกรรม", transaction_status_label(transaction.get("status"))),
        ]),
        paragraph("ความครบถ้วนของชุดเอกสาร", "DocHeading"),
        paragraph(completeness_note(files, problems)),
        paragraph("ขั้นตอนเอกสารตามลำดับ", "DocHeading"),
        build_step_table(steps),
        paragraph("เอกสารย่อยของธุรกรรมนี้", "DocHeading"),
        build_child_document_table(child_documents),
        paragraph("รายการไฟล์หลักฐาน", "DocHeading"),
        evidence_table(files),
    ]


def is_audit_packet(file_entry):
    return os.path.basename(file_entry.get("absolutePath") or file_entry.get("name") or "").endswith("_audit-packet.pdf")


def append_child(writer, child, temp_dir, mark_gaps=False):
    """Adds one document and its evidence, drawn from the stored files and not from the
    document's own packet: that one may carry an older summary page. Returns every
    evidence file and the PDF files of the document that could not be added. `mark_gaps`
    puts a page in the place of each of those, for a packet without a summary page."""
    problems = []
    evidence_included = False
    forms = [entry for entry in child.get("pdfFiles") or [] if not is_audit_packet(entry)]
    if not forms:
        problems.append({"name": f"PDF ของ {child.get('documentNo') or document_kind_label(child.get('documentKind'))}", "reason": "ไม่พบไฟล์"})
    for entry in forms:
        path = entry.get("absolutePath") or ""
        try:
            with opened_pdf(path) as reader:
                form_pages = int((reader.metadata or {}).get(FORM_PAGES_KEY) or 0)
                pages = list(reader.pages)
                if not pages:
                    raise ValueError("no pages")
                for page in pages[:form_pages or len(pages)]:
                    writer.add_page(page)
            # A certificate made before the page count was stored already carries its evidence.
            evidence_included = evidence_included or (child.get("documentKind") == "substitute_receipt" and not form_pages)
        except Exception:
            problems.append({"name": entry.get("name") or os.path.basename(path), "reason": "เปิดไฟล์ PDF ไม่ได้" if os.path.isfile(path) else "ไม่พบไฟล์"})
    for index, item in enumerate(problems if mark_gaps else []):
        gap_path = os.path.join(temp_dir, f"gap-{len(writer.pages)}-{index}.pdf")
        note = f"{item['reason']} หน้านี้ใช้แทนเอกสารที่ขาด ชุดเอกสารนี้ยังไม่สมบูรณ์ กรุณาตรวจสอบไฟล์ {item['name']}"
        build_note_annex(gap_path, child, item["name"], "", item["reason"], note)
        append_pdf(writer, gap_path)

    annexes = annexes_of(child, "", child.get("annexes") or [])
    evidence = append_raw_annexes(PdfWriter() if evidence_included else writer, child, annexes, temp_dir)
    reasons = {item["name"]: item["reason"] for item in evidence}
    files = [{
        "name": name,
        "attachmentNo": attachment_no(name, index),
        "documentNo": child.get("documentNo"),
        "reason": reasons.get(name),
    } for index, (_, name, *_) in enumerate(annexes, 1)]
    return files, [{"documentNo": child.get("documentNo"), **item} for item in problems], evidence


def build_packet_pdf(transaction, child_documents, output_path, summary_page=True):
    """The packet of a monthly set has no summary page: it starts with the first document.
    What is missing is in the result, and a page in its place says so."""
    packet_payload = {**transaction, "documentNo": transaction.get("transactionNo")}
    step_order = {
        step.get("stepId"): index
        for index, step in enumerate(transaction.get("steps") or [])
    }
    ordered_children = sorted(
        child_documents,
        key=lambda child: (step_order.get(child.get("workflowStepId"), 999999), child.get("documentNo") or ""),
    )

    # Each document followed by its evidence, with one checklist in front unless told otherwise.
    files, problems = [], []
    with tempfile.TemporaryDirectory() as temp_dir:
        writer = PdfWriter()
        for child in ordered_children:
            child_files, document_problems, evidence_problems = append_child(writer, child, temp_dir, mark_gaps=not summary_page)
            files.extend(child_files)
            problems.extend(document_problems + evidence_problems)

        if summary_page:
            cover_path = os.path.join(temp_dir, "workflow-summary.pdf")
            build_doc(
                cover_path,
                "ชุดรวมเอกสาร Workflow",
                packet_payload,
                build_packet_story(transaction, ordered_children, files, problems),
            )
            for index, page in enumerate(PdfReader(cover_path).pages):
                writer.insert_page(page, index)
        page_count = len(writer.pages)
        with replacing(output_path) as part:
            writer.write(part)
    return {"pageCount": page_count, "evidenceFileCount": len(files), "problemFiles": problems}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    with open(args.payload, "r", encoding="utf-8") as handle:
        payload = json.load(handle)

    transaction = payload.get("transaction") or {}
    child_documents = payload.get("childDocuments") or []

    output_dir = os.path.dirname(args.output)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    metadata = build_packet_pdf(transaction, child_documents, args.output, payload.get("summaryPage", True))

    result = {
        "name": os.path.basename(args.output),
        "path": f"pdf/{os.path.basename(args.output)}",
        "absolutePath": args.output,
        "size": os.path.getsize(args.output),
        **metadata,
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
