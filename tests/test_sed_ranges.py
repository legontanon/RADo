import unittest

from tools.files import apply_sed_ops


class SedRangeTests(unittest.TestCase):
    def test_overlapping_end_is_clamped_for_each_range_operation(self):
        text = "one\ntwo\nthree\n"
        cases = [
            ({"op": "print", "start_line": 2, "end_line": 10},
             "one\ntwo\nthree\n", "2: two\n3: three\n"),
            ({"op": "substitute", "start_line": 2, "end_line": 10, "pattern": "e", "replacement": "E"},
             "one\ntwo\nthrEe\n", ""),
            ({"op": "delete", "start_line": 2, "end_line": 10}, "one\n", ""),
            ({"op": "replace", "start_line": 2, "end_line": 10, "text": "new"}, "one\nnew\n", ""),
        ]
        for op, expected, printed in cases:
            with self.subTest(op=op["op"]):
                self.assertEqual(apply_sed_ops(text, [op]), (expected, printed))

    def test_entirely_outside_and_invalid_ranges_still_fail(self):
        for start, end in [(4, 10), (0, 3), (3, 2)]:
            with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                apply_sed_ops("one\ntwo\nthree\n", [
                    {"op": "print", "start_line": start, "end_line": end}
                ])

    def test_ranges_use_current_length_after_prior_operations(self):
        self.assertEqual(apply_sed_ops("one\ntwo\nthree\n", [
            {"op": "delete", "start_line": 1},
            {"op": "print", "start_line": 2, "end_line": 3},
        ]), ("two\nthree\n", "2: three\n"))


if __name__ == "__main__":
    unittest.main()
