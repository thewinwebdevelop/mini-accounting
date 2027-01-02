import logging
import os
import re
import tempfile
from copy import copy
from datetime import datetime, timedelta, timezone
from xml.sax.saxutils import escape, unescape
from decimal import Decimal, InvalidOperation

from pypdf import PdfReader, PdfWriter
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle


def _configure_thai_shaping():
    """Enable Thai mark positioning without replacing text with private glyphs.

    ReportLab's HarfBuzz integration enables ``ccmp`` by default. Sarabun's
    ``ccmp`` rule decomposes SARA AM and emits private glyph aliases, which
    makes otherwise searchable PDF text appear corrupted to extractors. The
    ``mark``/``mkmk`` positioning rules are sufficient for Thai stacking here;
    disabling only ``ccmp`` keeps the original text mapping while retaining
    the visual mark placement we need.
    """
    try:
        import reportlab.platypus.paragraph as paragraph_module
        from reportlab.pdfbase import ttfonts
    except ImportError:
        return False
    if not getattr(ttfonts, "uharfbuzz", None):
        return False

    shape_frag_word = ttfonts.shapeFragWord

    def thai_shape_frag_word(word):
        return shape_frag_word(
            word,
            features={"kern": True, "liga": True, "dlig": True, "ccmp": False},
        )

    paragraph_module.shapeFragWord = thai_shape_frag_word
    return True


THAI_SHAPING_AVAILABLE = _configure_thai_shaping()


COMPANY = {
    "name": "หจก.สวีทเฮาส์",
    "tax_id": "กรุณาระบุเลขประจำตัวผู้เสียภาษี",
    "branch": "สำนักงานใหญ่",
    "address": "",
}

BRAND = colors.HexColor("#193b59")
BRAND_2 = colors.HexColor("#2275a5")
ACCENT = colors.HexColor("#2275a5")
LINE = colors.HexColor("#dce5ed")
SOFT = colors.HexColor("#f1f6fa")
WARN_SOFT = colors.HexColor("#fffbeb")
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

logging.getLogger("pypdf").setLevel(logging.CRITICAL)


def register_font():
    font_dir = os.path.join(os.path.dirname(__file__), "fonts")
    if os.path.exists(os.path.join(font_dir, "Sarabun-Regular.ttf")):
        pdfmetrics.registerFont(TTFont("DocThai", os.path.join(font_dir, "Sarabun-Regular.ttf")))
        pdfmetrics.registerFont(TTFont("DocThaiBold", os.path.join(font_dir, "Sarabun-SemiBold.ttf")))
        pdfmetrics.registerFontFamily("DocThai", normal="DocThai", bold="DocThaiBold", italic="DocThai", boldItalic="DocThaiBold")
        return "DocThai"
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/System/Library/Fonts/Supplemental/Thonburi.ttc",
        "/System/Library/Fonts/ThonburiUI.ttc",
    ]
    for font_path in candidates:
        if os.path.exists(font_path):
            pdfmetrics.registerFont(TTFont("DocThai", font_path))
            return "DocThai"
    return "Helvetica"


FONT = register_font()
BOLD_FONT = "DocThaiBold" if "DocThaiBold" in pdfmetrics.getRegisteredFontNames() else FONT
styles = getSampleStyleSheet()
styles.add(ParagraphStyle(
    name="DocTitle",
    fontName=BOLD_FONT,
    fontSize=18,
    leading=24,
    textColor=BRAND,
    alignment=TA_RIGHT,
    spaceAfter=8,
    shaping=1,
))
styles.add(ParagraphStyle(
    name="DocHeading",
    fontName=BOLD_FONT,
    fontSize=10.5,
    leading=15,
    textColor=BRAND,
    spaceBefore=12,
    spaceAfter=7,
    keepWithNext=True,
    shaping=1,
))
styles.add(ParagraphStyle(
    name="DocBody",
    fontName=FONT,
    fontSize=9.5,
    leading=14,
    textColor=BRAND,
    shaping=1,
))
styles.add(ParagraphStyle(
    name="DocSmall",
    fontName=FONT,
    fontSize=8,
    leading=11,
    textColor=colors.HexColor("#52606d"),
    shaping=1,
))
styles.add(ParagraphStyle(
    name="DocMoney",
    fontName=FONT,
    fontSize=9,
    leading=13,
    alignment=TA_RIGHT,
    shaping=1,
))
styles.add(ParagraphStyle(name="DocHeader", parent=styles["DocSmall"], fontName=BOLD_FONT, textColor=BRAND_2))
styles.add(ParagraphStyle(name="DocCompany", parent=styles["DocBody"], fontName=BOLD_FONT, fontSize=14, leading=19, spaceAfter=5))
styles.add(ParagraphStyle(name="DocTotal", parent=styles["DocMoney"], fontName=BOLD_FONT, fontSize=19, leading=26, textColor=ACCENT))
styles.add(ParagraphStyle(name="DocCenter", parent=styles["DocBody"], alignment=TA_CENTER))
styles.add(ParagraphStyle(name="DocCaptionCenter", parent=styles["DocSmall"], alignment=TA_CENTER))


