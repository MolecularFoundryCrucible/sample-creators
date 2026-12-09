"""Jasco CD folder uploader (routes/folder_rows_common.py with tools/jasco_cd)."""
import os
import unittest

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from crucible.models import Dataset, Sample  # noqa: E402

from app import create_app  # noqa: E402
from routes.shared import cruc_client  # noqa: E402
from tests import fake_crucible  # noqa: E402
import tools.jasco_cd as cd  # noqa: E402

ORCID = "0000-0001-2345-6789"
SHA_A = "a" * 64
API = "/jasco-cd/api"


class JascoCdTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": ORCID, "selected_project": "proj-1", "projects": ["proj-1"]}
        self.film = cruc_client.samples.create(Sample(
            sample_name="AC-pre1 film 1", sample_type="thin film", project_id="proj-1", owner=ORCID))["unique_id"]
        self.foreign = cruc_client.samples.create(Sample(
            sample_name="elsewhere", sample_type="thin film", project_id="proj-2", owner=ORCID))["unique_id"]

    def _item(self, n=1, folder="CD", **extra):
        item = {"relative_path": f"AC-pre1/{folder}/#{n}", "sha256": extra.pop("sha256", ""),
                "sample_unique_id": self.film, "pair_label": f"{folder}_{n}",
                "front_file": f"front-{n}.jws", "back_file": f"back-{n}.jws"}
        item.update(extra)
        return {k: v for k, v in item.items() if v is not None}

    def _create(self, *items, **body):
        return self.client.post(f"{API}/create-datasets", json={"items": list(items), **body})

    def test_page_and_division_card(self):
        html = self.client.get("/jasco-cd/").get_data(as_text=True)
        self.assertIn('id="fr-folder"', html)
        self.assertIn(f'data-ingestor="{cd.INGESTOR}"', html)
        self.assertIn("js/jasco_cd.js", html)
        self.assertIn("js/folder_rows.js", html)
        self.assertIn("Bio - Jasco CD", self.client.get("/division/b67").get_data(as_text=True))

    def test_creates_one_dataset_per_pair_with_its_exports(self):
        r = self._create(self._item(1, front_txt="front-1.txt", back_txt="back-1.txt", row=0),
                         self._item(1, folder="CD-washed", row=1), comment="AC-pre1 series")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        first, washed = r.get_json()["results"]
        self.assertNotEqual(first["dataset_mfid"], washed["dataset_mfid"])
        ds = self.store["datasets"][first["dataset_mfid"]]
        self.assertEqual(ds["dataset_name"], "CD_1_CD_on_AC-pre1_film_1")
        self.assertEqual((ds["measurement"], ds["data_type"], ds["data_format"]), ("CD", "CD Spectrum", "jws"))
        self.assertEqual(ds["instrument_mfid"], cd.INSTRUMENT_MFID)
        # The upload time, until JascoCdIngestor sets the front side's measurement start.
        self.assertTrue(ds.get("timestamp"))
        self.assertEqual(ds["scientific_metadata"], {
            "source_file": "front-1.jws", "relative_path": "AC-pre1/CD/#1",
            "front_file": "front-1.jws", "front_txt": "front-1.txt",
            "back_file": "back-1.jws", "back_txt": "back-1.txt",
            "pair_label": "CD_1", "linked_sample_name": "AC-pre1 film 1", "comment": "AC-pre1 series"})
        self.assertEqual(self.store["datasets"][washed["dataset_mfid"]]["dataset_name"], "CD-washed_1_CD_on_AC-pre1_film_1")
        self.assertIn((self.film, first["dataset_mfid"]), set(self.store["sample_datasets"]))

    def test_one_side_is_enough(self):
        r = self._create(self._item(3, back_file=None))
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        sci = self.store["datasets"][r.get_json()["results"][0]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual((sci["front_file"], sci.get("back_file")), ("front-3.jws", None))

    def test_rejects_rows_without_jws_or_with_mismatched_exports(self):
        for item in (self._item(front_file=None, back_file=None, front_txt="front-1.txt"),
                     self._item(front_file="front-1.txt"),
                     self._item(front_txt="back-1.txt"),
                     self._item(back_file=None, back_txt="back-1.txt"),
                     self._item(back_file="front-1.jws")):
            r = self._create(item)
            self.assertEqual(r.status_code, 400, item)
        self.assertEqual(self.store["datasets"], {})

    def test_foreign_sample_blocks_the_upload(self):
        r = self._create(self._item(1, row=0), self._item(2, row=1, sample_unique_id=self.foreign))
        self.assertEqual(r.status_code, 400)
        self.assertEqual([p["row"] for p in r.get_json()["rows"]], [1])
        self.assertEqual(self.store["datasets"], {})

    def test_reupload_reports_present_files_with_their_mfids(self):
        item = self._item(1, sha256=SHA_A)
        dsid = self._create(item).get_json()["results"][0]["dataset_mfid"]
        self.store["files"][dsid] = [{"filename": "front-1.jws", "sha256_hash": SHA_A, "mfid": "file-front"},
                                     {"filename": "front-1.txt", "mfid": "file-front-txt"}]
        again = self._create(item).get_json()["results"][0]
        self.assertEqual(again["dataset_mfid"], dsid)
        self.assertTrue(again["reused"] and again["file_present"])
        # Only the row's own files are reported; the ingestor-written export isn't one of them.
        self.assertEqual(again["present_files"], {"front-1.jws": "file-front"})
        self.assertEqual(len(self.store["datasets"]), 1)

    def test_logbook_reads_ingestor_metadata_and_hides_children(self):
        parent = self._create(self._item(1)).get_json()["results"][0]["dataset_mfid"]
        sci = dict(self.store["datasets"][parent]["scientific_metadata"])
        sci["measurement_parameters"] = {"x_initial_nm": 550.0, "x_final_nm": 300.0, "bandwidth": "1.00 nm",
                                         "scanning_speed": "200 nm/min", "accumulations": 1}
        self.store["datasets"][parent]["scientific_metadata"] = sci
        self.store["datasets"][parent]["timestamp"] = "2026-09-11T21:38:08-07:00"
        cruc_client.datasets.create(Dataset(
            dataset_name="front/back-1 CD pair", owner=ORCID, project_id="proj-1",
            instrument_mfid=cd.INSTRUMENT_MFID, data_format="csv", measurement="CD"),
            scientific_metadata={"parent_dataset_mfid": parent})

        rows = self.client.get(f"{API}/recent-datasets").get_json()["rows"]
        self.assertEqual(len(rows), 1)
        self.assertEqual({k: rows[0][k] for k in ("Date", "Sample", "Measurement", "Sides", "Range (nm)",
                                                  "Bandwidth", "Scan speed", "Accum.")},
                         {"Date": "2026-09-11 21:38", "Sample": "AC-pre1 film 1", "Measurement": "CD_1",
                          "Sides": "front + back", "Range (nm)": "550 – 300", "Bandwidth": "1.00 nm",
                          "Scan speed": "200 nm/min", "Accum.": "1"})
        csv = self.client.get(f"{API}/recent-datasets/jasco_cd_recent_datasets.csv")
        self.assertEqual(csv.status_code, 200)
        self.assertIn("CD_1", csv.get_data(as_text=True))

    def test_routes_need_login(self):
        with self.client.session_transaction() as sess:
            sess.clear()
        self.assertIn(self._create(self._item()).status_code, (401, 403))
        self.assertIn(self.client.get(f"{API}/recent-datasets").status_code, (401, 403))


if __name__ == "__main__":
    unittest.main()
