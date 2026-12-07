"""B30 XRD-120 uploader: a folder of Rigaku SmartLab .ras scans, one dataset per file.

The browser lists every .ras file in the chosen folder with its scan header, the user picks
a sample for each row (barcode or name search), and this blueprint creates one dataset per
file linked to that row's sample. The browser then uploads each .ras straight to storage
and requests RigakuSmartLab120Ingestor, which adds the scan metadata and a child dataset
holding the extracted 2theta/cps text file. The routes are shared with the Inorganic XRD
page (routes/rigaku_xrd_common.py).
"""
from __future__ import annotations

from flask import Blueprint, render_template

from routes.rigaku_xrd_common import RigakuXrdPage, is_ingestor_child, register_rigaku_routes

NAME = "b30_xrd120"
KEY = "b30_xrd120"
DIVISION = "b30"
ORDER = 133
URL_PREFIX = "/b30-xrd120"
ENDPOINT = "b30_xrd120.page"
NAV_LABEL = "B30 XRD-120"
CARD_TITLE = "B30 XRD-120 Upload"
CARD_DESCRIPTION = ("Upload a folder of Rigaku SmartLab scans (.ras), one dataset per file, "
                    "each linked to the sample chosen in its row.")
INSTRUMENT_ID = "b30_xrd120"
INSTRUMENT_MFID = "06h38vfn59v4s5xnr67ay6hadg"
INGESTOR = "RigakuSmartLab120Ingestor"
UI_MODE = "folder_rows"
POST_PROCESSING = []


def _is_child(details: dict) -> bool:
    # Children made by RigakuSmartLab120Ingestor (the 2theta/cps .txt) share the instrument.
    return is_ingestor_child(details) or details.get("data_format") == "txt"


PAGE = RigakuXrdPage(key=KEY, instrument_mfid=INSTRUMENT_MFID, ingestor=INGESTOR,
                     extension=".ras", is_child=_is_child)

b30_xrd120_bp = Blueprint("b30_xrd120", __name__)
BLUEPRINT = b30_xrd120_bp


@b30_xrd120_bp.route("/")
def page():
    return render_template(
        "rigaku_xrd.html",
        page_title="B30 XRD-120 Upload",
        heading="B30 - XRD-120 (Rigaku SmartLab) Upload and Logbook",
        logbook_heading="Logbook of Recent XRD-120 Datasets",
        api_base=URL_PREFIX,
        ingestor=INGESTOR,
        extension=PAGE.extension,
        images=PAGE.images,
        csv_filename=PAGE.csv_filename,
    )


register_rigaku_routes(b30_xrd120_bp, PAGE)