def _plain_paragraph_text(value):
    value = re.sub(r"<br\s*/?>", "\n", str(value or ""), flags=re.IGNORECASE)
    value = re.sub(r"<[^>]+>", "", value)
    return unescape(value).strip()


def _collect_story_text(value):
    if isinstance(value, Paragraph):
        text_value = _plain_paragraph_text(value.text)
        return [text_value] if text_value else []
    if isinstance(value, Table):
        result = []
        for cell in getattr(value, "_cellvalues", []):
            result.extend(_collect_story_text(cell))
        return result
    if isinstance(value, (list, tuple)):
        result = []
        for item in value:
            result.extend(_collect_story_text(item))
        return result
    return []


def _draw_logical_text_layer(canvas, logical_text, page_height):
    if not logical_text:
        return
    # The render mode outlives the text object, so keep it away from the visible footer.
    canvas.saveState()
    line_index = 0
    for value in logical_text:
        for line in value.splitlines() or [""]:
            # Keep each line in its own text object and give extractors enough
            # vertical separation to preserve the original Thai string order.
            # Render mode 3 makes this accessibility/search layer invisible.
            y = 1 + (line_index % max(1, int(page_height // 10))) * 10
            text_object = canvas.beginText(1, y)
            text_object.setFont(FONT, 8)
            text_object.setTextRenderMode(3)
            if line:
                text_object.textOut(line)
            text_object.textLine()
            canvas.drawText(text_object)
            line_index += 1
    canvas.restoreState()


def text(value, fallback="-"):
    value = "" if value is None else str(value).strip()
    return value or fallback


def document_no(payload):
    return payload.get("requestNo") or payload.get("receiptNo") or payload.get("documentNo")


def amount(value):
    try:
        return Decimal(str(value or "0").replace(",", ""))
    except InvalidOperation:
        return Decimal("0")


def baht(value):
    return f"{amount(value):,.2f}"


def paragraph(value, style="DocBody"):
    return Paragraph(escape(text(value)).replace("\n", "<br/>"), styles[style])


def blank_paragraph(value="", style="DocBody"):
    value = "" if value is None else str(value).strip()
    return Paragraph(escape(value).replace("\n", "<br/>") or "&nbsp;", styles[style])


def money_paragraph(value):
    return Paragraph(baht(value), styles["DocMoney"])


def company_info(payload):
    company = payload.get("company") or {}
    return {
        "name": text(company.get("legalName"), COMPANY["name"]),
        "tax_id": text(company.get("taxId"), COMPANY["tax_id"]),
        "branch": text(company.get("branch"), COMPANY["branch"]),
        "address": text(company.get("address"), COMPANY["address"]),
    }


def build_doc(path, title, payload, story, page_size=A4, footer_label=None):
    company = company_info(payload)
    logical_text = _collect_story_text(story)
    doc = SimpleDocTemplate(
        path,
        pagesize=page_size,
        rightMargin=14 * mm,
        leftMargin=14 * mm,
        topMargin=17 * mm,
        bottomMargin=18 * mm,
        title=f"{text(document_no(payload), '')} {title}",
        author=company["name"],
    )

    def footer(canvas, document):
        page_width, page_height = page_size
        canvas.saveState()
        _draw_logical_text_layer(canvas, logical_text, page_height)
        canvas.setFillColor(ACCENT)
        canvas.rect(14 * mm, page_height - 10 * mm, 16 * mm, 1.2 * mm, fill=1, stroke=0)
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.5)
        canvas.line(14 * mm, 14 * mm, page_width - 14 * mm, 14 * mm)
        canvas.setFont(FONT, 7)
        canvas.setFillColor(colors.HexColor("#52606d"))
        if document.page > 1:
            canvas.drawRightString(page_width - 14 * mm, page_height - 10 * mm, title)
        canvas.drawString(14 * mm, 9 * mm, footer_label or text(document_no(payload), company["name"]))
        canvas.drawRightString(page_width - (14 * mm), 9 * mm, f"หน้า {document.page}")
        canvas.restoreState()

    doc.build(story, onFirstPage=footer, onLaterPages=footer)


def pdf_page_count(path):
    return len(PdfReader(path).pages)


def append_pdf(writer, path):
    reader = PdfReader(path)
    for page in reader.pages:
        writer.add_page(page)


def styled_table(rows, col_widths=None, header=True, align_right_cols=None, header_shade=True, compact=False):
    # Paragraphs own their color and alignment; TableStyle alone cannot style them.
    rows = [list(row) for row in rows]
    for row_index, row in enumerate(rows):
        for col_index, cell in enumerate(row):
            if isinstance(cell, Paragraph):
                style = copy(styles["DocHeader"] if header and row_index == 0 else cell.style)
                if compact:
                    style.fontSize = min(style.fontSize, 9)
                    style.leading = 12
                if col_index in (align_right_cols or []):
                    style.alignment = TA_RIGHT
                row[col_index] = Paragraph(cell.text, style)
    table = Table(rows, colWidths=col_widths, repeatRows=1 if header else 0, hAlign="LEFT")
    commands = [
        ("FONTNAME", (0, 0), (-1, -1), FONT),
        ("FONTSIZE", (0, 0), (-1, -1), 8),
        ("LEADING", (0, 0), (-1, -1), 11),
        ("LINEBELOW", (0, 0), (-1, -1), 0.35, LINE),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 7),
        ("RIGHTPADDING", (0, 0), (-1, -1), 7),
        ("TOPPADDING", (0, 0), (-1, -1), 4 if compact else 7),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4 if compact else 7),
    ]
    if header and header_shade:
        commands.extend([
            ("BACKGROUND", (0, 0), (-1, 0), SOFT),
            ("LINEBELOW", (0, 0), (-1, 0), 0.8, ACCENT),
        ])
    for col in align_right_cols or []:
        commands.append(("ALIGN", (col, 1 if header else 0), (col, -1), "RIGHT"))
    table.setStyle(TableStyle(commands))
    return table


