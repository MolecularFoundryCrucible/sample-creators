"""resolve-sample-names, behind the folder uploaders' "fill series" button (all folder-row pages)."""
import os
import unittest

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from crucible.models import Sample  # noqa: E402

from app import create_app  # noqa: E402
from routes.shared import cruc_client  # noqa: E402
from tests import fake_crucible  # noqa: E402

ORCID = "0000-0001-2345-6789"
PAGES = ("/jasco-cd", "/b30-xrd120", "/inorganic-xrd")


class ResolveSampleNamesTests(unittest.TestCase):
    def setUp(self):
        self.store, restore = fake_crucible.install(cruc_client)
        self.addCleanup(restore)
        app = create_app()
        app.config.update(TESTING=True, SECRET_KEY="test")
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["user"] = {"orcid": ORCID, "selected_project": "proj-1", "projects": ["proj-1"]}
        self.ids = {}
        for name, project in (("TF00236", "proj-1"), ("TF00237", "proj-1"), ("TF00239", "proj-1"),
                              ("TF00238", "proj-2"), ("TF00240", "proj-1"), ("TF00240", "proj-1"),
                              ("TF002361", "proj-1")):
            self.ids.setdefault(name, []).append(cruc_client.samples.create(Sample(
                sample_name=name, sample_type="thin film", project_id=project, owner=ORCID))["unique_id"])

    def _resolve(self, names, page="/jasco-cd"):
        return self.client.post(f"{page}/api/resolve-sample-names", json={"names": names})

    def test_resolves_exact_names_in_the_selected_project_only(self):
        for page in PAGES:
            r = self._resolve(["TF00236", "TF00237", "TF00238", "TF00239", "TF00240"], page)
            self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
            body = r.get_json()
            self.assertEqual(body["samples"]["TF00236"]["unique_id"], self.ids["TF00236"][0])
            self.assertEqual(body["samples"]["TF00239"]["sample_name"], "TF00239")
            # TF00238 exists only in another project; TF00240 twice in this one.
            self.assertIsNone(body["samples"]["TF00238"])
            self.assertIsNone(body["samples"]["TF00240"])
            self.assertEqual(body["missing"], ["TF00238"])
            self.assertEqual(body["ambiguous"], ["TF00240"])

    def test_no_prefix_matches(self):
        body = self._resolve(["TF0023"]).get_json()
        self.assertEqual(body["missing"], ["TF0023"])

    def test_validates_input_and_needs_login(self):
        self.assertEqual(self._resolve("TF00236").status_code, 400)
        self.assertEqual(self._resolve([1, 2]).status_code, 400)
        self.assertEqual(self._resolve([f"TF{i}" for i in range(201)]).status_code, 400)
        with self.client.session_transaction() as sess:
            sess.clear()
        self.assertIn(self._resolve(["TF00236"]).status_code, (401, 403))


if __name__ == "__main__":
    unittest.main()
