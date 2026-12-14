"""PIN labels never end up inside a candidate. Synthetic codes only; stdlib only.
Run on claude-sandbox:  python3 -m unittest test_pins -v"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pins  # noqa: E402

CODE = "QWRTZXCVBNMLKJHG"


def box(text, x):
    return {"text": text, "poly": [(x, 0), (x + 90, 0), (x + 90, 20), (x, 20)]}


class LabelTest(unittest.TestCase):
    def test_label_box_beside_code(self):
        got = pins.extract_candidates([box("PIN", 0), box(CODE, 100), box("PIN", 200)])
        self.assertEqual(got, {CODE})

    def test_label_inside_one_box(self):
        self.assertEqual(pins.extract_candidates([box(f"PIN: {CODE}", 0)]), {CODE})
        self.assertEqual(pins.extract_candidates([box(f"{CODE} pin", 0)]), {CODE})

    def test_code_split_over_boxes_still_joins(self):
        got = pins.extract_candidates([box("PIN", 0)] + [box(CODE[i:i + 4], 100 + i * 25) for i in range(0, 16, 4)])
        self.assertIn(CODE, got)
        self.assertFalse(any("PIN" in c for c in got))


if __name__ == "__main__":
    unittest.main()