def kv_table(rows):
    wrapped = [[paragraph(label, "DocSmall"), paragraph(value)] for label, value in rows]
    table = styled_table(wrapped, col_widths=[48 * mm, 134 * mm], header=False)
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (0, -1), SOFT),
        ("TEXTCOLOR", (0, 0), (0, -1), BRAND),
    ]))
    return table


# The status names of a document that was sent for approval.
SENT_STATUSES = {"pending_approval", "submitted", "approved", "received", "completed"}


def prints_signers(payload):
    """False for documents sent before names and dates were printed. They keep their layout."""
    return payload.get("signers") is not None or payload.get("status") not in SENT_STATUSES


def signature_date(value):
    """The day in Thailand. Plain dates stay as they are; an unknown date stays blank."""
    value = text(value, "")
    if "T" not in value:
        return value
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone(timedelta(hours=7))).date().isoformat()


def submitted_signer(payload, role, name, position):
    """Who wrote the document signs on the day it was sent for approval."""
    return (role, name, position, signature_date(payload.get("submittedAt")))


def configured_signer(payload, role, key, date=""):
    signer = (payload.get("signers") or {}).get(key) or {}
    return (role, signer.get("name"), signer.get("position"), signature_date(date or signer.get("reviewedAt")))


def approver_signer(payload):
    return (*approver_role(payload), signature_date(payload.get("approvedAt")))


def set_reference_rows(payload):
    """The request of a monthly set, as repeated on its later documents."""
    ref = payload.get("setRef") or {}
    return [(label, value) for label, value in [
        ("อ้างอิงใบเบิก", ref.get("requestNo")), ("Ref ID", ref.get("refId")),
    ] if value]


def account_rows(account):
    if not account:
        return []
    return [("บัญชีรับเงินของผู้เบิก", f"{account.get('bankName')} · {account.get('accountName')} · ลงท้าย {account.get('last4')}")]


