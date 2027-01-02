import io
import logging
import os
import re
import tempfile
from contextlib import contextmanager
from copy import copy
from datetime import datetime, timedelta, timezone
from xml.sax.saxutils import escape, unescape
from decimal import Decimal, InvalidOperation

from PIL import Image as PillowImage, ImageOps
from pypdf import PdfReader, PdfWriter, Transformation
from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject
from reportlab import rl_config
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

import thai_lines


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
thai_lines.install()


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
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif"}
# Binary picture data instead of text: a quarter smaller.
rl_config.useA85 = 0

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
    if isinstance(value, KeepTogether):
        return _collect_story_text(value._content)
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

    with replacing(path) as doc.filename:
        doc.build(story, onFirstPage=footer, onLaterPages=footer)


def pdf_page_count(path):
    return len(PdfReader(path).pages)


@contextmanager
def replacing(path):
    """A finished file takes the place of the old one. Other links to the old one keep it."""
    part = f"{path}.part"
    try:
        yield part
        os.replace(part, path)
    finally:
        if os.path.exists(part):
            os.remove(part)


@contextmanager
def opened_pdf(source):
    """A reader of a file or of bytes in memory. pypdf keeps the reader of every page it took, and
    with it a second copy of each photo, so the source is closed once its pages are added."""
    with (open(source, "rb") if isinstance(source, (str, os.PathLike)) else source) as stream:
        yield PdfReader(stream)


def append_pdf(writer, source):
    with opened_pdf(source) as reader:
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


def build_note_annex(path, payload, file_name, raw_path, status, note, heading=None):
    story = build_annex_story(payload, file_name, raw_path, status)
    if heading:
        story.insert(0, Paragraph(escape(heading), HEADING_STYLE))
    story.append(Paragraph(note, styles["DocBody"]))
    build_doc(path, f"เอกสารแนบ {file_name}", payload, story, page_size=A4)


# The longest side an evidence picture needs to stay readable on a printed A4 page.
# A phone photo is several times larger; 90 of them at full size do not fit in the
# memory of the server. The original file is never changed.
EVIDENCE_IMAGE_SIDE = 2000
EVIDENCE_IMAGE_BYTES = 700 * 1024
STAMP_HEIGHT = 9 * mm
# The heading of an evidence page of a monthly set: the name of its folder on Drive.
HEADING_STYLE = ParagraphStyle("EvidenceHeading", parent=styles["DocHeader"], fontSize=12, leading=17, textColor=colors.black)
HEADING_LINE_STYLE = ParagraphStyle("EvidenceHeadingLine", parent=styles["DocSmall"], fontSize=8, leading=12)
# How many pages of a PDF are the document itself, when its evidence follows in the same file.
FORM_PAGES_KEY = "/SweetHouseFormPages"


class EvidenceProblem(Exception):
    """The evidence cannot be shown. The message is for the reader of the packet."""


def attachment_no(file_name, index):
    """A1_receipt_002.jpg is attachment A1-002, the number the expense lines refer to."""
    match = re.match(r"^(A\d+)_.*?_(\d{3})(?:\.[^.]+)?$", file_name)
    return f"{match.group(1)}-{match.group(2)}" if match else str(index)


def stamp_text(payload, file_name, index, label=None):
    label = label or re.sub(r"^A\d+: ", "", raw_file_ref(payload, file_name))
    return " · ".join(part for part in (f"แนบ {attachment_no(file_name, index)}", label, document_no(payload)) if part and part != "-")


def draw_stamp(page_canvas, text, page_width, page_height, scale=1):
    stamp = Paragraph(escape(text), ParagraphStyle("Stamp", parent=styles["DocSmall"], fontSize=7, leading=9, alignment=TA_RIGHT))
    width = min(pdfmetrics.stringWidth(text, FONT, 7) + 8, page_width / scale - 8 * mm)
    _, height = stamp.wrap(width, 20 * mm)
    page_canvas.saveState()
    page_canvas.translate(page_width, page_height)
    page_canvas.scale(scale, scale)
    page_canvas.translate(-4 * mm - width, -3 * mm - height)
    page_canvas.setFillColor(colors.white)
    page_canvas.rect(-2, -1, width + 4, height + 2, stroke=0, fill=1)
    stamp.drawOn(page_canvas, 0, 0)
    page_canvas.restoreState()


