import os
import unittest

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from crucible.models import Sample  # noqa: E402

from app import create_app  # noqa: E402
from routes.shared import cruc_client  # noqa: E402
from tests import fake_crucible  # noqa: E402
import routes.b30_xrd120  # noqa: E402
import tools.b30_xrd120 as xrd  # noqa: E402

ORCID = "0000-0001-2345-6789"
SHA_A = "a" * 64


class Xrd120Tests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": ORCID, "selected_project": "proj-1", "projects": ["proj-1"]}
        self.film = self._sample("LMTO film 1114-1", "proj-1")
        self.film2 = self._sample("LMTO film 213-3-3", "proj-1")
        self.foreign = self._sample("LMTO elsewhere", "proj-2")

    def _sample(self, name, project):
        return cruc_client.samples.create(Sample(sample_name=name, sample_type="thin film",
                                                 project_id=project, owner=ORCID))["unique_id"]

    def _item(self, filename, sample, **extra):
        return {"filename": filename, "relative_path": f"Tim/{filename}", "sha256": extra.pop("sha256", ""),
                "sample_unique_id": sample, "scan_start": "2023-08-02T17:04:10", **extra}

    def test_routes_alias_and_registration(self):
        self.assertIs(routes.b30_xrd120, xrd)
        self.assertEqual(xrd.INSTRUMENT_MFID, "06h38vfn59v4s5xnr67ay6hadg")
        self.assertEqual(xrd.INGESTOR, "RigakuSmartLab120Ingestor")

    def test_page_renders(self):
        html = self.client.get("/b30-xrd120/").get_data(as_text=True)
        self.assertIn('id="fr-folder"', html)
        self.assertIn("webkitdirectory", html)
        self.assertIn('data-ingestor="RigakuSmartLab120Ingestor"', html)
        self.assertIn("js/rigaku_xrd.js", html)
        self.assertIn("js/folder_rows.js", html)

    def test_division_page_lists_tool(self):
        html = self.client.get("/division/b30").get_data(as_text=True)
        self.assertIn("B30 XRD-120", html)

    # ----- sample search -----

    def test_search_by_barcode(self):
        r = self.client.post("/b30-xrd120/api/search-samples", json={"q": self.film})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json()["samples"], [
            {"unique_id": self.film, "sample_name": "LMTO film 1114-1", "sample_type": "thin film"}])
        self.assertTrue(r.get_json()["exact"])

    def test_search_by_barcode_in_other_project_is_refused(self):
        r = self.client.post("/b30-xrd120/api/search-samples", json={"q": self.foreign})
        self.assertEqual(r.status_code, 403)

    def test_search_by_name_stays_in_project(self):
        r = self.client.post("/b30-xrd120/api/search-samples", json={"q": "lmto"})
        self.assertEqual(r.status_code, 200)
        ids = {s["unique_id"] for s in r.get_json()["samples"]}
        self.assertEqual(ids, {self.film, self.film2})

    def test_search_needs_three_characters(self):
        r = self.client.post("/b30-xrd120/api/search-samples", json={"q": "lm"})
        self.assertEqual(r.status_code, 400)

    def test_search_requires_login(self):
        with self.client.session_transaction() as sess:
            sess.clear()
        r = self.client.post("/b30-xrd120/api/search-samples", json={"q": "lmto"})
        self.assertEqual(r.status_code, 401)

    # ----- dataset creation -----

    def test_creates_one_dataset_per_file_linked_to_its_sample(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={
            "comment": "batch 1",
            "items": [self._item("1114-1.ras", self.film, row=0),
                      self._item("20230728_213-3-3.ras", self.film2, row=1,
                                 scan_start="2023-08-02T18:27:42")],
        })
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        results = r.get_json()["results"]
        self.assertEqual([res["ok"] for res in results], [True, True])
        self.assertEqual([res["row"] for res in results], [0, 1])

        ds1 = self.store["datasets"][results[0]["dataset_mfid"]]
        ds2 = self.store["datasets"][results[1]["dataset_mfid"]]
        self.assertEqual(ds1["dataset_name"], "1114-1_XRD_on_LMTO_film_1114-1")
        self.assertEqual(ds1["measurement"], "XRD")
        self.assertEqual(ds1["data_type"], "XRD Pattern")
        self.assertEqual(ds1["data_format"], "ras")
        self.assertEqual(ds1["instrument_mfid"], "06h38vfn59v4s5xnr67ay6hadg")
        self.assertEqual(ds1["timestamp"], "2023-08-02T17:04:10-07:00")
        self.assertEqual(ds2["timestamp"], "2023-08-02T18:27:42-07:00")
        self.assertEqual(ds1["scientific_metadata"], {
            "source_file": "1114-1.ras", "relative_path": "Tim/1114-1.ras",
            "linked_sample_name": "LMTO film 1114-1", "comment": "batch 1"})

        links = set(self.store["sample_datasets"])
        self.assertIn((self.film, results[0]["dataset_mfid"]), links)
        self.assertIn((self.film2, results[1]["dataset_mfid"]), links)
        self.assertNotIn((self.film, results[1]["dataset_mfid"]), links)
        self.assertTrue(results[0]["hub_url"].endswith(f"/datasets/{results[0]['dataset_mfid']}"))

    def test_winter_scan_gets_standard_time_offset(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("Si_reference.ras", self.film, scan_start="2026-11-10T19:43:04")]})
        dsid = r.get_json()["results"][0]["dataset_mfid"]
        self.assertEqual(self.store["datasets"][dsid]["timestamp"], "2026-11-10T19:43:04-08:00")

    def test_any_foreign_or_missing_sample_blocks_the_whole_upload(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("a.ras", self.film, row=0),
                      self._item("b.ras", self.foreign, row=1),
                      self._item("c.ras", "0tnosuchsample000000000000", row=2)],
        })
        self.assertEqual(r.status_code, 400)
        self.assertEqual([p["row"] for p in r.get_json()["rows"]], [1, 2])
        self.assertEqual(self.store["datasets"], {})

    def test_every_row_needs_a_sample(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("a.ras", self.film), self._item("b.ras", "")]})
        self.assertEqual(r.status_code, 400)
        self.assertIn("no sample", r.get_json()["error"])
        self.assertEqual(self.store["datasets"], {})

    def test_only_ras_files_are_accepted(self):
        r = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("a_Theta_2-Theta.asc", self.film)]})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.store["datasets"], {})

    def test_same_file_again_reuses_dataset_and_skips_upload(self):
        first = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("1114-1.ras", self.film, sha256=SHA_A)]}).get_json()["results"][0]
        dsid = first["dataset_mfid"]
        self.store["files"][dsid] = [{"filename": "1114-1.ras", "sha256_hash": SHA_A}]

        again = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("1114-1.ras", self.film, sha256=SHA_A)]}).get_json()["results"][0]
        self.assertEqual(again["dataset_mfid"], dsid)
        self.assertTrue(again["reused"])
        self.assertTrue(again["file_present"])
        self.assertEqual(len(self.store["datasets"]), 1)

    def test_logbook_route_lists_this_instrument_only(self):
        self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("1114-1.ras", self.film)]})
        r = self.client.get("/b30-xrd120/api/recent-datasets?limit=10")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        rows = r.get_json()["rows"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["Sample"], "LMTO film 1114-1")
        self.assertEqual(rows[0]["File"], "1114-1.ras")
        csv = self.client.get("/b30-xrd120/api/recent-datasets/b30_xrd120_recent_datasets.csv")
        self.assertEqual(csv.status_code, 200)
        self.assertIn("1114-1.ras", csv.get_data(as_text=True))

    def test_logbook_lists_the_instrument_across_projects(self):
        from crucible.models import Dataset
        cruc_client.datasets.create(Dataset(
            dataset_name="elsewhere", owner=ORCID, project_id="proj-2",
            instrument_mfid=xrd.INSTRUMENT_MFID, data_format="ras", measurement="XRD"),
            scientific_metadata={"source_file": "other.ras"})
        rows = self.client.get("/b30-xrd120/api/recent-datasets").get_json()["rows"]
        self.assertEqual([r["File"] for r in rows], ["other.ras"])

    def test_logbook_hides_ingestor_child_datasets(self):
        from crucible.models import Dataset
        parent = self.client.post("/b30-xrd120/api/create-datasets", json={
            "items": [self._item("1114-1.ras", self.film)]}).get_json()["results"][0]["dataset_mfid"]
        cruc_client.datasets.create(Dataset(
            dataset_name="1114-1 2theta-cps", owner=ORCID, project_id="proj-1",
            instrument_mfid=xrd.INSTRUMENT_MFID, data_format="txt", measurement="XRD"),
            scientific_metadata={"source_file": "1114-1.ras", "parent_dataset_mfid": parent})
        rows = self.client.get("/b30-xrd120/api/recent-datasets").get_json()["rows"]
        self.assertEqual([r["File"] for r in rows], ["1114-1.ras"])
        self.assertEqual(rows[0]["Sample"], "LMTO film 1114-1")

    def test_instrument_is_not_resolved_at_import(self):
        import importlib
        from unittest.mock import patch
        with patch("routes.shared.instrument_mfid", side_effect=AssertionError("resolved at import")):
            importlib.reload(xrd)
        importlib.reload(xrd)

    def test_logbook_row(self):
        from routes.rigaku_xrd_common import dataset_to_row
        row = dataset_to_row({
            "unique_id": "ds1",
            "timestamp": "2023-08-03T00:04:10+00:00",
            "owner_orcid": ORCID,
            "scientific_metadata": {
                "linked_sample_name": "LMTO film 1114-1",
                "source_file": "1114-1.ras",
                "scan_axes": ["Theta/2-Theta"],
                "optics": "BB focusing",
                "operator": "xrd",
                "scans": [{"angle_range_deg": [3.0, 60.0]}],
            },
        })
        self.assertEqual(row["Date"], "2023-08-02 17:04")
        self.assertEqual(row["Sample"], "LMTO film 1114-1")
        self.assertEqual(row["File"], "1114-1.ras")
        self.assertEqual(row["Scan Axis"], "Theta/2-Theta")
        self.assertEqual(row["Range (°)"], "3 – 60")
        self.assertEqual(row["Optics"], "BB focusing")


if __name__ == "__main__":
    unittest.main()