def certified_bill_table(bills):
    """One row per bill of a set: when it was paid, to whom, for what and the evidence."""
    rows = [[paragraph(label) for label in (
        "ลำดับ", "วันที่", "ผู้รับเงิน", "จุดประสงค์", "เลขบิล", "ยอดจ่าย", "หมายเหตุ", "หลักฐาน")]]
    for index, bill in enumerate(bills, 1):
        rows.append([
            paragraph(index), paragraph(bill.get("date")), paragraph(bill.get("vendor")), paragraph(bill.get("purpose")),
            paragraph(bill.get("billNo") or "-"), money_paragraph(bill.get("paidAmount")), paragraph(bill.get("note") or "-"),
            paragraph(", ".join(bill.get("attachmentNos") or []) or "-"),
        ])
    table = styled_table(rows, col_widths=[width * mm for width in (10, 19, 36, 39, 23, 19, 18, 18)],
                         align_right_cols=[5], compact=True)
    table.setStyle(TableStyle([("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3)]))
    return table


def signature_cell(role, name="", compact=False, date=""):
    signer = text(name, "")
    name_line = f"({signer})" if signer else "(........................................)"
    return [
        Spacer(1, (6 if compact else 10) * mm),
        paragraph("........................................", "DocCaptionCenter"),
        blank_paragraph(name_line, "DocCaptionCenter"),
        paragraph(f"ลงชื่อ{role}", "DocCenter"),
        paragraph(f"วันที่ {date or '........../........../..........'}", "DocCaptionCenter"),
    ]


def approver_role(payload):
    """The approver locked at approval. Blank on documents approved without one."""
    snapshot = payload.get("approverSnapshot") or {}
    return ("ผู้อนุมัติ", snapshot.get("name"), snapshot.get("position"))


def signature_table(roles, width=182 * mm, preparer_position=False, preparer_position_value="", compact=False):
    """Each role is (role, name), (role, name, position) or (role, name, position, date).
    With a date, even an unknown one, a missing position is left to be written by hand."""
    cells = [signature_cell(role, name, compact, *rest[1:]) for role, name, *rest in roles]
    for cell, (_, _, *position) in zip(cells, roles):
        if len(position) == 2 and not position[0]:
            cell.append(paragraph("ตำแหน่ง........................................", "DocCaptionCenter"))
        elif position and position[0]:
            cell.append(paragraph(f"ตำแหน่ง: {position[0]}", "DocCaptionCenter"))
    if preparer_position:
        position = text(preparer_position_value, "")
        cells[0].append(paragraph(f"ตำแหน่ง: {position}" if position else "ตำแหน่ง........................................", "DocCaptionCenter"))
    table = Table([cells],
                  colWidths=[width / len(roles)] * len(roles), hAlign="LEFT")
    table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("TOPPADDING", (0, 0), (-1, -1), 4 if compact else 10),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    return table


def document_header(payload, title, width=182 * mm, subtitle=None, date=None):
    company = company_info(payload)
    left = [paragraph(company["name"], "DocCompany")]
    if company["address"]:
        left.append(paragraph(company["address"], "DocSmall"))
    left.extend([paragraph(f"เลขประจำตัวผู้เสียภาษี {company['tax_id']}", "DocSmall"),
                 paragraph(company["branch"], "DocSmall")])
    title_style = ParagraphStyle("HeaderTitle", parent=styles["DocTitle"], fontSize=16, leading=23)
    right = [Paragraph(escape(title), title_style)]
    if subtitle:
        right.append(Paragraph(escape(subtitle), ParagraphStyle("Subtitle", parent=styles["DocSmall"], alignment=TA_RIGHT)))
    reference = document_no(payload) or payload.get("transactionNo")
    for label, value in [("เลขที่", reference), ("วันที่", date or payload.get("documentDate") or payload.get("receiptDate") or payload.get("requestDate"))]:
        if value:
            right.append(Paragraph(f"{label}  {escape(str(value))}", ParagraphStyle("Meta", parent=styles["DocBody"], alignment=TA_RIGHT)))
    table = Table([[left, right]], colWidths=[width * .51, width * .49], hAlign="LEFT")
    table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (0, 0), 16),
        ("RIGHTPADDING", (1, 0), (1, 0), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 14),
        ("LINEBELOW", (0, 0), (-1, -1), 0.8, ACCENT),
    ]))
    return table


def detail_grid(rows, width=182 * mm):
    cells = [[paragraph(label, "DocSmall"), paragraph(value)] for label, value in rows]
    paired = [cells[i:i + 2] for i in range(0, len(cells), 2)]
    if paired and len(paired[-1]) == 1:
        paired[-1].append("")
    table = Table(paired, colWidths=[width / 2] * 2, hAlign="LEFT")
    table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 16),
        ("TOPPADDING", (0, 0), (-1, -1), 8),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]))
    return table


