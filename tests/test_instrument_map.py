"""Matching rules of instrument_map/build_instrument_map.py."""
import unittest

from instrument_map.build_instrument_map import app_instrument_mfids, build_rows

PROD = [
    {"unique_id": "0t" + "a" * 24, "instrument_id": "b30_sri_gc1", "instrument_name": "b30 - SRI GC #1 N10754", "status": "active"},
    {"unique_id": "0t" + "b" * 24, "instrument_id": "b30_fei_sem", "instrument_name": "B30 FEI SEM", "status": "active"},
    {"unique_id": "0t" + "c" * 24, "instrument_id": "b67_xrd", "instrument_name": "Rigaku XRD", "status": "maintenance"},
    {"unique_id": "0t" + "d" * 24, "instrument_id": "b30_raman", "instrument_name": "B30 Horiba Raman", "status": "active"},
]
STAGING = [
    {"unique_id": "06" + "a" * 24, "instrument_id": "B30_SRI_GC1", "instrument_name": "b30-sri-gc1", "status": "active"},
    {"unique_id": "06" + "b" * 24, "instrument_id": "b30-fei-sem", "instrument_name": "B30 FEI SEM", "status": "active"},
    {"unique_id": "06" + "c" * 24, "instrument_id": "b67_xrdd", "instrument_name": "Rigaku XRD", "status": "active"},
    {"unique_id": "06" + "e" * 24, "instrument_id": "i_smoketest", "instrument_name": "smoke", "status": "active"},
]


class InstrumentMapTests(unittest.TestCase):
    def rows(self):
        return {r["prod_instrument_id"] or r["staging_instrument_id"]: r
                for r in build_rows(PROD, STAGING, used={"0t" + "a" * 24})}

    def test_exact_id_match_ignores_case_and_flags_different_names(self):
        row = self.rows()["b30_sri_gc1"]
        self.assertEqual(row["match"], "exact")
        self.assertEqual(row["staging_mfid"], "06" + "a" * 24)
        self.assertEqual(row["used_by_app"], "yes")
        self.assertIn("names differ", row["flags"])

    def test_separator_only_differences_match_but_are_flagged(self):
        row = self.rows()["b30_fei_sem"]
        self.assertEqual(row["match"], "normalized")
        self.assertEqual(row["staging_instrument_id"], "b30-fei-sem")
        self.assertIn("case/separators", row["flags"])

    def test_spelling_errors_are_candidates_not_matches(self):
        row = self.rows()["b67_xrd"]
        self.assertEqual(row["match"], "none")
        self.assertEqual(row["staging_mfid"], "")
        self.assertIn("possible match: 'b67_xrdd'", row["flags"])

    def test_unmatched_instruments_are_listed_on_both_sides(self):
        rows = self.rows()
        self.assertEqual(rows["b30_raman"]["match"], "none")
        self.assertEqual(rows["b30_raman"]["flags"], "")
        self.assertEqual(rows["i_smoketest"]["match"], "staging only")
        self.assertEqual(rows["b67_xrdd"]["match"], "staging only")

    def test_app_instruments_include_new_style_mfids(self):
        used = app_instrument_mfids()
        self.assertIn("0tqx1eq8b5t8h000y3zm23mwmw", used)  # B30 XPS, older 0t MFID
        self.assertIn("06h38vfn59v4s5xnr67ay6hadg", used)  # B30 XRD-120, newer 06h MFID


if __name__ == "__main__":
    unittest.main()
