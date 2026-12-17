import os
import unittest
from unittest.mock import patch

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from app import create_app  # noqa: E402
from config import B30_RAMAN_CONFIG, B30_SEM_CONFIG  # noqa: E402
from routes.b30_raman import _dataset_to_row as raman_row  # noqa: E402
from routes.instrument_page import form_metadata, loadable_form  # noqa: E402
from tools.b30_sem import _dataset_to_row as sem_row  # noqa: E402

DATASET = "0tkn2knjast3h0008nyq9zps2c"
FIELDS = [
    {"key": "comment", "type": "text"},
    {"key": "spot_size", "type": "number"},
    {"key": "laser_wavelength_nm", "type": "number", "as_number": True},
    {"key": "raman_shift_range_cm-1", "type": "range"},
]


class FormMetadataTests(unittest.TestCase):
    def test_types_follow_the_field_config(self):
        out = form_metadata(FIELDS, {"comment": "  hi ", "spot_size": "3", "laser_wavelength_nm": "532.06",
                                     "raman_shift_range_cm-1": [150, "1500"], "unknown": "x"})
        self.assertEqual(out, {"comment": "hi", "spot_size": "3", "laser_wavelength_nm": 532.06,
                               "raman_shift_range_cm-1": [150.0, 1500.0]})

    def test_empty_and_invalid_values_are_left_out(self):
        out = form_metadata(FIELDS, {"comment": " ", "laser_wavelength_nm": "abc", "raman_shift_range_cm-1": [150]})
        self.assertEqual(out, {})


class LoadableFormTests(unittest.TestCase):
    def test_raw_stored_values_without_the_comment(self):
        out = loadable_form(B30_SEM_CONFIG["dataset_fields"], {"scientific_metadata": {
            "vacuum_level": "High", "spot_size": 3.5, "emission_current_A": 1e-4, "edx_used": True,
            "comment": "one run only"}})
        self.assertEqual(out, {"vacuum_level": "High", "spot_size": 3.5, "emission_current_A": 1e-4,
                               "edx_used": True})

    def test_no_metadata_gives_an_empty_form(self):
        self.assertEqual(loadable_form(B30_SEM_CONFIG["dataset_fields"], {}), {})


class SemLogbookTests(unittest.TestCase):
    def test_current_in_microamps_and_pressure_in_scientific_notation(self):
        row = sem_row({"timestamp": "2026-06-18T11:02:18", "scientific_metadata": {
            "emission_current_A": 2.5e-7, "chamber_pressure_Torr": 1.234e-5}})
        self.assertEqual((row["Current (µA)"], row["Pressure (Torr)"]), ("0.25", "1.2e-05"))
        self.assertEqual(sem_row({"timestamp": "2026-06-18T11:02:18"})["Current (µA)"], "")


class RamanPageTests(unittest.TestCase):
    def setUp(self):
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": "0000-0001-2345-6789", "selected_project": "p1", "projects": ["p1"]}
            sess["b30_raman"] = {"sample_unique_id": "sample-1", "sample_name": "film", "sample_type": "t",
                                 "sample_description": ""}

    def test_page_renders_with_shared_scripts(self):
        html = self.client.get("/b30-raman/").get_data(as_text=True)
        self.assertIn('id="raman-files"', html)
        self.assertIn('data-key="raman_shift_range_cm-1" data-range-index="1"', html)
        self.assertIn("js/instrument_page.js", html)
        self.assertIn("js/b30_raman.js", html)

    def test_dataset_uses_raman_instrument_and_typed_fields(self):
        with patch("routes.shared.cruc_client.datasets.create", return_value={"dataset_mfid": DATASET}) as create, \
             patch("routes.shared.cruc_client.datasets.link_sample") as link_sample:
            r = self.client.post("/b30-raman/api/upload-dataset", json={
                "laser_wavelength_nm": "532.06", "exposure_time_s": "60", "accumulation": "1 x 9",
                "raman_shift_range_cm-1": [150, 1500], "comment": "c"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        ds = create.call_args.args[0]
        self.assertEqual(ds.instrument_mfid, B30_RAMAN_CONFIG["instrument_mfid"])
        self.assertEqual(ds.measurement, "Raman spectroscopy")
        self.assertEqual(ds.data_type, "Raman Spectrum")
        self.assertIn("_Raman_on_film", ds.dataset_name)
        self.assertEqual(create.call_args.kwargs["scientific_metadata"], {
            "laser_wavelength_nm": 532.06, "exposure_time_s": 60.0, "accumulation": "1 x 9",
            "raman_shift_range_cm-1": [150.0, 1500.0], "comment": "c"})
        link_sample.assert_called_once_with(dataset_mfid=DATASET, sample_mfid="sample-1")

    def test_logbook_row(self):
        row = raman_row({"timestamp": "2026-06-18T11:02:18", "scientific_metadata": {
            "laser_wavelength_nm": 532.06, "exposure_time_s": 60.0, "accumulation": "1 x 9", "grating": "1800",
            "objective": "x50", "raman_shift_range_cm-1": [150.0, 1500.0], "raman_spectra": {"a.ngs": {}, "b.ngs": {}}}})
        self.assertEqual((row["Date"], row["Laser (nm)"], row["Exposure (s)"], row["Range (1/cm)"], row["Spectra"]),
                         ("2026-06-18 11:02", "532.06", "60", "150–1500", "2"))

    def test_logbook_rows_carry_the_settings_load_copies(self):
        details = {"unique_id": "ds-load", "timestamp": "2026-06-18T11:02:18", "scientific_metadata": {
            "laser_wavelength_nm": 532.06, "raman_shift_range_cm-1": [150.0, 1500.0], "comment": "c"}}
        with patch("routes.instrument_page.cruc_client.datasets.list",
                   return_value=[{"unique_id": "ds-load", "timestamp": details["timestamp"]}]),              patch("routes.deposition_common.cruc_client.datasets.get", return_value=details):
            r = self.client.get("/b30-raman/api/recent-datasets")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        row = r.get_json()["rows"][0]
        self.assertEqual(row["_form"], {"laser_wavelength_nm": 532.06, "raman_shift_range_cm-1": [150.0, 1500.0]})
        self.assertNotIn("_dataset_id", row)


if __name__ == "__main__":
    unittest.main()