def totals_table(rows, width=182 * mm, note=""):
    total_text = baht(rows[-1][1])
    total_style = copy(styles["DocTotal"])
    # Keep large amounts on one line, including their two decimal places.
    total_style.fontSize = min(total_style.fontSize,
                              (42 * mm - 12.5) / pdfmetrics.stringWidth(total_text, BOLD_FONT, 1))
    summary = Table([[paragraph(label, "DocSmall"), money_paragraph(value)] for label, value in rows[:-1]] +
                    [[paragraph(rows[-1][0], "DocHeader"), Paragraph(total_text, total_style)]],
                    colWidths=[43 * mm, 42 * mm], hAlign="RIGHT")
    summary.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
        ("BACKGROUND", (0, -1), (-1, -1), SOFT),
        ("LINEABOVE", (0, -1), (-1, -1), .8, ACCENT),
    ]))
    table = Table([[blank_paragraph(note, "DocSmall"), summary]], colWidths=[width - 89 * mm, 89 * mm], hAlign="LEFT")
    table.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "BOTTOM"),
                              ("LEFTPADDING", (0, 0), (-1, -1), 0),
                              ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                              ("TOPPADDING", (0, 0), (-1, -1), 12)]))
    return table


def file_names(files):
    """A table row cannot be taller than a page, and the packet lists every file below."""
    shown = ", ".join(files[:20])
    return f"{shown} และอีก {len(files) - 20} ไฟล์ ตามสารบัญไฟล์ raw" if len(files) > 20 else shown


def evidence_rows(payload):
    evidence = payload.get("evidence") or {}
    rows = []
    for item in evidence.values():
        files = item.get("files") or []
        rows.append([
            paragraph(item.get("ref")),
            paragraph(item.get("label")),
            paragraph(item.get("status")),
            paragraph(file_names(files) if files else "-"),
        ])
    return rows


# Evidence categories of the lightweight workflow documents, which store their
# files by category without a label. The A-codes are the expense request's
# (EVIDENCE_LABELS in forms/expense-request.logic.js); the last three belong to
# the stock-cost voucher and late transfer slips. The web form's single upload
# field has no category, so its files stay "-".
WORKFLOW_EVIDENCE_LABELS = {
    "receipt": "A1: ใบเสร็จรับเงิน",
    "fullTaxInvoice": "A2: ใบกำกับภาษีเต็มรูป",
    "vendorPaymentSlip": "A3: สลิปจ่ายเงินให้ผู้ขาย",
    "reimbursementSlip": "A4: สลิปโอนคืนพนักงาน / หลักฐานบริษัทจ่ายตรง",
    "businessEvidence": "A5: รูปสินค้า / หลักฐานการใช้งานจริง",
    "otherEvidence": "A6: หลักฐานประกอบอื่น",
    "costSummary": "ใบสรุปค่าสินค้าประจำรอบ",
    "transferSlip": "สลิปโอนเงิน",
    "signedVoucher": "ใบสำคัญจ่ายฉบับลงชื่อ",
}


def raw_file_ref(payload, file_name):
    evidence = payload.get("evidence") or {}
    for item in evidence.values():
        if file_name in (item.get("files") or []):
            return f"{item.get('ref', '-')}: {item.get('label', '-')}"
    for key, files in (payload.get("evidenceFiles") or {}).items():
        if any(isinstance(item, dict) and item.get("storedName") == file_name for item in files or []):
            return WORKFLOW_EVIDENCE_LABELS.get(key, "-")
    return "-"


def build_annex_story(payload, file_name, raw_path, status):
    return [
        document_header(payload, "เอกสารแนบท้ายชุดรวมส่งตรวจ"),
        Spacer(1, 10),
        kv_table([
            ("เลขที่เอกสาร", document_no(payload)),
            ("รหัส/ประเภทหลักฐาน", raw_file_ref(payload, file_name)),
            ("ชื่อไฟล์ raw", file_name),
            ("สถานะ", status),
        ]),
        Spacer(1, 8),
    ]


def build_note_annex(path, payload, file_name, raw_path, status, note):
    story = build_annex_story(payload, file_name, raw_path, status)
    story.append(Paragraph(note, styles["DocBody"]))
    build_doc(path, f"เอกสารแนบ {file_name}", payload, story, page_size=A4)


