"""B30 GC-EC routes: one GC set dataset plus an optional EC dataset per upload."""
import os
import unittest
from unittest.mock import patch

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from app import create_app
from crucible import Dataset, Sample
from routes.shared import cruc_client
from tests import fake_crucible

INSTRUMENT_MFID = "0tmfg17radzgf000w544pxmwer"


class B30GcEcTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test-secret")
        self.client = app.test_client()
        self.orcid = "0000-0001-2345-6789"
        self.store["users"][self.orcid] = {"unique_id": self.orcid, "orcid": self.orcid}
        self.store["user_projects"][self.orcid] = [{"project_id": "proj-1"}, {"project_id": "proj-2"}]
        self.select_project("proj-1")

    def select_project(self, project_id):
        with self.client.session_transaction() as sess:
            sess["user"] = {
                "orcid": self.orcid,
                "user_name": "Test User (@tester)",
                "projects": ["proj-1", "proj-2"],
                "selected_project": project_id,
            }

    def sample(self, name, project_id="proj-1"):
        return cruc_client.samples.create(Sample(
            sample_name=name, sample_type="electrode", project_id=project_id, owner=self.orcid,
        ))["unique_id"]

    def materials(self, project_id="proj-1"):
        return {
            "anode_sample_mfid": self.sample("Anode", project_id),
            "cathode_sample_mfid": self.sample("Cathode", project_id),
            "anolyte_sample_mfid": self.sample("Anolyte", project_id),
        }

    def dataset_with_file(self, name, sha256, filename, project_id="proj-1"):
        dsid = cruc_client.datasets.create(Dataset(
            dataset_name=name, project_id=project_id, owner=self.orcid, instrument_mfid=INSTRUMENT_MFID,
        ))["dataset_mfid"]
        self.store["files"][dsid] = [{"mfid": "F" + sha256[:25], "filename": filename, "sha256_hash": sha256}]
        return dsid

    # prepare-preview

    def test_prepare_preview_is_read_only_and_resolves_materials(self):
        before = len(self.store["datasets"])
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "1" * 64, "ec_sha256": "2" * 64, **self.materials(),
        })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        self.assertEqual(data["gc"], {"dsid": None, "reused_dataset": False})
        self.assertEqual(data["ec"], {"dsid": None, "reused_dataset": False, "file": None})
        self.assertEqual(data["resolved_materials"]["anode"]["sample_name"], "Anode")
        self.assertEqual(len(self.store["datasets"]), before)

    def test_prepare_preview_without_mpt_has_no_ec(self):
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={"gc_sha256": "1" * 64, **self.materials()})
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(res.get_json()["ec"])

    def test_prepare_preview_materials_are_optional(self):
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={"gc_sha256": "1" * 64})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["resolved_materials"], {})

        materials = self.materials()
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "1" * 64, **materials, "cathode_sample_mfid": "",
        })
        self.assertEqual(res.status_code, 200)
        self.assertEqual(set(res.get_json()["resolved_materials"]), {"anode", "anolyte"})

    def test_prepare_preview_requires_gc_hash_and_checks_given_materials(self):
        materials = self.materials()

        res = self.client.post("/b30-gc-ec/api/prepare-preview", json=materials)
        self.assertEqual(res.status_code, 400)
        self.assertIn("gc_sha256", res.get_json()["error"])

        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "1" * 64, **self.materials("proj-2"),
        })
        self.assertEqual(res.status_code, 400)
        self.assertIn("No Anode sample found", res.get_json()["error"])

    def test_prepare_preview_reuses_gc_and_ec_datasets_separately(self):
        gc_dsid = self.dataset_with_file("GC set", "a" * 64, "set_FID.LOG")
        ec_dsid = self.dataset_with_file("EC run", "b" * 64, "EC.mpt")
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "a" * 64, "ec_sha256": "b" * 64, **self.materials(),
        })
        data = res.get_json()
        self.assertEqual(data["gc"], {"dsid": gc_dsid, "reused_dataset": True})
        self.assertEqual(data["ec"], {"dsid": ec_dsid, "reused_dataset": True, "file": None})

    def interrupted_set(self, ec_files):
        """A set whose earlier upload made the parent, GC and EC datasets; EC holds ec_files."""
        first = self.confirm(self.materials()).get_json()
        gc_dsid, ec_dsid = first["gc"]["dataset_mfid"], first["ec"]["dataset_mfid"]
        self.store["datasets"][gc_dsid]["scientific_metadata"]["gc_set"] = {"first_run": "r_FID07"}
        self.store["files"][ec_dsid] = ec_files
        return gc_dsid, ec_dsid

    def preview_with_ec(self, gc_dsid, ec_sha="e" * 64):
        return self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_dsid": gc_dsid, "ec_sha256": ec_sha, "ec_filename": "run_CA.mpt",
        }).get_json()["ec"]

    def test_prepare_preview_reuses_an_empty_ec_child_left_by_an_interrupted_upload(self):
        gc_dsid, ec_dsid = self.interrupted_set([])
        self.assertEqual(self.preview_with_ec(gc_dsid), {"dsid": ec_dsid, "reused_dataset": True, "file": {"state": "new"}})

    def test_prepare_preview_reports_a_changed_mpt_in_the_ec_child(self):
        gc_dsid, ec_dsid = self.interrupted_set([
            {"mfid": "F" * 26, "filename": "run_CA.mpt", "sha256_hash": "d" * 64, "etag": "etag-1"},
        ])
        self.assertEqual(self.preview_with_ec(gc_dsid), {
            "dsid": ec_dsid, "reused_dataset": True,
            "file": {"state": "changed", "file_mfid": "F" * 26, "etag": "etag-1", "ingestion": None},
        })

    def test_prepare_preview_reports_whether_a_stored_mpt_was_ingested(self):
        # A stored .mpt whose ingestion request failed outright has no request: the page asks again.
        stored = {"mfid": "F" * 26, "filename": "run_CA.mpt", "sha256_hash": "e" * 64, "etag": "etag-1"}
        gc_dsid, ec_dsid = self.interrupted_set([stored])
        self.assertEqual(self.preview_with_ec(gc_dsid)["file"],
                         {"state": "stored", "file_mfid": "F" * 26, "etag": "etag-1", "ingestion": None})

        self.store["ingestion_requests"][ec_dsid] = [
            {"id": 7, "file_mfid": "F" * 26, "status": "complete", "ingestion_class": "BiologicMptIngestor",
             "time_created": "t7"},
        ]
        self.assertEqual(self.preview_with_ec(gc_dsid)["file"]["ingestion"], {
            "request_id": 7, "status": "complete", "ingestion_class": "BiologicMptIngestor",
            "time_created": "t7", "current": True,
        })

    def preview_with_ec_and_mf(self, gc_dsid, mf_sha="f" * 64):
        return self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_dsid": gc_dsid, "ec_sha256": "e" * 64, "ec_filename": "run_CA.mpt",
            "mf_sha256": mf_sha, "mf_filename": "2026-11-18_16-57-51_flows.txt",
        }).get_json()

    def test_prepare_preview_keeps_the_empty_ec_and_mass_flow_children_apart(self):
        first = self.confirm(self.materials(), with_mf=True).get_json()
        ec_dsid, mf_dsid = first["ec"]["dataset_mfid"], first["mf"]["dataset_mfid"]
        data = self.preview_with_ec_and_mf(first["gc"]["dataset_mfid"])
        self.assertEqual(data["ec"]["dsid"], ec_dsid)
        self.assertEqual(data["mf"], {"dsid": mf_dsid, "reused_dataset": True, "file": {"state": "new"}})

    def test_prepare_preview_does_not_take_the_ec_child_for_a_missing_mass_flow_child(self):
        first = self.confirm(self.materials()).get_json()
        data = self.preview_with_ec_and_mf(first["gc"]["dataset_mfid"])
        self.assertEqual(data["ec"]["dsid"], first["ec"]["dataset_mfid"])
        self.assertEqual(data["mf"], {"dsid": None, "reused_dataset": False, "file": None})

    def test_prepare_preview_reuses_a_mass_flow_dataset_by_hash_and_has_none_without_one(self):
        mf_dsid = self.dataset_with_file("Mass flow", "c" * 64, "flows.txt")
        data = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "a" * 64, "mf_sha256": "c" * 64, "mf_filename": "flows.txt",
        }).get_json()
        self.assertEqual(data["mf"]["dsid"], mf_dsid)
        self.assertEqual(data["mf"]["file"]["state"], "stored")
        self.assertIsNone(self.client.post("/b30-gc-ec/api/prepare-preview", json={"gc_sha256": "a" * 64}).get_json()["mf"])

    def test_prepare_preview_does_not_reuse_an_ec_child_holding_another_file(self):
        gc_dsid, _ = self.interrupted_set([{"mfid": "F" * 26, "filename": "other.mpt", "sha256_hash": "d" * 64}])
        self.assertEqual(self.preview_with_ec(gc_dsid), {"dsid": None, "reused_dataset": False, "file": None})

    def test_prepare_preview_does_not_reuse_a_combined_dataset_for_both(self):
        dsid = self.dataset_with_file("Old combined upload", "a" * 64, "set_FID.LOG")
        self.store["files"][dsid].append({"mfid": "F" + "b" * 25, "filename": "EC.mpt", "sha256_hash": "b" * 64})
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "a" * 64, "ec_sha256": "b" * 64, **self.materials(),
        })
        data = res.get_json()
        self.assertEqual(data["gc"], {"dsid": None, "reused_dataset": False})
        self.assertEqual(data["ec"], {"dsid": None, "reused_dataset": False, "file": None})

    def test_prepare_preview_reuse_is_scoped_to_the_selected_project(self):
        self.dataset_with_file("GC set", "a" * 64, "set_FID.LOG", project_id="proj-1")
        self.select_project("proj-2")
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "a" * 64, **self.materials("proj-2"),
        })
        self.assertEqual(res.get_json()["gc"], {"dsid": None, "reused_dataset": False})

    # confirm-upload

    def confirm(self, materials, with_ec=True, gc_dsid=None, ec_dsid=None, with_mf=False):
        body = {
            "gc": {
                "dsid": gc_dsid,
                "dataset_fields": {
                    "dataset_name": "20260924_01_testing",
                    "measurement": "Gas Chromatography",
                    "data_type": "GC Peak Table",
                    "timestamp": "2026-01-27T17:37:03",
                },
                "scientific_metadata": {"technique": "gas chromatography", "gc_set": {"runs": 2}},
                "keywords": ["FID", "TCD"],
            },
            "gc_instrument": "b30_sri_gc1",
            **materials,
        }
        if with_ec:
            body["ec"] = {
                "dsid": ec_dsid,
                "dataset_fields": {"dataset_name": "EC", "measurement": "Chronoamperometry"},
                "scientific_metadata": {"technique": "electrochemistry"},
                "keywords": ["CO2RR"],
            }
        if with_mf:
            body["mf"] = {
                "dataset_fields": {"dataset_name": "MF", "measurement": "Mass Flow"},
                "scientific_metadata": {"mass_flow_roles": {"cathode_inlet": "2"}},
                "keywords": ["mass flow"],
            }
        return self.client.post("/b30-gc-ec/api/confirm-upload", json=body)

    def links_of(self, parent):
        return {child: self.store["dataset_link_types"][(p, child)] for p, child in self.store["dataset_links"] if p == parent}

    def test_a_failed_sample_link_reports_the_datasets_already_saved(self):
        with patch.object(cruc_client.datasets, "link_sample", side_effect=RuntimeError("403")):
            res = self.confirm({"anode_sample_mfid": self.sample("Anode")})
        self.assertEqual(res.status_code, 500)
        body = res.get_json()
        self.assertIn("Failed linking sample", body["error"])
        self.assertEqual(set(body["datasets"]), {"gc", "parent", "ecs"})
        self.assertEqual(len(body["datasets"]["ecs"]), 1)

    def test_confirm_creates_parent_with_gc_and_ec_children_and_links_samples(self):
        materials = self.materials()
        res = self.confirm(materials)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        parent = data["parent"]["dataset_mfid"]
        gc_dsid = data["gc"]["dataset_mfid"]
        ec_dsid = data["ec"]["dataset_mfid"]
        self.assertEqual(len({parent, gc_dsid, ec_dsid}), 3)
        self.assertFalse(data["gc"]["reused"])
        self.assertIn(gc_dsid, data["gc"]["hub_url"])
        self.assertIn(parent, data["parent"]["hub_url"])

        gc = self.store["datasets"][gc_dsid]
        self.assertEqual(gc["dataset_name"], "20260924_01_testing")
        self.assertEqual(gc["measurement"], "Gas Chromatography")
        self.assertEqual(gc["data_type"], "GC Peak Table")
        self.assertEqual(gc["instrument_mfid"], INSTRUMENT_MFID)
        self.assertEqual(gc["scientific_metadata"]["gc_set"], {"runs": 2})
        self.assertEqual(self.store["datasets"][ec_dsid]["measurement"], "Chronoamperometry")

        rec = self.store["datasets"][parent]
        self.assertEqual(rec["dataset_name"], "20260924_01_testing")
        self.assertEqual(rec["measurement"], "GC-EC Experiment")
        self.assertEqual(rec["data_type"], "GC-EC Set")
        self.assertEqual(rec["instrument_mfid"], INSTRUMENT_MFID)
        self.assertEqual(rec["scientific_metadata"]["GC"]["runs"], 2)
        self.assertNotIn("gc_set", rec["scientific_metadata"])
        self.assertEqual(rec["scientific_metadata"]["children"], {"gc": "20260924_01_testing", "ec": ["EC"], "gc_coupled_ec": []})
        self.assertEqual(set(rec["keywords"]), {"FID", "TCD", "CO2RR"})

        self.assertEqual(self.links_of(parent), {gc_dsid: "is_part_of", ec_dsid: "is_part_of"})
        self.assertNotIn((gc_dsid, ec_dsid), self.store["dataset_links"])
        expected = set(materials.values())
        for dsid in (parent, gc_dsid, ec_dsid):
            linked = {s for s, d in self.store["sample_datasets"] if d == dsid}
            self.assertEqual(linked, expected)

    def test_parent_copies_the_sample_roles_not_the_ec_lab_header_fields(self):
        materials = self.materials()
        roles = {"anode": materials["anode_sample_mfid"], "anolyte": materials["anolyte_sample_mfid"]}
        body = {
            "gc": {"dataset_fields": {"dataset_name": "TEST_roles"},
                   "scientific_metadata": {"sample_roles": roles, "gc_set": {"first_run": "r1"}}},
            "ec": {"dataset_fields": {"dataset_name": "TEST_roles_EC"},
                   "scientific_metadata": {"sample_roles": roles, "anode_material": "Ir/Ta foil"}},
            "gc_instrument": "b30_sri_gc1",
            **materials,
        }
        data = self.client.post("/b30-gc-ec/api/confirm-upload", json=body).get_json()
        parent = self.store["datasets"][data["parent"]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual(parent["sample_roles"], roles)
        self.assertNotIn("anode_material", parent)
        ec = self.store["datasets"][data["ec"]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual(ec["anode_material"], "Ir/Ta foil")
        self.assertEqual(ec["sample_roles"], roles)

    def test_confirm_adds_a_mass_flow_child_next_to_gc_and_ec(self):
        materials = self.materials()
        res = self.confirm(materials, with_mf=True)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        parent, gc_dsid, ec_dsid, mf_dsid = (data[k]["dataset_mfid"] for k in ("parent", "gc", "ec", "mf"))
        self.assertEqual(len({parent, gc_dsid, ec_dsid, mf_dsid}), 4)
        mf = self.store["datasets"][mf_dsid]
        self.assertEqual(mf["measurement"], "Mass Flow")
        self.assertEqual(mf["scientific_metadata"]["mass_flow_roles"], {"cathode_inlet": "2"})
        self.assertEqual(self.links_of(parent), {gc_dsid: "is_part_of", ec_dsid: "is_part_of", mf_dsid: "is_part_of"})
        rec = self.store["datasets"][parent]["scientific_metadata"]
        self.assertEqual(rec["children"], {"gc": "20260924_01_testing", "ec": ["EC"], "gc_coupled_ec": [], "mass_flow": "MF"})
        self.assertNotIn("mass_flow_roles", rec)
        self.assertEqual(set(self.store["datasets"][parent]["keywords"]), {"FID", "TCD", "CO2RR", "mass flow"})
        for dsid in (parent, gc_dsid, ec_dsid, mf_dsid):
            self.assertEqual({s for s, d in self.store["sample_datasets"] if d == dsid}, set(materials.values()))

    def test_confirm_mass_flow_without_ec_and_the_default_has_none(self):
        data = self.confirm(self.materials(), with_ec=False, with_mf=True).get_json()
        self.assertIsNone(data["ec"])
        self.assertEqual(set(self.links_of(data["parent"]["dataset_mfid"])),
                         {data["gc"]["dataset_mfid"], data["mf"]["dataset_mfid"]})
        self.assertIsNone(self.confirm(self.materials()).get_json()["mf"])

    def test_confirm_rejects_a_mass_flow_that_is_not_an_object(self):
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
            "gc": {"dataset_fields": {"dataset_name": "TEST_mf"}}, "mf": "nope",
        })
        self.assertEqual(res.status_code, 400)

    def test_confirm_without_mpt_creates_parent_and_gc_only(self):
        before = len(self.store["datasets"])
        res = self.confirm(self.materials(), with_ec=False)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        self.assertIsNone(data["ec"])
        self.assertEqual(len(self.store["datasets"]), before + 2)
        parent = data["parent"]["dataset_mfid"]
        self.assertEqual(self.links_of(parent), {data["gc"]["dataset_mfid"]: "is_part_of"})
        self.assertEqual(self.store["datasets"][parent]["scientific_metadata"]["children"], {"gc": "20260924_01_testing"})

    def test_confirm_retry_reuses_parent_and_children_without_duplicate_links(self):
        materials = self.materials()
        first = self.confirm(materials).get_json()
        parent = first["parent"]["dataset_mfid"]
        gc_dsid, ec_dsid = first["gc"]["dataset_mfid"], first["ec"]["dataset_mfid"]
        datasets_before = len(self.store["datasets"])

        original_link = cruc_client.datasets.link

        def link_once(parent_id, child, relationship_type=None):
            if (parent_id, child) in self.store["dataset_links"]:
                raise RuntimeError("409 already linked")
            return original_link(parent_id, child, relationship_type)

        cruc_client.datasets.link = link_once
        self.addCleanup(lambda: setattr(cruc_client.datasets, "link", original_link))
        res = self.confirm(materials, gc_dsid=gc_dsid, ec_dsid=ec_dsid)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        self.assertTrue(data["gc"]["reused"])
        self.assertTrue(data["ec"]["reused"])
        self.assertTrue(data["parent"]["reused"])
        self.assertEqual(data["parent"]["dataset_mfid"], parent)
        self.assertEqual(len(self.store["datasets"]), datasets_before)
        self.assertEqual(self.store["dataset_links"].count((parent, gc_dsid)), 1)
        self.assertEqual(self.store["dataset_links"].count((parent, ec_dsid)), 1)

    def test_confirm_adds_ec_to_the_existing_parent_when_only_gc_is_reused(self):
        materials = self.materials()
        first = self.confirm(materials, with_ec=False).get_json()
        parent = first["parent"]["dataset_mfid"]
        data = self.confirm(materials, gc_dsid=first["gc"]["dataset_mfid"]).get_json()
        self.assertEqual(data["parent"]["dataset_mfid"], parent)
        self.assertEqual(set(self.links_of(parent)), {first["gc"]["dataset_mfid"], data["ec"]["dataset_mfid"]})

    def test_confirm_reports_files_already_in_a_reused_dataset(self):
        materials = self.materials()
        gc_dsid = self.dataset_with_file("GC set", "a" * 64, "20260924_ControlFile_Tobi.CON")
        data = self.confirm(materials, with_ec=False, gc_dsid=gc_dsid).get_json()
        self.assertTrue(data["gc"]["reused"])
        self.assertEqual(data["gc"]["existing_filenames"], ["20260924_ControlFile_Tobi.CON"])
        fresh = self.confirm(materials, with_ec=False).get_json()
        self.assertEqual(fresh["gc"]["existing_filenames"], [])

    def test_confirm_without_any_samples_links_none(self):
        res = self.confirm({}, with_ec=True)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        for kind in ("parent", "gc", "ec"):
            dsid = data[kind]["dataset_mfid"]
            self.assertEqual([s for s, d in self.store["sample_datasets"] if d == dsid], [])

    def ec_payload(self, name, technique, coupled, dsid=None):
        return {
            "dsid": dsid,
            "dataset_fields": {"dataset_name": name, "measurement": technique, "timestamp": "2026-01-27T18:00:00"},
            "scientific_metadata": {"technique": technique, "gc_coupled": coupled, "sample_roles": {"anode": "A"}},
            "keywords": ["gc-coupled"] if coupled else [],
        }

    def confirm_ecs(self, ecs, **extra):
        return self.client.post("/b30-gc-ec/api/confirm-upload", json={"ecs": ecs, **extra})

    def test_confirm_without_gc_makes_one_ec_child_per_file_under_the_parent(self):
        materials = self.materials()
        res = self.confirm_ecs([
            self.ec_payload("CV_run", "Cyclic Voltammetry", False),
            self.ec_payload("CA_run", "Chronoamperometry", True),
        ], **materials)
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        self.assertIsNone(data["gc"])
        self.assertEqual(len(data["ecs"]), 2)
        self.assertEqual(data["ec"], data["ecs"][0])
        parent = data["parent"]["dataset_mfid"]
        self.assertEqual(set(self.links_of(parent)), {e["dataset_mfid"] for e in data["ecs"]})
        rec = self.store["datasets"][parent]
        self.assertEqual(rec["dataset_name"], "CV_run")
        self.assertEqual(rec["scientific_metadata"]["children"],
                         {"ec": ["CV_run", "CA_run"], "gc_coupled_ec": ["CA_run"]})
        self.assertEqual(rec["scientific_metadata"]["sample_roles"], {"anode": "A"})
        flags = [self.store["datasets"][e["dataset_mfid"]]["scientific_metadata"]["gc_coupled"] for e in data["ecs"]]
        self.assertEqual(flags, [False, True])
        for dsid in (parent, *(e["dataset_mfid"] for e in data["ecs"])):
            self.assertEqual({s for s, d in self.store["sample_datasets"] if d == dsid}, set(materials.values()))

    def test_confirm_with_gc_links_every_ec_child_and_lists_the_coupled_ones(self):
        body = self.confirm(self.materials(), with_ec=False).get_json()
        res = self.confirm_ecs([self.ec_payload("CV_run", "Cyclic Voltammetry", False),
                                self.ec_payload("CP_run", "Chronopotentiometry", True)],
                               gc={"dataset_fields": {"dataset_name": "20260924_01_testing"},
                                   "dsid": body["gc"]["dataset_mfid"]}, gc_instrument="b30_sri_gc1")
        data = res.get_json()
        children = self.store["datasets"][data["parent"]["dataset_mfid"]]["scientific_metadata"]["children"]
        self.assertEqual(children["gc_coupled_ec"], ["CP_run"])
        self.assertEqual(len(self.links_of(data["parent"]["dataset_mfid"])), 3)

    def test_confirm_rejects_malformed_ecs(self):
        for ecs in ("nope", ["nope"]):
            res = self.confirm_ecs(ecs)
            self.assertEqual(res.status_code, 400)

    def test_prepare_preview_accepts_ec_files_without_gc_and_keeps_them_apart(self):
        first = self.confirm_ecs([self.ec_payload("CV_run", "Cyclic Voltammetry", False),
                                  self.ec_payload("CA_run", "Chronoamperometry", True)]).get_json()
        cv, ca = (e["dataset_mfid"] for e in first["ecs"])
        data = self.client.post("/b30-gc-ec/api/prepare-preview", json={"ecs": [
            {"sha256": "1" * 64, "filename": "cv.mpt"}, {"sha256": "2" * 64, "filename": "ca.mpt"},
        ]}).get_json()
        self.assertIsNone(data["gc"])
        # Nothing matches by hash and no dataset is reused, so there is no anchor: both start fresh.
        self.assertEqual([e["reused_dataset"] for e in data["ecs"]], [False, False])
        # With one EC dataset found by hash, its parent's other empty EC child goes to the other file.
        self.store["files"][cv] = [{"mfid": "F" + "1" * 25, "filename": "cv.mpt", "sha256_hash": "1" * 64}]
        data = self.client.post("/b30-gc-ec/api/prepare-preview", json={"ecs": [
            {"sha256": "1" * 64, "filename": "cv.mpt"}, {"sha256": "2" * 64, "filename": "ca.mpt"},
        ]}).get_json()
        self.assertEqual([e["dsid"] for e in data["ecs"]], [cv, ca])
        self.assertEqual(data["ecs"][0]["file"]["state"], "stored")

    def test_prepare_preview_requires_gc_or_an_ec_file(self):
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={})
        self.assertEqual(res.status_code, 400)

    def test_confirm_requires_gc_and_rejects_samples_from_other_projects(self):
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json=self.materials())
        self.assertEqual(res.status_code, 400)
        self.assertIn("at least one EC file", res.get_json()["error"])

        before = len(self.store["datasets"])
        materials = self.materials()
        materials["anolyte_sample_mfid"] = self.sample("Elsewhere", "proj-2")
        res = self.confirm(materials)
        self.assertEqual(res.status_code, 403)
        self.assertIn("belongs to project", res.get_json()["error"])
        self.assertEqual(len(self.store["datasets"]), before)

    # set-status

    def gc_dataset(self, name, files, project_id="proj-1", measurement="Gas Chromatography", first_run="run1"):
        dsid = cruc_client.datasets.create(Dataset(
            dataset_name=name, project_id=project_id, owner=self.orcid, instrument_mfid=INSTRUMENT_MFID,
            measurement=measurement,
        ))["dataset_mfid"]
        self.store["datasets"][dsid]["scientific_metadata"] = {"gc_set": {"first_run": first_run}}
        self.store["files"][dsid] = [
            {"mfid": f"F{i:025d}"[:26], "filename": fname, "sha256_hash": sha, "etag": f"etag-{fname}"}
            for i, (fname, sha) in enumerate(files.items())
        ]
        return dsid

    def status(self, sets):
        res = self.client.post("/b30-gc-ec/api/set-status", json={"sets": sets})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        return {s["name"]: s for s in res.get_json()["sets"]}

    @staticmethod
    def set_payload(name, files, fid_log=None, first_run="run1"):
        return {"name": name, "fid_log": fid_log or next(iter(files)), "first_run": first_run,
                "files": [{"name": n, "sha256": sha} for n, sha in files.items()]}

    def test_set_status_classifies_uploaded_changed_and_new_sets(self):
        done_files = {"a_FID.LOG": "1" * 64, "a_TCD.LOG": "2" * 64, "x.CON": "3" * 64}
        done = self.gc_dataset("a", done_files)
        grown = self.gc_dataset("b", {"b_FID.LOG": "4" * 64, "b_TCD.LOG": "5" * 64, "x.CON": "3" * 64})
        before = len(self.store["datasets"])

        result = self.status([
            self.set_payload("a", done_files),
            self.set_payload("b", {"b_FID.LOG": "6" * 64, "b_TCD.LOG": "5" * 64, "x.CON": "3" * 64, "r1.ASC": "7" * 64}),
            self.set_payload("c", {"c_FID.LOG": "8" * 64, "c_TCD.LOG": "9" * 64}),
        ])
        self.assertEqual(len(self.store["datasets"]), before)
        self.assertEqual(result["a"]["status"], "uploaded")
        self.assertEqual(result["a"]["gc_dsid"], done)
        self.assertEqual({f["state"] for f in result["a"]["files"].values()}, {"stored"})

        self.assertEqual(result["b"]["status"], "changed")
        self.assertEqual(result["b"]["gc_dsid"], grown)
        files = result["b"]["files"]
        self.assertEqual(files["b_FID.LOG"]["state"], "changed")
        self.assertEqual(files["b_FID.LOG"]["etag"], "etag-b_FID.LOG")
        self.assertTrue(files["b_FID.LOG"]["file_mfid"])
        self.assertEqual(files["b_TCD.LOG"]["state"], "stored")
        self.assertEqual(files["r1.ASC"], {"state": "new"})

        self.assertEqual(result["c"]["status"], "new")
        self.assertNotIn("gc_dsid", result["c"])

    def test_set_status_does_not_match_another_experiment_with_the_same_generic_name(self):
        # Two folders whose logs are both called GC_FID.LOG: same set name, different runs.
        self.gc_dataset("GC", {"GC_FID.LOG": "1" * 64, "GC_TCD.LOG": "2" * 64}, first_run="20260717_01_Flush_FID01")
        result = self.status([self.set_payload(
            "GC", {"GC_FID.LOG": "3" * 64, "GC_TCD.LOG": "4" * 64}, first_run="20260924_01_testing_FID01",
        )])
        self.assertEqual(result["GC"]["status"], "new")
        self.assertNotIn("gc_dsid", result["GC"])

    def test_set_status_matches_the_same_grown_log_by_name_and_first_run(self):
        dsid = self.gc_dataset("GC", {"GC_FID.LOG": "1" * 64}, first_run="20260717_01_Flush_FID01")
        self.gc_dataset("GC", {"GC_FID.LOG": "5" * 64}, first_run="other_FID01")
        result = self.status([self.set_payload("GC", {"GC_FID.LOG": "9" * 64}, first_run="20260717_01_Flush_FID01")])
        self.assertEqual(result["GC"]["gc_dsid"], dsid)
        self.assertEqual(result["GC"]["files"]["GC_FID.LOG"]["state"], "changed")

    def test_set_status_finds_a_renamed_dataset_by_its_fid_log(self):
        dsid = self.gc_dataset("renamed by user", {"a_FID.LOG": "1" * 64})
        result = self.status([self.set_payload("a", {"a_FID.LOG": "1" * 64, "a_TCD.LOG": "2" * 64})])
        self.assertEqual(result["a"]["gc_dsid"], dsid)
        self.assertEqual(result["a"]["status"], "changed")

    def test_set_status_uses_a_given_gc_dataset_first(self):
        self.gc_dataset("a", {"a_FID.LOG": "1" * 64})
        edited = self.gc_dataset("a, renamed in the preview", {"a_FID.LOG": "2" * 64})
        payload = {**self.set_payload("a", {"a_FID.LOG": "2" * 64}), "gc_dsid": edited}
        result = self.status([payload])
        self.assertEqual(result["a"]["gc_dsid"], edited)
        self.assertEqual(result["a"]["status"], "uploaded")

    def test_set_status_reports_each_files_newest_ingestion_and_whether_it_is_current(self):
        files = {"a_FID.LOG": "1" * 64, "a_TCD.LOG": "2" * 64, "x.CON": "3" * 64}
        dsid = self.gc_dataset("a", files)
        recs = {f["filename"]: f for f in self.store["files"][dsid]}
        recs["a_FID.LOG"]["storage_path"] = f"{dsid}/a_FID.LOG@v2"
        recs["x.CON"]["storage_path"] = f"{dsid}/x.CON"
        fid, con = recs["a_FID.LOG"]["mfid"], recs["x.CON"]["mfid"]
        self.store["ingestion_requests"][dsid] = [
            # The FID log was replaced after this request: it ingested the old content.
            {"id": 3, "file_mfid": fid, "status": "complete", "file_to_upload": f"{dsid}/a_FID.LOG@v1", "time_created": "t3"},
            {"id": 2, "file_mfid": con, "status": "started", "file_to_upload": f"{dsid}/x.CON", "time_created": "t2"},
            {"id": 1, "file_mfid": con, "status": "complete", "file_to_upload": f"{dsid}/x.CON", "time_created": "t1"},
        ]
        result = self.status([self.set_payload("a", files)])["a"]["files"]
        self.assertEqual(result["a_FID.LOG"]["ingestion"]["current"], False)
        self.assertEqual(result["a_FID.LOG"]["ingestion"]["status"], "complete")
        self.assertEqual(result["x.CON"]["ingestion"], {
            "request_id": 2, "status": "started", "ingestion_class": None, "time_created": "t2", "current": True,
        })
        self.assertIsNone(result["a_TCD.LOG"]["ingestion"])

    def test_set_status_ignores_other_projects_and_non_gc_datasets(self):
        files = {"a_FID.LOG": "1" * 64}
        self.gc_dataset("a", files, project_id="proj-2")
        self.gc_dataset("a", files, measurement="GC-EC Experiment")
        result = self.status([self.set_payload("a", files)])
        self.assertEqual(result["a"]["status"], "new")

    def test_set_status_reports_the_parent_of_an_uploaded_set(self):
        data = self.confirm(self.materials(), with_ec=False).get_json()
        gc_dsid = data["gc"]["dataset_mfid"]
        self.store["files"][gc_dsid] = [{"mfid": "F" * 26, "filename": "s_FID.LOG", "sha256_hash": "1" * 64}]
        result = self.status([self.set_payload("20260924_01_testing", {"s_FID.LOG": "1" * 64})])
        entry = result["20260924_01_testing"]
        self.assertEqual(entry["gc_dsid"], gc_dsid)
        self.assertEqual(entry["parent_dsid"], data["parent"]["dataset_mfid"])

    def test_set_status_validates_input(self):
        for body in ({}, {"sets": []}, {"sets": [{"name": "a", "files": [{"name": "x", "sha256": "short"}]}]}):
            res = self.client.post("/b30-gc-ec/api/set-status", json=body)
            self.assertEqual(res.status_code, 400, body)

    def test_prepare_preview_finds_a_grown_sets_gc_dataset_by_name_and_first_run(self):
        # The FID log grew, so its hash matches nothing; the page did not send gc_dsid.
        dsid = self.gc_dataset("TEST_set", {"TEST_set_FID.LOG": "1" * 64}, first_run="r_FID07")
        self.gc_dataset("TEST_set", {"x": "2" * 64}, first_run="other_FID01")
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "9" * 64, "set_name": "TEST_set", "first_run": "r_FID07",
        })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["gc"], {"dsid": dsid, "reused_dataset": True})

        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "9" * 64, "set_name": "TEST_set", "first_run": "unknown_FID01",
        })
        self.assertEqual(res.get_json()["gc"], {"dsid": None, "reused_dataset": False})

    def test_prepare_preview_accepts_a_known_gc_dataset_and_checks_it(self):
        dsid = self.gc_dataset("a", {"a_FID.LOG": "1" * 64})
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={"gc_dsid": dsid, **self.materials()})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["gc"], {"dsid": dsid, "reused_dataset": True})

        other = self.gc_dataset("a", {"a_FID.LOG": "1" * 64}, project_id="proj-2")
        not_gc = self.gc_dataset("b", {}, measurement="Chronoamperometry")
        for bad in (other, not_gc, "nope"):
            res = self.client.post("/b30-gc-ec/api/prepare-preview", json={"gc_dsid": bad, **self.materials()})
            self.assertEqual(res.status_code, 400, bad)

    # calibration

    def calibration(self, name, timestamp, instrument=INSTRUMENT_MFID, project_id="proj-2",
                    measurement="Gas Chromatography", data_type="Calibration", flow_rate=None):
        # Shaped like production's calibration: GC measurement, data_type "Calibration", and
        # scientific metadata {"calibrations": {}, "flow_rate_sccm": ..., "calibration_model": {}}.
        metadata = {"calibrations": {}, "calibration_model": {}}
        if flow_rate is not None:
            metadata["flow_rate_sccm"] = flow_rate
        return cruc_client.datasets.create(Dataset(
            dataset_name=name, project_id=project_id, owner=self.orcid, instrument_mfid=instrument,
            measurement=measurement, data_type=data_type, timestamp=timestamp,
        ), scientific_metadata=metadata)["dataset_mfid"]

    RUN = {"gc_sha256": "1" * 64, "gc_timestamp": "2026-01-27T17:37:03", "gc_instrument": "b30_sri_gc1"}

    def test_the_calibration_made_at_the_closest_outlet_flow_rate_is_used(self):
        self.calibration("old 5", "2026-01-01T09:00:00", flow_rate=5)
        closest_newer = self.calibration("closest, newer", "2026-01-20T09:00:00", flow_rate=2)
        self.calibration("closest, older", "2026-01-10T09:00:00", flow_rate=2)
        self.calibration("far", "2026-01-22T09:00:00", flow_rate=10)
        self.calibration("no flow rate", "2026-01-25T09:00:00")
        later = self.calibration("later, closest", "2026-02-01T09:00:00", flow_rate=2.4)

        body = self.client.post("/b30-gc-ec/api/prepare-preview", json={**self.RUN, "flow_rate_sccm": "2.2"}).get_json()
        self.assertEqual(body["calibration"]["dataset_mfid"], closest_newer)
        self.assertEqual(body["calibration"]["flow_rate_sccm"], 2)
        self.assertEqual(body["flow_rate_sccm"], 2.2)
        # The later one is offered (and used) only when chosen, as without a flow rate.
        self.assertEqual(body["newer_calibration"]["dataset_mfid"], later)
        # With a flow rate nothing is left for the user to choose.
        self.assertEqual(body["calibration_choices"], [])

        for choice, expected in ((False, closest_newer), (True, later)):
            res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
                "gc": {"dataset_fields": {"dataset_name": f"set_{choice}", "timestamp": self.RUN["gc_timestamp"]},
                       "scientific_metadata": {"gc_set": {}}},
                "gc_instrument": "b30_sri_gc1", "flow_rate_sccm": 2.2, "use_newest_calibration": choice})
            self.assertEqual(res.get_json()["calibration"]["dataset_mfid"], expected)

    def test_calibrations_without_a_flow_rate_count_only_when_none_has_one(self):
        newest = self.calibration("newest", "2026-01-20T09:00:00")
        self.calibration("older", "2026-01-10T09:00:00")
        body = self.client.post("/b30-gc-ec/api/prepare-preview", json={**self.RUN, "flow_rate_sccm": 3}).get_json()
        self.assertEqual(body["calibration"]["dataset_mfid"], newest)

    def test_without_an_outlet_flow_rate_the_user_chooses_among_the_instruments_calibrations(self):
        in_force = self.calibration("in force", "2026-01-20T09:00:00", flow_rate=2)
        older = self.calibration("older", "2026-01-10T09:00:00", flow_rate=5)
        later = self.calibration("later", "2026-02-01T09:00:00")
        self.calibration("other gc", "2026-01-25T09:00:00", instrument=self.GC2, flow_rate=2)
        for given in ({}, {"flow_rate_sccm": "n/a"}, {"flow_rate_sccm": ""}, {"flow_rate_sccm": 0}, {"flow_rate_sccm": -1}):
            with self.subTest(given=given):
                body = self.client.post("/b30-gc-ec/api/prepare-preview", json={**self.RUN, **given}).get_json()
                self.assertEqual(body["calibration"]["dataset_mfid"], in_force)
                self.assertIsNone(body["flow_rate_sccm"])
                self.assertEqual([(c["dataset_mfid"], c["flow_rate_sccm"]) for c in body["calibration_choices"]],
                                 [(later, None), (in_force, 2), (older, 5)])

        for chosen in (older, later):
            res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
                "gc": {"dataset_fields": {"dataset_name": f"set_{chosen}", "timestamp": self.RUN["gc_timestamp"]},
                       "scientific_metadata": {"gc_set": {}}},
                "gc_instrument": "b30_sri_gc1", "calibration_mfid": chosen})
            self.assertEqual(res.get_json()["calibration"]["dataset_mfid"], chosen)

        # Choosing none links no calibration, and that is not reported as a missing one.
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
            "gc": {"dataset_fields": {"dataset_name": "set_none", "timestamp": self.RUN["gc_timestamp"]},
                   "scientific_metadata": {"gc_set": {}}},
            "gc_instrument": "b30_sri_gc1", "calibration_mfid": None, "no_calibration": True}).get_json()
        self.assertIsNone(res["calibration"])
        self.assertIsNone(res["calibration_warning"])

    def test_a_chosen_calibration_must_belong_to_the_selected_gc(self):
        other = self.calibration("other gc", "2026-01-25T09:00:00", instrument=self.GC2)
        for bad in (other, "nope"):
            res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
                "gc": {"dataset_fields": {"dataset_name": "set", "timestamp": self.RUN["gc_timestamp"]},
                       "scientific_metadata": {"gc_set": {}}},
                "gc_instrument": "b30_sri_gc1", "calibration_mfid": bad})
            self.assertEqual(res.status_code, 400, bad)

    def test_confirm_links_the_calibration_in_force_when_the_run_was_measured(self):
        self.calibration("old", "2026-01-01T09:00:00")
        in_force = self.calibration("in force", "2026-01-20T09:00:00")
        # Uploaded last, but calibrated after the run (first injection 2026-01-27T17:37:03).
        self.calibration("later", "2026-02-01T09:00:00")
        self.calibration("other instrument", "2026-01-25T09:00:00", instrument="0tmfg17radzgf000w544pxmwex")

        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "1" * 64, "gc_timestamp": "2026-01-27T17:37:03", "gc_instrument": "b30_sri_gc1",
        })
        self.assertEqual(res.get_json()["calibration"]["dataset_mfid"], in_force)

        data = self.confirm(self.materials()).get_json()
        gc_dsid = data["gc"]["dataset_mfid"]
        self.assertEqual(data["calibration"]["dataset_mfid"], in_force)
        self.assertIsNone(data["calibration_warning"])
        self.assertEqual(self.store["dataset_link_types"][(in_force, gc_dsid)], "is_derived_from")
        self.assertEqual(self.store["datasets"][gc_dsid]["scientific_metadata"]["calibration_dataset_mfid"], in_force)
        # Only the GC dataset is calibrated; the parent and EC datasets are not linked to it.
        self.assertEqual([c for p, c in self.store["dataset_links"] if p == in_force], [gc_dsid])

    GC2 = "0tnvwym1whst3000t7cvje7ew4"

    def test_only_the_calibration_of_the_selected_gc_is_linked(self):
        gc1_cal = self.calibration("gc1", "2026-01-20T09:00:00")
        gc2_cal = self.calibration("gc2 older", "2026-01-10T09:00:00", instrument=self.GC2)
        self.calibration("gc2 after the run", "2026-02-01T09:00:00", instrument=self.GC2)
        timestamp = {"gc_sha256": "1" * 64, "gc_timestamp": "2026-01-27T17:37:03"}

        for chosen, expected in (("b30_sri_gc1", gc1_cal), ("b30_sri_gc2", gc2_cal)):
            with self.subTest(chosen=chosen):
                res = self.client.post("/b30-gc-ec/api/prepare-preview", json={**timestamp, "gc_instrument": chosen})
                self.assertEqual(res.get_json()["calibration"]["dataset_mfid"], expected)
        # Without an instrument the preview shows no calibration rather than guessing one.
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json=timestamp)
        self.assertIsNone(res.get_json()["calibration"])

        body = self.confirm(self.materials())
        data = body.get_json()
        self.assertEqual(data["calibration"]["dataset_mfid"], gc1_cal)

    def test_confirm_records_the_gc_instrument_and_stream_and_files_the_gc_dataset_under_it(self):
        gc2_cal = self.calibration("gc2", "2026-01-10T09:00:00", instrument=self.GC2)
        self.crucible_instruments()
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
            "gc": {"dataset_fields": {"dataset_name": "gc2_set", "timestamp": "2026-01-27T17:37:03"},
                   "scientific_metadata": {"gc_set": {}}},
            "gc_instrument": "b30_sri_gc2", "gc_stream": "anode",
            "ec": {"dataset_fields": {"dataset_name": "EC", "measurement": "Chronoamperometry"}},
        })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        gc = self.store["datasets"][data["gc"]["dataset_mfid"]]
        self.assertEqual(gc["instrument_mfid"], self.GC2)
        self.assertEqual(gc["scientific_metadata"]["gc_instrument_mfid"], self.GC2)
        self.assertEqual(gc["scientific_metadata"]["gc_instrument_name"], "Crucible GC 2")
        self.assertEqual(gc["scientific_metadata"]["gc_stream"], "anode")
        self.assertEqual(data["calibration"]["dataset_mfid"], gc2_cal)
        parent = self.store["datasets"][data["parent"]["dataset_mfid"]]
        self.assertEqual({k: parent["scientific_metadata"]["GC"][k] for k in ("stream", "instrument_mfid", "instrument_name")},
                         {"stream": "anode", "instrument_mfid": self.GC2, "instrument_name": "Crucible GC 2"})
        self.assertEqual(parent["instrument_mfid"], INSTRUMENT_MFID)
        self.assertNotIn("gc_stream", self.store["datasets"][data["ec"]["dataset_mfid"]]["scientific_metadata"] or {})

    def test_the_stream_defaults_to_cathode_and_a_gc_needs_a_known_instrument(self):
        data = self.confirm(self.materials()).get_json()
        meta = self.store["datasets"][data["gc"]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual(meta["gc_stream"], "cathode")

        before = len(self.store["datasets"])
        gc = {"dataset_fields": {"dataset_name": "x"}}
        for body, message in (({"gc": gc}, "Select the GC instrument"),
                              ({"gc": gc, "gc_instrument": "nope"}, "Unknown GC instrument"),
                              ({"gc": gc, "gc_instrument": "b30_sri_gc1", "gc_stream": "middle"}, "gc_stream must be")):
            with self.subTest(message=message):
                res = self.client.post("/b30-gc-ec/api/confirm-upload", json=body)
                self.assertEqual(res.status_code, 400)
                self.assertIn(message, res.get_json()["error"])
        self.assertEqual(len(self.store["datasets"]), before)
        # EC-only uploads need neither.
        ec = {"ec": {"dataset_fields": {"dataset_name": "EC"}}}
        self.assertEqual(self.client.post("/b30-gc-ec/api/confirm-upload", json=ec).status_code, 200)

    def test_a_calibration_after_the_run_is_offered_and_used_only_when_chosen(self):
        in_force = self.calibration("in force", "2026-01-20T09:00:00")
        later = self.calibration("later", "2026-02-01T09:00:00")
        self.calibration("other gc, newest", "2026-03-01T09:00:00", instrument=self.GC2)
        timestamp = {"gc_sha256": "1" * 64, "gc_timestamp": "2026-01-27T17:37:03", "gc_instrument": "b30_sri_gc1"}
        body = self.client.post("/b30-gc-ec/api/prepare-preview", json=timestamp).get_json()
        self.assertEqual(body["calibration"]["dataset_mfid"], in_force)
        self.assertEqual(body["newer_calibration"]["dataset_mfid"], later)

        for choice, expected in ((False, in_force), (True, later)):
            with self.subTest(use_newest=choice):
                res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
                    "gc": {"dataset_fields": {"dataset_name": f"set_{choice}", "timestamp": "2026-01-27T17:37:03"},
                           "scientific_metadata": {"gc_set": {}}},
                    "gc_instrument": "b30_sri_gc1", "use_newest_calibration": choice,
                })
                self.assertEqual(res.get_json()["calibration"]["dataset_mfid"], expected)

    def test_no_newer_calibration_is_offered_when_the_one_in_force_is_the_newest(self):
        self.calibration("in force", "2026-01-20T09:00:00")
        res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
            "gc_sha256": "1" * 64, "gc_timestamp": "2026-01-27T17:37:03", "gc_instrument": "b30_sri_gc1"})
        self.assertIsNone(res.get_json()["newer_calibration"])

    def test_a_set_without_a_timestamp_looks_up_no_calibration(self):
        self.calibration("in force", "2026-01-20T09:00:00")
        with self.assertNoLogs("tools.b30_gc_ec", level="WARNING"):
            res = self.client.post("/b30-gc-ec/api/prepare-preview", json={
                "gc_sha256": "1" * 64, "gc_timestamp": None, "gc_instrument": "b30_sri_gc1"})
        body = res.get_json()
        self.assertIsNone(body["calibration"])
        self.assertIsNone(body["newer_calibration"])

    def test_parent_metadata_is_saved_on_the_parent_only(self):
        roles = {"anode": "A", "cathode": "C"}
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
            "gc": {"dataset_fields": {"dataset_name": "set"}, "scientific_metadata": {"gc_set": {}}},
            "ec": {"dataset_fields": {"dataset_name": "EC"}, "scientific_metadata": {"technique": "x"}},
            "gc_instrument": "b30_sri_gc1",
            "parent_metadata": {"sample_roles": roles, "comments": "hello",
                                "default_parameters_dataset_mfid": "0t" + "d" * 24,
                                "default_parameters": {"cell": {"type": "flow cell"}}, "stray": 1},
        })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        data = res.get_json()
        parent = self.store["datasets"][data["parent"]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual({k: parent[k] for k in ("sample_roles", "comments", "cell")},
                         {"sample_roles": roles, "comments": "hello", "cell": {"type": "flow cell"}})
        self.assertNotIn("default_parameters", parent)
        self.assertEqual(parent["default_parameters_dataset_mfid"], "0t" + "d" * 24)
        self.assertNotIn("stray", parent)
        for child in ("gc", "ec"):
            meta = self.store["datasets"][data[child]["dataset_mfid"]]["scientific_metadata"] or {}
            for key in ("sample_roles", "comments", "default_parameters", "default_parameters_dataset_mfid"):
                self.assertNotIn(key, meta)
        bad = self.client.post("/b30-gc-ec/api/confirm-upload", json={"ecs": [], "parent_metadata": "x"})
        self.assertEqual(bad.status_code, 400)

    def test_page_offers_both_gcs_unselected_and_the_cathode_stream_by_default(self):
        self.crucible_instruments()
        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        self.assertIn('<option value="" selected>Select GC instrument', html)
        for n in range(1, 6):
            self.assertIn(f'<option value="b30_sri_gc{n}">Crucible GC {n}</option>', html)
        self.assertIn('<option value="cathode" selected>Cathode</option>', html)
        self.assertIn('<option value="anode">Anode</option>', html)

    def test_gc_sets_of_either_gc_are_found_when_checking_set_status(self):
        gc2_set = cruc_client.datasets.create(Dataset(
            dataset_name="a", project_id="proj-1", owner=self.orcid, instrument_mfid=self.GC2,
            measurement="Gas Chromatography"))["dataset_mfid"]
        self.store["files"][gc2_set] = [{"mfid": "F" + "1" * 25, "filename": "a_FID.LOG", "sha256_hash": "1" * 64}]
        result = self.status([self.set_payload("a", {"a_FID.LOG": "1" * 64})])
        self.assertEqual(result["a"]["gc_dsid"], gc2_set)

    def test_a_dataset_with_measurement_calibration_also_counts(self):
        cal = self.calibration("by measurement", "2026-01-20T09:00:00", measurement="Calibration", data_type=None)
        self.calibration("ordinary GC run", "2026-01-25T09:00:00", data_type="GC Peak Table")
        data = self.confirm(self.materials()).get_json()
        self.assertEqual(data["calibration"]["dataset_mfid"], cal)

    def test_set_status_never_treats_a_calibration_as_a_gc_set(self):
        cal = self.calibration("a", "2026-01-20T09:00:00", project_id="proj-1")
        self.store["datasets"][cal]["scientific_metadata"] = {"gc_set": {"first_run": "run1"}}
        result = self.status([self.set_payload("a", {"a_FID.LOG": "1" * 64})])
        self.assertEqual(result["a"]["status"], "new")

    def test_confirm_reports_when_no_calibration_precedes_the_run(self):
        self.calibration("later", "2026-02-01T09:00:00")
        data = self.confirm(self.materials()).get_json()
        self.assertIsNone(data["calibration"])
        self.assertIn("No calibration of", data["calibration_warning"])
        self.assertNotIn("calibration_dataset_mfid", self.store["datasets"][data["gc"]["dataset_mfid"]]["scientific_metadata"])

    def test_a_failed_calibration_link_is_a_warning_not_an_error(self):
        cal = self.calibration("in force", "2026-01-20T09:00:00")
        original_link = cruc_client.datasets.link

        def link(parent, child, relationship_type=None):
            if parent == cal:
                raise RuntimeError("403 needs EDIT on both datasets")
            return original_link(parent, child, relationship_type)

        cruc_client.datasets.link = link
        self.addCleanup(lambda: setattr(cruc_client.datasets, "link", original_link))
        res = self.confirm(self.materials())
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertIn("Could not link", res.get_json()["calibration_warning"])

    # parallel ingestion flag

    def parallel_flag(self, health=None, error=None):
        import tools.b30_gc_ec as gcec
        gcec._api_version_cache.clear()
        self.addCleanup(gcec._api_version_cache.clear)
        side = error if error else (lambda *a, **k: health)
        with patch.object(cruc_client, "_request", side_effect=side):
            return gcec.api_merges_nested_metadata()

    def test_parallel_ingestion_needs_an_api_that_merges_nested_metadata(self):
        self.assertTrue(self.parallel_flag({"build": {"api_version": "4.3.0"}}))
        self.assertTrue(self.parallel_flag({"build": {"api_version": "4.10.2"}}))
        self.assertFalse(self.parallel_flag({"build": {"api_version": "4.2.0"}}))
        self.assertFalse(self.parallel_flag({"build": {}}))
        self.assertFalse(self.parallel_flag(error=RuntimeError("unreachable")))

    def test_page_tells_the_script_whether_to_ingest_in_parallel(self):
        import tools.b30_gc_ec as gcec
        for version, expected in (("4.3.0", "true"), ("4.2.0", "false")):
            gcec._api_version_cache.clear()
            with patch.object(cruc_client, "_request", return_value={"build": {"api_version": version}}):
                html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
            self.assertIn(f"const GC_PARALLEL_INGESTION = {expected};", html)
        gcec._api_version_cache.clear()

    # sample tabs, slots and default parameters

    def test_entry_tab_puts_the_upload_next_to_the_samples(self):
        from html.parser import HTMLParser

        class Ancestry(HTMLParser):
            void = {"input", "br", "img", "meta", "link", "hr"}

            def __init__(self):
                super().__init__()
                self.stack, self.found = [], {}

            def handle_starttag(self, tag, attrs):
                if tag in self.void:
                    return
                attrs = dict(attrs)
                self.stack.append((tag, attrs.get("id"), attrs.get("class") or ""))
                if attrs.get("id") in ("section-materials", "section-files"):
                    self.found[attrs["id"]] = [cls for _, _, cls in self.stack[:-1]]

            def handle_endtag(self, tag):
                if tag not in self.void and self.stack:
                    self.stack.pop()

        parser = Ancestry()
        parser.feed(self.client.get("/b30-gc-ec/").get_data(as_text=True))
        self.assertEqual(parser.found["section-materials"][-2:], ["two-column", "left-panel"])
        self.assertEqual(parser.found["section-files"][-2:], ["two-column", "right-panel"])

    def test_entry_tab_puts_the_default_parameters_above_the_samples(self):
        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        self.assertLess(html.index('id="section-default-parameters"'), html.index('id="section-materials"'))
        # The GC set plan shows under the GC folder, before the EC and mass flow files.
        self.assertLess(html.index('id="gc-folder"'), html.index('id="gc-set-plan"'))
        self.assertLess(html.index('id="gc-set-plan"'), html.index('id="gc-mpt-file"'))
        self.assertIn('id="gc-mf-file"', html)

    def test_page_has_sample_tabs_and_slots_but_no_logbook_or_primary_sample(self):
        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        for marker in ('data-tab="tab-electrolyte"', 'data-tab="tab-membrane"', 'data-tab="tab-reference_electrode"',
                       'data-tab="tab-cell_design"', 'data-tab="tab-default-dataset"', 'id="electrolyte-form"',
                       'id="ec-membrane-form"', "js/ec_samples.js", 'id="dd-anode-electrolyte_mfid"'):
            self.assertIn(marker, html)
        for role in ("anode", "anolyte", "cathode", "catholyte", "cell_design", "membrane", "reference_electrode"):
            self.assertIn(f'id="gc-{role}-mfid"', html)
        for gone in ('data-tab="tab-recent"', 'id="sample_barcode"', 'id="gc-electrolyte-mfid"'):
            self.assertNotIn(gone, html)

    def test_sample_tabs_keep_the_printer_apart_and_hide_three_electrode_fields(self):
        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        # One printer section per tab except the entry tab (electrolyte, the sample types and the
        # default dataset), outside the details.
        self.assertEqual(html.count('class="section ec-printer-section"'), html.count('class="tab-panel"') - 1)
        self.assertIn('id="dd-print"', html)
        self.assertIn('id="dd-load-mfid"', html)
        self.assertIn('id="dd-overwrite"', html)

    def test_cell_design_takes_any_cad_file_in_electrode_and_other_groups(self):
        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        for group in ("anode_endplate", "cathode_endplate", "gaskets", "electrodes", "other"):
            self.assertIn(f'id="ec-cell_design-files-{group}"', html)
        self.assertIn("Original CAD files", html)
        self.assertNotIn(" accept=", html.split('id="ec-cell_design-files-gaskets"')[1].split(">")[0])
        self.assertEqual(html.count('data-requires-section="electrode_configuration" data-requires-field="configuration" data-requires-value="three-electrode"'), 3)

    def test_every_sample_slot_is_linked_to_all_three_datasets(self):
        slots = {f"{role}_sample_mfid": self.sample(role) for role in
                 ("anode", "anolyte", "cathode", "catholyte", "cell_design", "membrane", "reference_electrode")}
        data = self.confirm(slots).get_json()
        for kind in ("parent", "gc", "ec"):
            dsid = data[kind]["dataset_mfid"]
            self.assertEqual({s for s, d in self.store["sample_datasets"] if d == dsid}, set(slots.values()))

    def default_metadata(self, cell, anolyte, extra=None):
        return {"cell": {"sample_mfid": cell, "type": "MEA cell", "torque": "0.1", "torque_unit": "N m"},
                "electrode_configuration": {"configuration": "two-electrode"},
                "GC": {"carrier_gas_1": "Ar", "sample_loop_volume_uL": "1000"},
                "anode": {"type": "mesh", "feed_gas": "n/a", "electrolyte_mfid": anolyte, "gasket_material": ""},
                **(extra or {})}

    def test_creates_a_default_parameters_dataset_and_links_its_samples(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        res = self.client.post("/b30-gc-ec/api/default-datasets", json={
            "dataset_name": "TEST_defaults", "scientific_metadata": self.default_metadata(cell, anolyte, {"unknown": "x"}),
        })
        self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
        dsid = res.get_json()["dataset_mfid"]
        rec = self.store["datasets"][dsid]
        self.assertEqual(rec["measurement"], "GC-EC default parameters")
        self.assertEqual(rec["project_id"], "proj-1")
        self.assertEqual(rec["scientific_metadata"], {
            "cell": {"sample_mfid": cell, "type": "MEA cell", "torque": "0.1", "torque_unit": "N m"},
            "electrode_configuration": {"configuration": "two-electrode"},
            "GC": {"carrier_gas_1": "Ar", "sample_loop_volume_uL": "1000"},
            "anode": {"type": "mesh", "feed_gas": "n/a", "electrolyte_mfid": anolyte},
        })
        self.assertEqual({s for s, d in self.store["sample_datasets"] if d == dsid}, {cell, anolyte})

    def test_reference_electrode_fields_are_only_saved_for_a_three_electrode_setup(self):
        cell, anolyte, reference = self.sample("Cell"), self.sample("Anolyte"), self.sample("Reference")
        for configuration, kept in (("two-electrode", False), ("three-electrode", True)):
            with self.subTest(configuration=configuration):
                group = {"configuration": configuration, "ir_compensation_ohm": "5.2",
                         "reference_electrode_mfid": reference, "reference_electrode_potential_V_vs_SHE": "0.197"}
                res = self.client.post("/b30-gc-ec/api/default-datasets", json={
                    "dataset_name": "TEST_defaults", "scientific_metadata": self.default_metadata(
                        cell, anolyte, {"electrode_configuration": group})})
                self.assertEqual(res.status_code, 201, res.get_data(as_text=True))
                dsid = res.get_json()["dataset_mfid"]
                meta = self.store["datasets"][dsid]["scientific_metadata"]
                self.assertEqual(set(meta["electrode_configuration"]), {
                    "configuration", "ir_compensation_ohm", "reference_electrode_mfid",
                    "reference_electrode_potential_V_vs_SHE"} if kept else {"configuration"})
                self.assertEqual((reference, dsid) in self.store["sample_datasets"], kept)

    def test_default_parameters_are_validated_and_samples_must_be_in_the_project(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        elsewhere = self.sample("Elsewhere", "proj-2")
        cases = [
            ({"dataset_name": "", "scientific_metadata": {}}, "dataset_name is required"),
            ({"dataset_name": "x", "scientific_metadata": self.default_metadata(cell, anolyte, {"GC": {"carrier_gas_1": "Xe"}})},
             "GC Setup: Carrier Gas 1 must be one of"),
            ({"dataset_name": "x", "scientific_metadata": self.default_metadata(cell, elsewhere)}, "belongs to project"),
        ]
        before = len(self.store["datasets"])
        for body, message in cases:
            with self.subTest(message=message):
                res = self.client.post("/b30-gc-ec/api/default-datasets", json=body)
                self.assertEqual(res.status_code, 400)
                self.assertIn(message, res.get_json()["error"])
        self.assertEqual(len(self.store["datasets"]), before)

    def test_a_failed_default_parameters_link_is_reported(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        with patch.object(cruc_client.datasets, "link_sample", side_effect=RuntimeError("403")):
            res = self.client.post("/b30-gc-ec/api/default-datasets", json={
                "dataset_name": "TEST_defaults", "scientific_metadata": self.default_metadata(cell, anolyte)})
        self.assertEqual(res.status_code, 500)
        body = res.get_json()
        self.assertIn(body["dataset_mfid"], body["error"])

    def test_loading_default_parameters_returns_their_sample_slots(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        dsid = self.client.post("/b30-gc-ec/api/default-datasets", json={
            "dataset_name": "TEST_defaults", "scientific_metadata": self.default_metadata(cell, anolyte)}).get_json()["dataset_mfid"]
        res = self.client.post("/b30-gc-ec/api/default-dataset", json={"dataset_mfid": dsid})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["slots"], {"cell_design": cell, "anolyte": anolyte})

        other = cruc_client.datasets.create(Dataset(dataset_name="x", project_id="proj-2", owner=self.orcid,
                                                    measurement="GC-EC default parameters"))["dataset_mfid"]
        not_defaults = self.gc_dataset("a", {})
        for bad, status in ((other, 403), (not_defaults, 400), ("nope", 400)):
            with self.subTest(bad=bad):
                self.assertEqual(self.client.post("/b30-gc-ec/api/default-dataset", json={"dataset_mfid": bad}).status_code, status)

    def create_defaults(self, cell, anolyte, name="TEST_defaults", extra=None):
        return self.client.post("/b30-gc-ec/api/default-datasets", json={
            "dataset_name": name, "scientific_metadata": self.default_metadata(cell, anolyte, extra)}).get_json()["dataset_mfid"]

    def test_loading_a_default_dataset_returns_every_field_for_the_form(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        dsid = self.create_defaults(cell, anolyte)
        res = self.client.post("/b30-gc-ec/api/default-dataset", json={"dataset_mfid": dsid}).get_json()
        self.assertEqual(res["values"], {
            "cell": {"sample_mfid": cell, "type": "MEA cell", "torque": "0.1", "torque_unit": "N m"},
            "electrode_configuration": {"configuration": "two-electrode"},
            "GC": {"carrier_gas_1": "Ar", "sample_loop_volume_uL": "1000"},
            "anode": {"type": "mesh", "feed_gas": "n/a", "electrolyte_mfid": anolyte},
        })

    def test_gc_choice_and_mass_flow_purposes_are_saved_and_loaded_but_are_not_preview_parameters(self):
        self.crucible_instruments()
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        metadata = self.default_metadata(cell, anolyte)
        metadata["GC"].update(instrument="b30_sri_gc2", stream="anode")
        metadata["mass_flow"] = {"cathode_inlet": "1", "anode_outlet": "3", "other_5": "9"}
        dsid = self.client.post("/b30-gc-ec/api/default-datasets", json={
            "dataset_name": "TEST_defaults", "scientific_metadata": metadata}).get_json()["dataset_mfid"]
        saved = self.store["datasets"][dsid]["scientific_metadata"]
        self.assertEqual(saved["GC"]["instrument"], "b30_sri_gc2")
        self.assertEqual(saved["mass_flow"], metadata["mass_flow"])

        res = self.client.post("/b30-gc-ec/api/default-dataset", json={"dataset_mfid": dsid}).get_json()
        self.assertEqual(res["values"]["GC"]["stream"], "anode")
        self.assertEqual(res["values"]["mass_flow"], metadata["mass_flow"])
        self.assertEqual(res["parameters"]["GC"], {"carrier_gas_1": "Ar", "sample_loop_volume_uL": "1000"})
        self.assertNotIn("mass_flow", res["parameters"])

        for section, value in (("GC", {"instrument": "b30_sri_gc9"}), ("GC", {"stream": "side"}),
                               ("mass_flow", {"anode_inlet": "2", "other_1": "2"})):
            bad = self.default_metadata(cell, anolyte, {"mass_flow": {}})
            bad[section].update(value)
            with self.subTest(value=value):
                res = self.client.post("/b30-gc-ec/api/default-datasets", json={
                    "dataset_name": "TEST_bad", "scientific_metadata": bad})
                self.assertEqual(res.status_code, 400, res.get_data(as_text=True))

        html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        self.assertIn('data-section="GC" data-key="instrument"', html)
        self.assertIn('<option value="b30_sri_gc2">Crucible GC 2</option>', html)
        self.assertEqual(html.count('class="dd-device"'), 9)
        self.assertNotIn('data-section="mass_flow" data-key="anode_inlet"', html)
        self.assertIn('["other_5", "Other 5"]', html)

    def test_overwriting_a_default_dataset_replaces_its_values_and_links_new_samples(self):
        cell, anolyte, membrane = self.sample("Cell"), self.sample("Anolyte"), self.sample("Membrane")
        dsid = self.create_defaults(cell, anolyte)
        before = len(self.store["datasets"])
        metadata = {"cell": {"type": "H cell"}, "membrane": {"sample_mfid": membrane}}
        res = self.client.put(f"/b30-gc-ec/api/default-datasets/{dsid}", json={
            "dataset_name": "TEST_renamed", "scientific_metadata": metadata})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        rec = self.store["datasets"][dsid]
        self.assertEqual(len(self.store["datasets"]), before)
        self.assertEqual(rec["dataset_name"], "TEST_renamed")
        # Fields cleared in the form are gone, not merged back in.
        self.assertEqual(rec["scientific_metadata"], metadata)
        self.assertEqual({s for s, d in self.store["sample_datasets"] if d == dsid}, {cell, anolyte, membrane})
        self.assertEqual(res.get_json()["still_linked_samples"], sorted({cell, anolyte}))

    def test_overwriting_is_limited_to_default_datasets_of_the_project_and_validated(self):
        cell, anolyte = self.sample("Cell"), self.sample("Anolyte")
        dsid = self.create_defaults(cell, anolyte)
        other = cruc_client.datasets.create(Dataset(dataset_name="x", project_id="proj-2", owner=self.orcid,
                                                    measurement="GC-EC default parameters"))["dataset_mfid"]
        not_defaults = self.gc_dataset("a", {})
        ok = {"dataset_name": "n", "scientific_metadata": {}}
        for target, body, status in ((other, ok, 403), (not_defaults, ok, 400), ("nope", ok, 400),
                                     (dsid, {"dataset_name": "", "scientific_metadata": {}}, 400),
                                     (dsid, {"dataset_name": "n", "scientific_metadata": {"GC": {"carrier_gas_1": "Xe"}}}, 400)):
            with self.subTest(target=target, body=body):
                res = self.client.put(f"/b30-gc-ec/api/default-datasets/{target}", json=body)
                self.assertEqual(res.status_code, status, res.get_data(as_text=True))
        self.assertEqual(self.store["datasets"][dsid]["dataset_name"], "TEST_defaults")
        self.assertEqual(self.store["datasets"][dsid]["scientific_metadata"]["GC"]["carrier_gas_1"], "Ar")

    PORTS = {"0tmfg17radzgf000w544pxmwer": "5457", "0tnvwym1whst3000t7cvje7ew4": "5865",
             "06h66106d1r6sc9sbjjx0zr6qc": "7604", "06h660d7gntjs3ehajcb2j0xxc": "5433",
             "06h65zp9pdya1b08j0rtbrsfpr": "5454"}
    NAMES = {m: f"Crucible GC {n}" for n, m in enumerate(PORTS, 1)}

    def crucible_instruments(self, ports=None):
        ports = self.PORTS if ports is None else ports
        for mfid, name in self.NAMES.items():
            self.store["instruments"][mfid] = {"unique_id": mfid, "instrument_name": name, "other_id": ports.get(mfid)}

    def check_port(self, instrument, port, ports=None):
        self.crucible_instruments(ports)
        return self.client.post("/b30-gc-ec/api/check-gc-instrument",
                                    json={"gc_instrument": instrument, "port": port})

    def test_a_matching_control_file_port_is_not_flagged(self):
        self.assertEqual(self.check_port("b30_sri_gc2", "5865").get_json(), {"status": "match", "port": "5865"})

    def test_a_mismatching_port_names_the_gc_it_belongs_to(self):
        res = self.check_port("b30_sri_gc1", "5865").get_json()
        self.assertEqual(res["status"], "mismatch")
        self.assertEqual(res["expected_port"], "5457")
        self.assertEqual(res["suggested"], ["Crucible GC 2"])
        self.assertEqual(res["instrument_name"], "Crucible GC 1")
        self.assertEqual(self.check_port("b30_sri_gc1", "9999").get_json()["suggested"], [])

    def test_the_port_check_is_unknown_when_crucible_has_no_port_or_fails(self):
        self.assertEqual(self.check_port("b30_sri_gc1", "5457", ports={}).get_json()["status"], "unknown")
        with patch.object(cruc_client.instruments, "get", side_effect=RuntimeError("down")):
            res = self.client.post("/b30-gc-ec/api/check-gc-instrument",
                                   json={"gc_instrument": "b30_sri_gc1", "port": "5457"})
        self.assertEqual(res.get_json()["status"], "unknown")

    def test_the_gc_id_stands_in_for_a_name_crucible_cannot_give_and_is_not_saved_as_one(self):
        with patch.object(cruc_client.instruments, "get", side_effect=RuntimeError("down")):
            html = self.client.get("/b30-gc-ec/").get_data(as_text=True)
        self.assertIn('<option value="b30_sri_gc1">b30_sri_gc1</option>', html)
        # The fake store has no instruments, so the name stays out of the GC dataset.
        res = self.client.post("/b30-gc-ec/api/confirm-upload", json={
            "gc": {"dataset_fields": {"dataset_name": "gc_set", "timestamp": "2026-01-27T17:37:03"},
                   "scientific_metadata": {"gc_set": {}}},
            "gc_instrument": "b30_sri_gc2",
        })
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        gc = self.store["datasets"][res.get_json()["gc"]["dataset_mfid"]]
        self.assertNotIn("gc_instrument_name", gc["scientific_metadata"])
        self.assertIn("No calibration of b30_sri_gc2", res.get_json()["calibration_warning"])

    def test_the_port_check_validates_its_input(self):
        self.assertEqual(self.check_port("nope", "5457").status_code, 400)
        self.assertEqual(self.check_port("b30_sri_gc1", "").status_code, 400)

    def test_a_default_dataset_in_the_earlier_layout_loads_in_todays(self):
        reference = self.sample("Reference")
        dsid = cruc_client.datasets.create(Dataset(
            dataset_name="old", project_id="proj-1", owner=self.orcid, measurement="GC-EC default parameters"))["dataset_mfid"]
        self.store["datasets"][dsid]["scientific_metadata"] = {
            "electrode_configuration": "three-electrode", "ir_compensation_ohm": "5.2",
            "reference_electrode": {"sample_mfid": reference, "potential_V_vs_SHE": "0.197"}}
        res = self.client.post("/b30-gc-ec/api/default-dataset", json={"dataset_mfid": dsid}).get_json()
        self.assertEqual(res["slots"], {"reference_electrode": reference})
        self.assertEqual(res["parameters"], {"electrode_configuration": {
            "configuration": "three-electrode", "ir_compensation_ohm": "5.2",
            "reference_electrode_potential_V_vs_SHE": "0.197"}})

    def test_parent_records_the_default_parameters_used(self):
        body = {"gc": {"dataset_fields": {"dataset_name": "TEST_set"},
                       "scientific_metadata": {"default_parameters_dataset_mfid": "0t" + "d" * 24, "gc_set": {}}},
                "gc_instrument": "b30_sri_gc1"}
        data = self.client.post("/b30-gc-ec/api/confirm-upload", json=body).get_json()
        parent = self.store["datasets"][data["parent"]["dataset_mfid"]]["scientific_metadata"]
        self.assertEqual(parent["default_parameters_dataset_mfid"], "0t" + "d" * 24)

    def test_parent_and_children_keep_the_edited_default_parameters(self):
        params = {"cell": {"type": "flow cell"}, "electrode_configuration": {"configuration": "two-electrode"},
                  "GC": {"carrier_gas_1": "Ar"}}
        body = {"gc": {"dataset_fields": {"dataset_name": "TEST_set"},
                       "scientific_metadata": {"gc_set": {"first_run": "r1"}}},
                "gc_instrument": "b30_sri_gc1", "parent_metadata": {"default_parameters": params}}
        data = self.client.post("/b30-gc-ec/api/confirm-upload", json=body).get_json()
        parent = self.store["datasets"][data["parent"]["dataset_mfid"]]["scientific_metadata"]
        # The sections sit directly in the parent, the GC setup is one group with the GC set's summary.
        self.assertEqual(parent["cell"], {"type": "flow cell"})
        self.assertEqual(parent["electrode_configuration"], {"configuration": "two-electrode"})
        self.assertEqual(parent["GC"]["carrier_gas_1"], "Ar")
        self.assertEqual(parent["GC"]["first_run"], "r1")
        self.assertNotIn("default_parameters", parent)
        child = self.store["datasets"][data["gc"]["dataset_mfid"]]["scientific_metadata"]
        self.assertNotIn("default_parameters", child)
        self.assertNotIn("cell", child)

    # ingestion-status

    def test_ingestion_status_lists_requests_for_a_dataset_in_the_project(self):
        dsid = self.dataset_with_file("GC set", "a" * 64, "x.CON")
        self.store["ingestion_requests"][dsid] = [
            {"id": 7, "file_mfid": "F1", "status": "complete", "ingestion_class": "GCControlFileIngestor",
             "time_created": "t0", "time_completed": "t1"},
        ]
        res = self.client.get(f"/b30-gc-ec/api/ingestion-status?dataset_mfid={dsid}")
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True))
        self.assertEqual(res.get_json()["requests"], [{
            "request_id": 7, "file_mfid": "F1", "status": "complete",
            "ingestion_class": "GCControlFileIngestor", "time_created": "t0", "time_completed": "t1",
        }])

    def test_ingestion_status_rejects_invalid_ids_and_other_projects(self):
        res = self.client.get("/b30-gc-ec/api/ingestion-status?dataset_mfid=nope")
        self.assertEqual(res.status_code, 400)
        other = self.dataset_with_file("Elsewhere", "c" * 64, "x.CON", project_id="proj-2")
        res = self.client.get(f"/b30-gc-ec/api/ingestion-status?dataset_mfid={other}")
        self.assertEqual(res.status_code, 403)


if __name__ == "__main__":
    unittest.main()