def page_heading(heading, text, page_width, page_height):
    """The band above the evidence as (height, draw). The evidence starts below it."""
    lines = [Paragraph(escape(heading), HEADING_STYLE), Paragraph(escape(text), HEADING_LINE_STYLE)]
    # On a small page the letters stay as large as the page allows.
    scale = min(1, max(min(page_width, page_height) / A4[0], 0.7))
    while True:
        width = page_width / scale - 12 * mm
        heights = [line.wrap(width, page_height)[1] for line in lines]
        band = (sum(heights) + 5 * mm) * scale
        if band <= page_height / 4:
            break
        scale *= 0.85

    def draw(page_canvas):
        page_canvas.saveState()
        page_canvas.translate(0, page_height)
        page_canvas.scale(scale, scale)
        y = -3 * mm
        for line, height in zip(lines, heights):
            y -= height
            line.drawOn(page_canvas, 6 * mm, y)
        page_canvas.restoreState()

    return band, draw


def make_room(writer, page, band):
    """Shrinks what a page shows, so that `band` at its top is empty. The page keeps its size."""
    box = page.cropbox
    left, bottom, width, height = float(box.left), float(box.bottom), float(box.width), float(box.height)
    scale = (height - band) / height
    x, y = left + width * (1 - scale) / 2 - left * scale, bottom - bottom * scale
    content = page.get_contents()
    if content is not None:
        # The old page becomes one picture inside the new one. What its crop box hid stays hidden.
        form = DecodedStreamObject()
        form.set_data(content.get_data())
        form = form.flate_encode()
        form.update({
            NameObject("/Type"): NameObject("/XObject"),
            NameObject("/Subtype"): NameObject("/Form"),
            NameObject("/BBox"): ArrayObject([FloatObject(value) for value in (left, bottom, left + width, bottom + height)]),
            NameObject("/Resources"): page.get("/Resources") or DictionaryObject(),
        })
        if "/Group" in page:
            form[NameObject("/Group")] = page["/Group"]
        reference = writer._add_object(form)
        outer = DecodedStreamObject()
        outer.set_data(f"q {scale:.6f} 0 0 {scale:.6f} {x:.4f} {y:.4f} cm /Evidence Do Q".encode())
        page[NameObject("/Contents")] = writer._add_object(outer)
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/XObject"): DictionaryObject({NameObject("/Evidence"): reference})})
    # Filled-in fields and remarks are not part of the content, but lie on top of it.
    for annotation in page.get("/Annots") or []:
        annotation = annotation.get_object()
        for key in ("/Rect", "/QuadPoints"):
            if key in annotation:
                annotation[NameObject(key)] = ArrayObject([
                    FloatObject(float(value) * scale + (y if index % 2 else x)) for index, value in enumerate(annotation[key])])


def evidence_image(raw_path):
    """The picture as JPEG bytes, upright and no larger than a page needs."""
    try:
        if os.stat(raw_path).st_mode & 0o777 == 0:
            # Cloud Run keeps the original in Storage. See forms/stored-files.logic.js.
            folder, name = os.path.split(raw_path)
            raw_path = os.path.join(os.path.dirname(folder), "page-copies", f"{name}.jpg")
        with PillowImage.open(raw_path) as image:
            image.draft("RGB", (EVIDENCE_IMAGE_SIDE, EVIDENCE_IMAGE_SIDE))
            upright = image.getexif().get(0x0112, 1) == 1
            image.load()
            size = image.size
            if (image.format == "JPEG" and image.mode in ("RGB", "L") and upright
                    and max(size) <= EVIDENCE_IMAGE_SIDE and os.path.getsize(raw_path) <= EVIDENCE_IMAGE_BYTES):
                with open(raw_path, "rb") as handle:
                    return handle.read(), size
            image.thumbnail((EVIDENCE_IMAGE_SIDE, EVIDENCE_IMAGE_SIDE))
            picture = ImageOps.exif_transpose(image)
            if picture.mode in ("RGBA", "LA", "PA") or "transparency" in picture.info:
                picture = picture.convert("RGBA")
                flat = PillowImage.new("RGB", picture.size, "white")
                flat.paste(picture, mask=picture.getchannel("A"))
                picture = flat
            output = io.BytesIO()
            picture.convert("RGB").save(output, "JPEG", quality=80, optimize=True)
            return output.getvalue(), picture.size
    except Exception as error:
        raise EvidenceProblem("เปิดไฟล์รูปไม่ได้") from error


def image_evidence_page(raw_path, text, heading=None):
    data, (width, height) = evidence_image(raw_path)
    margin = 8 * mm
    page_width, page_height = A4
    band, draw = page_heading(heading, text, page_width, page_height) if heading else (STAMP_HEIGHT, None)
    scale = min((page_width - 2 * margin) / width, (page_height - margin - band) / height, 1)
    output = io.BytesIO()
    page_canvas = canvas.Canvas(output, pagesize=A4)
    page_canvas.drawImage(ImageReader(io.BytesIO(data)), (page_width - width * scale) / 2,
                          page_height - band - height * scale, width * scale, height * scale)
    if heading:
        draw(page_canvas)
    else:
        draw_stamp(page_canvas, text, page_width, page_height)
    page_canvas.save()
    output.seek(0)
    return output