def build_image_annex(path, payload, file_name, raw_path):
    story = build_annex_story(payload, file_name, raw_path, "แนบรูปหลักฐานในหน้านี้")
    image = Image(raw_path)
    # SimpleDocTemplate's frame adds six points of padding on each edge.
    max_width = A4[0] - (28 * mm) - 12
    available_height = A4[1] - (35 * mm) - 12
    heading_height = sum(item.wrap(max_width, available_height)[1] +
                         item.getSpaceBefore() + item.getSpaceAfter() for item in story)
    max_height = max(40 * mm, available_height - heading_height - 12)
    scale = min(max_width / image.imageWidth, max_height / image.imageHeight, 1)
    image.drawWidth = image.imageWidth * scale
    image.drawHeight = image.imageHeight * scale
    image.hAlign = "CENTER"
    story.append(image)
    build_doc(path, f"เอกสารแนบ {file_name}", payload, story, page_size=A4)


def append_raw_annex(writer, payload, raw_dir, file_name, temp_dir):
    raw_path = os.path.join(raw_dir, file_name)
    annex_path = os.path.join(temp_dir, f"annex-{len(writer.pages) + 1}.pdf")
    extension = os.path.splitext(file_name)[1].lower()

    if not os.path.exists(raw_path):
        build_note_annex(
            annex_path,
            payload,
            file_name,
            raw_path,
            "ไม่พบไฟล์ raw",
            "ระบบพบชื่อไฟล์ในสารบัญ แต่ไม่พบไฟล์จริงในโฟลเดอร์ raw กรุณาตรวจสอบก่อนส่งตรวจ",
        )
        append_pdf(writer, annex_path)
        return 1

    if extension == ".pdf":
        build_note_annex(
            annex_path,
            payload,
            file_name,
            raw_path,
            "แนบ PDF ต้นฉบับต่อจากหน้านี้",
            "หน้าถัดไปคือ PDF หลักฐานต้นฉบับตามไฟล์ raw ที่อ้างอิง",
        )
        append_pdf(writer, annex_path)
        try:
            append_pdf(writer, raw_path)
        except Exception:
            fallback_path = os.path.join(temp_dir, f"annex-fallback-{len(writer.pages) + 1}.pdf")
            build_note_annex(
                fallback_path,
                payload,
                file_name,
                raw_path,
                "อ่าน PDF ต้นฉบับไม่ได้",
                "ระบบเก็บไฟล์ raw ไว้แล้ว แต่ไม่สามารถรวมหน้า PDF ต้นฉบับเข้า packet ได้ กรุณาเปิดตรวจจากโฟลเดอร์ raw",
            )
            append_pdf(writer, fallback_path)
        return 1

    if extension in IMAGE_EXTENSIONS:
        try:
            build_image_annex(annex_path, payload, file_name, raw_path)
        except Exception:
            build_note_annex(
                annex_path,
                payload,
                file_name,
                raw_path,
                "แสดงรูป preview ไม่ได้",
                "ระบบเก็บไฟล์ raw ไว้แล้ว แต่ไม่สามารถแสดงรูปใน packet ได้ กรุณาเปิดตรวจจากโฟลเดอร์ raw",
            )
        append_pdf(writer, annex_path)
        return 1

    build_note_annex(
        annex_path,
        payload,
        file_name,
        raw_path,
        "แนบแบบอ้างอิงไฟล์ raw",
        "ไฟล์ประเภทนี้ถูกเก็บไว้ในโฟลเดอร์ raw และระบุชื่อไว้ใน packet แต่ยังไม่รองรับการแสดง preview ใน PDF",
    )
    append_pdf(writer, annex_path)
    return 1


def build_audit_packet_with_annexes(path, payload, raw_dir, form_path, audit_story_builder):
    raw_files = payload.get("rawFiles") or []
    with tempfile.TemporaryDirectory() as temp_dir:
        summary_path = os.path.join(temp_dir, "audit-summary.pdf")
        build_doc(summary_path, "ชุดรวมส่งตรวจ", payload, audit_story_builder(payload, raw_dir))

        writer = PdfWriter()
        append_pdf(writer, summary_path)
        append_pdf(writer, form_path)
        annexed_raw_files = 0
        for file_name in raw_files:
            annexed_raw_files += append_raw_annex(writer, payload, raw_dir, file_name, temp_dir)

        with open(path, "wb") as handle:
            writer.write(handle)

    return {
        "annexedRawFiles": annexed_raw_files,
        "includedFormPages": pdf_page_count(form_path),
        "pageCount": pdf_page_count(path),
    }
