"""INSTRUMENT_MFID_OVERRIDES: map prod instrument MFIDs to another environment's instruments."""
import os
import unittest
from unittest.mock import patch

os.environ.setdefault("CRUCIBLE_API_KEY", "test-api-key")

from routes import shared

PROD = "0tmfg17radzgf000w544pxmwer"
STAGING = "0tqn3vn2xhrbs00069f98s8s94"


class InstrumentOverrideTests(unittest.TestCase):
    def setUp(self):
        patch.dict(shared._INSTRUMENT_MFID_OVERRIDES, clear=True).start()
        patch.dict(shared._RESOLVED_INSTRUMENT_SLUGS, clear=True).start()
        self.addCleanup(patch.stopall)

    def test_without_an_override_the_prod_mfid_is_used(self):
        self.assertEqual(shared.instrument_mfid(PROD), PROD)

    def test_an_mfid_override_is_used_as_is(self):
        shared._INSTRUMENT_MFID_OVERRIDES[PROD] = STAGING
        with patch.object(shared.cruc_client.instruments, "get") as get:
            self.assertEqual(shared.instrument_mfid(PROD), STAGING)
        get.assert_not_called()

    def test_a_slug_override_is_looked_up_once(self):
        shared._INSTRUMENT_MFID_OVERRIDES[PROD] = "b30_sri_gc1"
        with patch.object(shared.cruc_client.instruments, "get", return_value={"unique_id": STAGING}) as get:
            self.assertEqual(shared.instrument_mfid(PROD), STAGING)
            self.assertEqual(shared.instrument_mfid(PROD), STAGING)
        get.assert_called_once_with(instrument_id="b30_sri_gc1", include_owner=False)

    def test_an_unknown_slug_fails_loudly(self):
        shared._INSTRUMENT_MFID_OVERRIDES[PROD] = "no_such_instrument"
        with patch.object(shared.cruc_client.instruments, "get", return_value=None):
            with self.assertRaises(LookupError):
                shared.instrument_mfid(PROD)


    def test_registering_uploader_routes_does_not_look_up_the_instrument(self):
        # Tools register their routes while the app imports them, before the API is usable;
        # a lookup there crashed the staging container on startup.
        from flask import Blueprint
        from routes.uploader_common import register_common_uploader_routes

        shared._INSTRUMENT_MFID_OVERRIDES[PROD] = "b30_sri_gc1"
        with patch.object(shared.cruc_client.instruments, "get",
                          side_effect=AssertionError("looked up at registration")):
            register_common_uploader_routes(Blueprint("override_check", __name__),
                                            tool_config={"instrument_mfid": PROD, "key": "override_check"})


if __name__ == "__main__":
    unittest.main()