def pdf_evidence_pages(raw_path, text, heading=None):
    """The original pages with the heading or the attachment number on each, or a problem and no page at all."""
    try:
        reader = PdfReader(raw_path)
        if reader.is_encrypted and not reader.decrypt(""):
            raise EvidenceProblem("ไฟล์ PDF มีรหัสผ่าน")
        pages = PdfWriter()
        for source in reader.pages:
            page = pages.add_page(source)
            if page.rotation:
                page.transfer_rotation_to_content()
            box = page.cropbox
            width, height = float(box.width), float(box.height)
            stamp = io.BytesIO()
            stamp_canvas = canvas.Canvas(stamp, pagesize=(width, height))
            if heading:
                band, draw = page_heading(heading, text, width, height)
                make_room(pages, page, band)
                draw(stamp_canvas)
            else:
                draw_stamp(stamp_canvas, text, width, height, scale=max(min(width, height) / A4[0], 0.5))
            stamp_canvas.save()
            page.merge_transformed_page(PdfReader(stamp).pages[0], Transformation().translate(float(box.left), float(box.bottom)))
        if not len(pages.pages):
            raise EvidenceProblem("ไฟล์ PDF ไม่มีหน้า")
        output = io.BytesIO()
        pages.write(output)
        output.seek(0)
        return output
    except EvidenceProblem:
        raise
    except Exception as error:
        raise EvidenceProblem("เปิดไฟล์ PDF ไม่ได้") from error


def append_raw_annex(writer, payload, raw_dir, file_name, temp_dir, index=1, label=None, heading=None):
    """Adds one evidence file. Returns why it could not be shown, or None."""
    raw_path = os.path.join(raw_dir, file_name)
    extension = os.path.splitext(file_name)[1].lower()
    text = stamp_text(payload, file_name, index, label)
    problem = None
    try:
        if not os.path.isfile(raw_path):
            raise EvidenceProblem("ไม่พบไฟล์")
        if extension == ".pdf":
            append_pdf(writer, pdf_evidence_pages(raw_path, text, heading))
            return None
        if extension in IMAGE_EXTENSIONS:
            append_pdf(writer, image_evidence_page(raw_path, text, heading))
            return None
        status, note = "แนบแบบอ้างอิงไฟล์ต้นฉบับ", "ไฟล์ประเภทนี้แสดงเป็นหน้า PDF ไม่ได้ ไฟล์ต้นฉบับเก็บอยู่ในโฟลเดอร์ raw"
    except EvidenceProblem as error:
        problem = str(error)
        status, note = problem, f"{problem} หน้านี้ใช้แทนหลักฐานที่ขาด ชุดเอกสารนี้ยังไม่สมบูรณ์ กรุณาตรวจสอบไฟล์ {file_name}"
    annex_path = os.path.join(temp_dir, f"annex-{len(writer.pages) + 1}.pdf")
    build_note_annex(annex_path, payload, file_name, raw_path, status, note, heading)
    append_pdf(writer, annex_path)
    return problem


def annexes_of(payload, raw_dir, groups=None):
    """The evidence after a document as (folder, file, label, heading). The server names the
    folders, because a document of a monthly set can show files that are stored with its request."""
    if groups is None:
        return [(raw_dir, name, None, None) for name in payload.get("rawFiles") or []]
    return [(group["dir"], item["name"], item.get("label"), item.get("heading")) for group in groups for item in group["files"]]


def append_raw_annexes(writer, payload, annexes, temp_dir):
    """Adds every evidence file in order and names the ones that could not be shown."""
    problems = []
    for index, (raw_dir, file_name, label, heading) in enumerate(annexes, 1):
        reason = append_raw_annex(writer, payload, raw_dir, file_name, temp_dir, index, label, heading)
        if reason:
            problems.append({"name": file_name, "attachmentNo": attachment_no(file_name, index), "documentNo": document_no(payload), "reason": reason})
    return problems


def build_audit_packet_with_annexes(path, payload, raw_dir, form_path, groups=None):
    """The document and its evidence. Only a workflow packet can have a summary page."""
    annexes = annexes_of(payload, raw_dir, groups)
    with tempfile.TemporaryDirectory() as temp_dir:
        writer = PdfWriter()
        append_pdf(writer, form_path)
        form_pages = len(writer.pages)
        problems = append_raw_annexes(writer, payload, annexes, temp_dir)
        page_count = len(writer.pages)
        with replacing(path) as part:
            writer.write(part)

    return {
        "annexedRawFiles": len(annexes),
        "problemFiles": problems,
        "includedFormPages": form_pages,
        "pageCount": page_count,
    }
