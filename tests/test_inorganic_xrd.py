"""Inorganic XRD .rasx uploader (shares routes/rigaku_xrd_common.py with B30 XRD-120)."""
import os
import unittest

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from crucible.models import Dataset, Sample  # noqa: E402

from app import create_app  # noqa: E402
from routes.shared import cruc_client  # noqa: E402
from tests import fake_crucible  # noqa: E402
import tools.inorganic_xrd as ixrd  # noqa: E402

ORCID = "0000-0001-2345-6789"
SHA_A = "a" * 64
API = "/inorganic-xrd/api"


class InorganicXrdTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": ORCID, "selected_project": "proj-1", "projects": ["proj-1"]}
        self.film = cruc_client.samples.create(Sample(
            sample_name="ALD film R4", sample_type="thin film", project_id="proj-1", owner=ORCID))["unique_id"]

    def _item(self, filename, **extra):
        return {"filename": filename, "relative_path": f"XRD/{filename}", "sha256": extra.pop("sha256", ""),
                "sample_unique_id": self.film, "scan_start": "2026-12-04T19:03:02Z", **extra}

    def _create(self, *items, **body):
        return self.client.post(f"{API}/create-datasets", json={"items": list(items), **body})

    def test_page_is_the_rasx_folder_uploader(self):
        html = self.client.get("/inorganic-xrd/").get_data(as_text=True)
        self.assertIn('data-extension=".rasx"', html)
        self.assertIn('data-images="true"', html)
        self.assertIn('data-api-base="/inorganic-xrd"', html)
        self.assertIn(f'data-ingestor="{ixrd.INGESTOR}"', html)
        self.assertIn("js/rigaku_xrd.js", html)
        self.assertNotIn("data-images=\"true\"", self.client.get("/b30-xrd120/").get_data(as_text=True))

    def test_creates_a_dataset_per_scan_with_its_image(self):
        r = self._create(self._item("ALDBot_R4_1.rasx", image_filename="ALDBot__image_001_1.rasx", row=0),
                         self._item("ALDBot_GIXRD_R4.rasx", row=1, scan_start="2026-12-04T20:52:30Z"),
                         comment="ALD series")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        first, second = r.get_json()["results"]
        self.assertEqual(first["present_files"], {})
        self.assertEqual(second["present_files"], {})

        ds = self.store["datasets"][first["dataset_mfid"]]
        self.assertEqual(ds["dataset_name"], "ALDBot_R4_1_XRD_on_ALD_film_R4")
        self.assertEqual(ds["data_format"], "rasx")
        self.assertEqual(ds["measurement"], "XRD")
        self.assertEqual(ds["instrument_mfid"], ixrd.INSTRUMENT_MFID)
        # .rasx times are UTC and keep their offset.
        self.assertEqual(ds["timestamp"], "2026-12-04T19:03:02+00:00")
        self.assertEqual(ds["scientific_metadata"], {
            "source_file": "ALDBot_R4_1.rasx", "relative_path": "XRD/ALDBot_R4_1.rasx",
            "linked_sample_name": "ALD film R4", "image_file": "ALDBot__image_001_1.rasx",
            "comment": "ALD series"})
        self.assertNotIn("image_file", self.store["datasets"][second["dataset_mfid"]]["scientific_metadata"])
        self.assertIn((self.film, first["dataset_mfid"]), set(self.store["sample_datasets"]))

    def test_reupload_reports_which_files_the_dataset_already_has(self):
        item = self._item("ALDBot_R4_1.rasx", image_filename="ALDBot__image_001_1.rasx", sha256=SHA_A)
        dsid = self._create(item).get_json()["results"][0]["dataset_mfid"]
        self.store["files"][dsid] = [{"filename": "ALDBot_R4_1.rasx", "sha256_hash": SHA_A}]

        again = self._create(item).get_json()["results"][0]
        self.assertEqual(again["dataset_mfid"], dsid)
        self.assertTrue(again["file_present"])
        self.assertEqual(set(again["present_files"]), {"ALDBot_R4_1.rasx"})

        self.store["files"][dsid].append({"filename": "ALDBot__image_001_1.rasx"})
        third = self._create(item).get_json()["results"][0]
        self.assertEqual(set(third["present_files"]), {"ALDBot_R4_1.rasx", "ALDBot__image_001_1.rasx"})
        self.assertEqual(len(self.store["datasets"]), 1)

    def test_rejects_other_file_types_and_bad_images(self):
        for item in (self._item("old_export.txt"),
                     self._item("scan.ras"),
                     self._item("a.rasx", image_filename="a.rasx"),
                     self._item("a.rasx", image_filename="a_image.tif")):
            r = self._create(item)
            self.assertEqual(r.status_code, 400, item)
        self.assertEqual(self.store["datasets"], {})

    def test_xrd120_does_not_take_images(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={"items": [{
            "filename": "a.ras", "image_filename": "b.ras", "sample_unique_id": self.film}]})
        self.assertEqual(r.status_code, 400)
        self.assertIn("does not take detector images", r.get_json()["error"])

    def test_logbook_keeps_old_txt_datasets_and_hides_ingestor_children(self):
        parent = self._create(self._item("ALDBot_R4_1.rasx")).get_json()["results"][0]["dataset_mfid"]
        cruc_client.datasets.create(Dataset(
            dataset_name="ALDBot_R4_1 2theta-cps", owner=ORCID, project_id="proj-1",
            instrument_mfid=ixrd.INSTRUMENT_MFID, data_format="txt", measurement="XRD"),
            scientific_metadata={"source_file": "ALDBot_R4_1.rasx", "parent_dataset_mfid": parent})
        # A dataset from the earlier .txt uploader: no source_file, so its name is shown.
        cruc_client.datasets.create(Dataset(
            dataset_name="old_xrd_export", owner=ORCID, project_id="proj-1",
            instrument_mfid=ixrd.INSTRUMENT_MFID, data_format="txt", measurement="XRD",
            timestamp="2026-01-05T10:00:00-08:00"),
            scientific_metadata={"angle_deg": [1, 2], "intensity_cps": [3, 4]})

        r = self.client.get(f"{API}/recent-datasets")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(sorted(row["File"] for row in r.get_json()["rows"]), ["ALDBot_R4_1.rasx", "old_xrd_export"])
        csv = self.client.get(f"{API}/recent-datasets/inorganic_xrd_recent_datasets.csv")
        self.assertEqual(csv.status_code, 200)
        self.assertIn("ALDBot_R4_1.rasx", csv.get_data(as_text=True))


if __name__ == "__main__":
    unittest.main()
