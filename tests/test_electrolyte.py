"""Electrochemistry sample creator routes (tools/electrolyte)."""
import os
import unittest
from unittest.mock import patch

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from app import create_app
from crucible import Dataset, Sample
from routes.shared import cruc_client
from tests import fake_crucible
import tools.electrolyte as ec

ELECTROLYTE = {
    "name": "TEST_KHCO3",
    "preparation_date": "2026-12-01",
    "concentration": "1 M",
    "ingredients": [{"type": "KHCO3", "amount": "10 g"}],
}


class ElectrolyteTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        ec._ingredient_types_cache.clear()
        self.addCleanup(ec._ingredient_types_cache.clear)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test-secret")
        self.client = app.test_client()
        self.orcid = "0000-0001-2345-6789"
        self.store["users"][self.orcid] = {"unique_id": self.orcid, "orcid": self.orcid}
        self.store["user_projects"][self.orcid] = [{"project_id": "proj-1"}, {"project_id": "proj-2"}]
        self.select_project("proj-1")

    def select_project(self, project_id):
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": self.orcid, "user_name": "Test User (@tester)",
                            "projects": ["proj-1", "proj-2"], "selected_project": project_id}

    def post(self, path, body):
        return self.client.post(f"/electrolyte/api{path}", json=body)

    def record_of(self, sample_id):
        datasets = [d for s, d in self.store["sample_datasets"] if s == sample_id]
        self.assertEqual(len(datasets), 1)
        return self.store["datasets"][datasets[0]]

    # page

    def test_page_offers_every_sample_type(self):
        html = self.client.get("/electrolyte/").get_data(as_text=True)
        self.assertIn("Electrochemistry Sample Creator", html)
        for marker in ('id="electrolyte-form"', 'id="ec-membrane-form"', 'id="ec-reference_electrode-form"',
                       'id="ec-cell_design-form"', 'data-group="anode_endplate"', "const EC_SAMPLE_TYPES"):
            self.assertIn(marker, html)

    # electrolyte

    def test_electrolyte_ph_and_storage_are_optional(self):
        res = self.post("/create", ELECTROLYTE)
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        meta = self.record_of(res.get_json()["unique_id"])["scientific_metadata"]
        self.assertNotIn("electrolyte_pH", meta)
        self.assertNotIn("storage_room", meta)

    def test_electrolyte_stores_ph_method_and_storage_location(self):
        res = self.post("/create", {**ELECTROLYTE, "ph": "8.3", "ph_method": "calculated",
                                    "storage_building": "67", "storage_room": "3119", "storage_details": ""})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        sample_id = res.get_json()["unique_id"]
        meta = self.record_of(sample_id)["scientific_metadata"]
        self.assertEqual(meta["electrolyte_pH"], 8.3)
        self.assertEqual(meta["electrolyte_pH_method"], "calculated")
        self.assertEqual((meta["storage_building"], meta["storage_room"]), ("67", "3119"))
        self.assertNotIn("storage_details", meta)

        loaded = self.post("/existing-preparation", {"sample_id": sample_id, "name": "TEST_KHCO3"}).get_json()
        self.assertEqual((loaded["ph_method"], loaded["storage_room"]), ("calculated", "3119"))

    def test_electrolyte_rejects_a_bad_ph_or_method(self):
        self.assertEqual(self.post("/create", {**ELECTROLYTE, "ph": "15"}).status_code, 400)
        self.assertEqual(self.post("/create", {**ELECTROLYTE, "ph": "7", "ph_method": "guessed"}).status_code, 400)

    # ingredient typeahead

    def test_ingredient_types_read_the_projects_preparations_once_and_cache(self):
        self.post("/create", ELECTROLYTE)
        self.post("/create", {**ELECTROLYTE, "name": "TEST_KOH", "ingredients": [{"type": "KOH", "amount": "5 g"},
                                                                              {"type": "khco3", "amount": "1 g"}]})
        self.select_project("proj-2")
        self.post("/create", {**ELECTROLYTE, "name": "TEST_other", "ingredients": [{"type": "NaCl", "amount": "1 g"}]})
        self.select_project("proj-1")

        with patch.object(cruc_client.datasets, "list", wraps=cruc_client.datasets.list) as listing:
            first = self.client.get("/electrolyte/api/ingredient-types").get_json()
            second = self.client.get("/electrolyte/api/ingredient-types").get_json()
        self.assertEqual(first["types"], ["KHCO3", "khco3", "KOH"])
        self.assertEqual(second, first)
        self.assertEqual(listing.call_count, 1)
        self.assertTrue(listing.call_args.kwargs.get("include_metadata"))

    def test_creating_an_electrolyte_refreshes_the_ingredient_types(self):
        self.client.get("/electrolyte/api/ingredient-types")
        self.post("/create", ELECTROLYTE)
        self.assertEqual(self.client.get("/electrolyte/api/ingredient-types").get_json()["types"], ["KHCO3"])

    # other sample types

    def test_creates_a_membrane_with_a_validated_record_dataset(self):
        res = self.post("/samples/membrane/create", {
            "name": "TEST_Nafion_117", "membrane_type": "Nafion 117", "thickness_um": "183",
            "acquisition_date": "2026-11-30", "batch_number": "", "description": "Automated test sample",
            "not_a_field": "ignored",
        })
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        data = res.get_json()
        sample = self.store["samples"][data["unique_id"]]
        self.assertEqual(sample["sample_type"], "membrane")
        self.assertEqual(sample["description"], "Automated test sample")
        self.assertEqual(sample["project_id"], "proj-1")

        record = self.record_of(data["unique_id"])
        self.assertEqual(record["unique_id"], data["dataset_id"])
        self.assertEqual(record["measurement"], "membrane record")
        self.assertEqual(record["project_id"], "proj-1")
        self.assertEqual(record["scientific_metadata"], {
            "membrane_type": "Nafion 117", "thickness_um": 183.0, "acquisition_date": "2026-11-30",
        })

    def test_sample_fields_are_validated(self):
        cases = [
            ("membrane", {"name": "x"}, "Membrane Type is required"),
            ("membrane", {"name": "x", "membrane_type": "N", "thickness_um": "thin"}, "Thickness (μm) must be a number"),
            ("membrane", {"name": "x", "membrane_type": "N", "acquisition_date": "30/11/2026"}, "must be a date"),
            ("reference_electrode", {"name": "x", "electrode_type": "Pt wire"}, "Electrode Type must be one of"),
            ("cell_design", {"cell_type": "flow_cell"}, "Cell Design name is required"),
        ]
        for type_key, body, message in cases:
            with self.subTest(type_key=type_key, body=body):
                res = self.post(f"/samples/{type_key}/create", body)
                self.assertEqual(res.status_code, 400)
                self.assertIn(message, res.get_json()["error"])
        self.assertEqual(self.store["samples"], {})

    def test_unknown_type_login_and_project_are_checked(self):
        self.assertEqual(self.post("/samples/potato/create", {"name": "x"}).status_code, 404)
        with self.client.session_transaction() as sess:
            sess.clear()
        self.assertEqual(self.post("/samples/membrane/create", {"name": "x", "membrane_type": "N"}).status_code, 401)

    def test_duplicate_names_need_confirmation(self):
        cruc_client.samples.create(Sample(sample_name="TEST_RE_01", sample_type="electrode",
                                          project_id="proj-1", owner=self.orcid))
        body = {"name": "TEST_RE_01", "electrode_type": "Ag/AgCl"}
        res = self.post("/samples/reference_electrode/create", body)
        self.assertEqual(res.status_code, 409)
        self.assertTrue(res.get_json()["exists"])

        res = self.post("/samples/reference_electrode/create", {**body, "allow_duplicate": True})
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["sample_type"], "reference electrode")

    def test_a_failed_record_dataset_names_the_created_sample(self):
        with patch.object(cruc_client.datasets, "create", side_effect=RuntimeError("boom")):
            res = self.post("/samples/cell_design/create", {"name": "TEST_cell", "cell_type": "flow_cell"})
        self.assertEqual(res.status_code, 500)
        body = res.get_json()
        self.assertIn(body["unique_id"], body["error"])
        self.assertIn(body["unique_id"], self.store["samples"])


if __name__ == "__main__":
    unittest.main()
