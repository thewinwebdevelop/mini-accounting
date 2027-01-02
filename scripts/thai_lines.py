"""Line breaks for text without spaces, which is how Thai is written.

ReportLab cuts a word that is too long at any letter, so a vowel can end up on
another line than its consonant ("ส่วนเ / พื่อ"). Here the cut goes between
syllables, or behind a hyphen or slash in a number. This is a rule of thumb and
not a dictionary: a line may still end inside a word of several syllables. Only
the words in _WHOLE, common in these documents, always stay on one line.
"""
import re

import reportlab.platypus.paragraph as rl

_MARKS = "ัิ-ฺ็-๎"
# A syllable: leading vowel, consonant or pair, marks and following vowel, then
# the bare consonants behind it ("ขน", "ส่ง", "ย่อย"), unless they start a new one.
_ONSET = f"(?:[กขคตปผพทสจซศ]ร|[กขคปผพ]ล|[กขค]ว|ห[งญณนมยรลว]|อย|[ก-ฮ])"
_SYLLABLE = re.compile(
    f"[เ-ไ]{_ONSET}[{_MARKS}]*[ะาำ]*"
    f"|{_ONSET}(?:[{_MARKS}]+[ะาำ]*|[ะาำ]+)"
    f"|[ก-ฮ]"
)
_BARE = re.compile("[ก-ฮ]$")
_WHOLE = re.compile(
    "มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม"
    "|กำกับ|ภาษี|ประจำ|ประเทศ|ประชา|พัสดุ|วัสดุ|สำหรับ|สำรอง|สาขา|จำกัด|บริษัท|ตัวอย่าง|ออนไลน์|บรรจุ|ลูกค้า"
    "|สินค้า|โฆษณา|อุปกรณ์|เอกสาร|สำนักงาน|พนักงาน|บัญชี|หมายเหตุ|กรุงเทพ|อุตสาหกรรม|พัฒนา|รายการ|ประกอบ|บริการ"
    .replace("ำ", "(?:ำ|ํา)")  # shaping writes the vowel as two letters
)


def break_points(text):
    """Places where a line may end, as offsets into the text."""
    points, end, thai = set(), 0, False
    while end < len(text):
        start, match = end, _SYLLABLE.match(text, end)
        end = match.end() if match else end + 1
        # A final or silent consonant stays with its syllable.
        tail = match and thai and (text[end - 1] == "์" or _BARE.fullmatch(match.group()))
        if (match or thai or text[start - 1] in "-/_") and not tail:
            points.add(start)
        thai = bool(match) or thai and text[start] in "ๆฯๅ"
    for word in _WHOLE.finditer(text):
        points -= set(range(word.start() + 1, word.end()))
        points.add(word.start())
    # Nothing that closes starts a line, and nothing that opens ends one.
    return {p for p in points if 0 < p < len(text)
            and text[p] not in ")]}\"'”’.,:;!?%/-_ๆฯๅ" and text[p - 1] not in "([{\"'“‘"}


def _pieces(text, widths, room, rooms):
    """Cut offsets so that each piece fits. `rooms(i)` is the width of line i."""
    points, start, line, first = break_points(text), 0, 0, True
    while True:
        used, end = 0, start
        while end < len(text) and used + widths[end] <= room:
            used += widths[end]
            end += 1
        if end == len(text):
            return
        line += 1
        cut = max((p for p in points if start < p <= end), default=None)
        if cut is None:
            # Nothing fits here: move on to a full line, else cut at any letter.
            cut = start if first and room < rooms(line) else max(end, start + 1)
        yield cut
        start, room, first = cut, rooms(line), False


def _rooms(max_widths, lineno):
    return lambda line: max_widths[min(len(max_widths) - 1, lineno + line)]


def _split_frag_word(word, max_width, max_widths, lineno):
    items = list(rl._fragWordIter(word))
    # A picture or an empty fragment counts as one letter that is not Thai.
    letters = "".join(c if len(c) == 1 else "\ufffc" for _, _, c in items)
    cuts = list(_pieces(letters, [w for _, w, _ in items], max_width, _rooms(max_widths, lineno)))
    result = []
    for start, end in zip([0, *cuts], [*cuts, len(items)]):
        frags, width = [], 0
        for frag, letter_width, letter in items[start:end] or [(items[0][0], 0, "")]:
            if frags and frags[-1][0] is frag:
                frags[-1][1] += letter
            else:
                frags.append([frag, letter])
            width += letter_width
        piece = []
        for frag, value in frags:
            frag = frag.clone()
            if hasattr(frag, "text"):
                frag.text = value
            piece.append((frag, value))
        last = end == len(items)
        kind = (rl._SplitFragHS if isinstance(word, rl._HSFrag) else rl._SplitFragH) if last else rl._SplitFrag
        result.append(kind([width, *piece]))
    return result


def _split_word(word, line_width, max_widths, lineno, font_name, font_size, encoding="utf8"):
    if isinstance(word, bytes):
        word = word.decode(encoding)
    rooms = _rooms(max_widths, lineno)
    widths = [rl.stringWidth(c, font_name, font_size, encoding) for c in word]
    cuts = list(_pieces(word, widths, rooms(0) - line_width, rooms))
    parts = [word[a:b] for a, b in zip([0, *cuts], [*cuts, len(word)])]
    return [*(rl._SplitWord(part) for part in parts[:-1]), rl._SplitWordEnd(parts[-1])]


def install():
    rl._splitFragWord = _split_frag_word
    rl._splitWord = _split_word
