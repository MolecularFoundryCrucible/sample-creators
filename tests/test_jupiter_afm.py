"""Jupiter AFM folder uploader (routes/folder_rows_common.py with tools/jupiter_afm)."""
import os
import unittest

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from crucible.models import Dataset, Sample  # noqa: E402

from app import create_app  # noqa: E402
from routes.shared import cruc_client  # noqa: E402
from tests import fake_crucible  # noqa: E402
import tools.jupiter_afm as afm  # noqa: E402

ORCID = "0000-0001-2345-6789"
SHA_A = "a" * 64
API = "/jupiter-afm/api"


class JupiterAfmTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": ORCID, "selected_project": "proj-1", "projects": ["proj-1"]}
        self.film = cruc_client.samples.create(Sample(
            sample_name="TF00235", sample_type="thin film", project_id="proj-1", owner=ORCID))["unique_id"]
        self.foreign = cruc_client.samples.create(Sample(
            sample_name="elsewhere", sample_type="thin film", project_id="proj-2", owner=ORCID))["unique_id"]

    def _item(self, filename="Image0003.ibw", **extra):
        return {"filename": filename, "relative_path": f"yw.choi/261125/{filename}",
                "sha256": extra.pop("sha256", ""), "sample_unique_id": self.film,
                "scan_start": "2026-11-25T14:47:47", **extra}

    def _create(self, *items, **body):
        return self.client.post(f"{API}/create-datasets", json={"items": list(items), **body})

    def test_page_and_division_card(self):
        html = self.client.get("/jupiter-afm/").get_data(as_text=True)
        self.assertIn('id="fr-folder"', html)
        self.assertIn('data-ingestor="AFMIngestor"', html)
        self.assertIn("js/jupiter_afm.js", html)
        self.assertIn("Imaging - Jupiter AFM", self.client.get("/division/b67").get_data(as_text=True))

    def test_creates_one_dataset_per_image(self):
        r = self._create(self._item(row=0), self._item("Image0004.ibw", row=1, scan_start="2026-11-25T15:08:42"),
                         comment="10 um overview")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        first, second = r.get_json()["results"]
        ds = self.store["datasets"][first["dataset_mfid"]]
        self.assertEqual(ds["dataset_name"], "Image0003_AFM_on_TF00235")
        self.assertEqual((ds["measurement"], ds["data_type"], ds["data_format"]), ("AFM", "AFM Image", "ibw"))
        self.assertEqual(ds["instrument_mfid"], afm.INSTRUMENT_MFID)
        self.assertEqual(ds["timestamp"], "2026-11-25T14:47:47-08:00")
        self.assertEqual(ds["scientific_metadata"], {
            "source_file": "Image0003.ibw", "relative_path": "yw.choi/261125/Image0003.ibw",
            "linked_sample_name": "TF00235", "comment": "10 um overview"})
        self.assertNotEqual(first["dataset_mfid"], second["dataset_mfid"])
        links = set(self.store["sample_datasets"])
        self.assertIn((self.film, first["dataset_mfid"]), links)
        self.assertIn((self.film, second["dataset_mfid"]), links)

    def test_rejects_other_files_and_foreign_samples(self):
        self.assertEqual(self._create(self._item("Image0003.png")).status_code, 400)
        r = self._create(self._item(row=0), self._item("Image0004.ibw", row=1, sample_unique_id=self.foreign))
        self.assertEqual(r.status_code, 400)
        self.assertEqual([p["row"] for p in r.get_json()["rows"]], [1])
        self.assertEqual(self.store["datasets"], {})

    def test_same_image_again_reuses_dataset(self):
        dsid = self._create(self._item(sha256=SHA_A)).get_json()["results"][0]["dataset_mfid"]
        self.store["files"][dsid] = [{"filename": "Image0003.ibw", "sha256_hash": SHA_A, "mfid": "file-1"}]
        again = self._create(self._item(sha256=SHA_A)).get_json()["results"][0]
        self.assertEqual(again["dataset_mfid"], dsid)
        self.assertEqual(again["present_files"], {"Image0003.ibw": "file-1"})
        self.assertEqual(len(self.store["datasets"]), 1)

    def test_logbook_reads_ingestor_metadata_and_keeps_2025_datasets(self):
        dsid = self._create(self._item()).get_json()["results"][0]["dataset_mfid"]
        sci = dict(self.store["datasets"][dsid]["scientific_metadata"])
        sci.update(imaging_mode="AC Mode", scan_size_m=1e-5, scan_size_x_m=1.00195e-5, image_size_px=[512, 512], scan_rate_hz=0.5008,
                   channel_names=["HeightRetrace", "PhaseRetrace"])
        self.store["datasets"][dsid]["scientific_metadata"] = sci
        # A dataset from the 2025 automatic uploader: no source_file, no sample.
        cruc_client.datasets.create(Dataset(
            dataset_name="250722-Image0001.ibw", owner=ORCID, project_id="proj-1",
            instrument_mfid=afm.INSTRUMENT_MFID, data_format="ibw", measurement="AFM",
            timestamp="2025-07-22T10:00:00-07:00"), scientific_metadata={"imaging_mode": "AC Mode", "scan_size_x_m": 5e-6})

        rows = self.client.get(f"{API}/recent-datasets").get_json()["rows"]
        mine = next(r for r in rows if r["File"] == "Image0003.ibw")
        self.assertEqual({k: mine[k] for k in ("Sample", "Mode", "Scan size (µm)", "Pixels", "Rate (Hz)", "Channels")},
                         {"Sample": "TF00235", "Mode": "AC Mode", "Scan size (µm)": "10", "Pixels": "512 × 512",
                          "Rate (Hz)": "0.5008", "Channels": "HeightRetrace, PhaseRetrace"})
        old = next(r for r in rows if r["File"] == "250722-Image0001.ibw")
        self.assertEqual(old["Scan size (µm)"], "5")
        csv = self.client.get(f"{API}/recent-datasets/jupiter_afm_recent_datasets.csv")
        self.assertEqual(csv.status_code, 200)

    def test_series_fill_route_is_there(self):
        r = self.client.post(f"{API}/resolve-sample-names", json={"names": ["TF00235"]})
        self.assertEqual(r.get_json()["samples"]["TF00235"]["unique_id"], self.film)


if __name__ == "__main__":
    unittest.main()
