"""Where a line of Thai may end."""
import re
import unittest

from reportlab.platypus import Paragraph

from pdf_common import styles
from thai_lines import break_points

PURPOSE = "เบิกคืนค่าใช้จ่ายที่ผู้ขอเบิกสำรองจ่ายแทนห้างหุ้นส่วนเพื่อการขายและการจัดส่งสินค้าให้ผู้ขายรายย่อยซึ่งออกใบกำกับภาษีไม่ได้ในเดือนมกราคม"
VENDOR = "บริษัทตัวอย่างบรรจุภัณฑ์และวัสดุกันกระแทก(ประเทศไทย)จำกัด"


def lines(text, width, style="DocSmall", shaping=1):
    paragraph = Paragraph(text, styles[style].clone("t", shaping=shaping))
    paragraph.wrap(width, 1000)
    result = []
    for line in paragraph.blPara.lines:
        words = line[1] if isinstance(line, tuple) else line.words
        # Shaping writes sara am as two letters.
        result.append("".join(w if isinstance(w, str) else w.text for w in words).replace("ํา", "ำ"))
    return result


class ThaiLinesTests(unittest.TestCase):
    def test_syllables(self):
        for text, expected in (
            ("ห้างหุ้นส่วนเพื่อการขาย", "ห้าง|หุ้น|ส่วน|เพื่อ|การ|ขาย"),
            ("ผู้ขายรายย่อย", "ผู้|ขาย|ราย|ย่อย"),
            ("เดือนมกราคม", "เดือน|มกราคม"),
            ("บรรจุภัณฑ์", "บรรจุ|ภัณฑ์"),
            ("(ประเทศไทย)", "(ประเทศ|ไทย)"),
            ("ค่าส่ง/ขนส่ง", "ค่า|ส่ง/|ขน|ส่ง"),
            ("TR-6901-00001", "TR-|6901-|00001"),
            ("1,234.50", "1,234.50"),
        ):
            points = sorted(break_points(text))
            self.assertEqual("|".join(text[a:b] for a, b in zip([0, *points], [*points, len(text)])), expected)

    def test_no_line_separates_a_vowel_from_its_consonant(self):
        for shaping in (0, 1):
            for source in (PURPOSE, VENDOR):
                for width in range(45, 260, 7):
                    found = lines(source, width, shaping=shaping)
                    self.assertEqual("".join(found), source, (shaping, width))
                    for line in found:
                        self.assertNotRegex(line, "^[ะาำัิ-ฺ็-๎ๆ]", (shaping, width, found))
                        self.assertNotRegex(line, "[เ-ไ]$", (shaping, width, found))

    def test_every_line_fits(self):
        from reportlab.pdfbase.pdfmetrics import stringWidth
        style = styles["DocSmall"]
        for width in (8, 20, 60, 150):
            for line in lines(PURPOSE + "-" + "9" * 40, width):
                if len(line) > 1:
                    self.assertLessEqual(stringWidth(line, style.fontName, style.fontSize), width + .01)

    def test_a_long_word_moves_to_its_own_line_before_it_is_cut(self):
        found = lines("ผู้ขาย TR-6901-00001", 62)
        self.assertTrue(any(re.fullmatch(r"TR-6901-(00001)?|00001|TR-", part) for part in found), found)


if __name__ == "__main__":
    unittest.main()
