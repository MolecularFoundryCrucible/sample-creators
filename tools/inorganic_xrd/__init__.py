"""Inorganic XRD uploader: a folder of Rigaku SmartLab Studio II .rasx scans, one dataset each.

Works like the B30 XRD-120 page (routes/rigaku_xrd_common.py): the browser reads each scan's
measurement conditions, the user picks a sample per row, and one dataset is created per scan.
A 2D detector image .rasx recorded with a scan (same start time) is uploaded into that scan's
dataset. The ingestor adds the scan metadata, thumbnails, and a child dataset holding the
extracted 2theta/cps text file. Datasets from the earlier .txt uploader stay in the logbook.
"""
from __future__ import annotations

from flask import Blueprint, render_template

from routes.rigaku_xrd_common import RigakuXrdPage, register_rigaku_routes

NAME = "inorganic_xrd"
KEY = "inorganic_xrd"
DIVISION = "b67"
ORDER = 240
URL_PREFIX = "/inorganic-xrd"
ENDPOINT = "inorganic_xrd.page"
NAV_LABEL = "Inorganic - XRD"
CARD_TITLE = "Inorganic - XRD"
CARD_DESCRIPTION = ("Upload a folder of Rigaku SmartLab scans (.rasx), one dataset per scan with its "
                    "2D detector image, each linked to the sample chosen in its row.")
INSTRUMENT_ID = "inorganic-xrd"
INSTRUMENT_MFID = "0tmz7j9xmsrvn000tbs1zjwgpr"
INGESTOR = "RigakuSmartLabRasxIngestor"
UI_MODE = "folder_rows"
POST_PROCESSING = []

PAGE = RigakuXrdPage(key=KEY, instrument_mfid=INSTRUMENT_MFID, ingestor=INGESTOR,
                     extension=".rasx", images=True)

inorganic_xrd_bp = Blueprint("inorganic_xrd", __name__)
BLUEPRINT = inorganic_xrd_bp


@inorganic_xrd_bp.route("/")
def page():
    return render_template(
        "rigaku_xrd.html",
        page_title="Inorganic XRD Upload",
        heading="Inorganic - XRD (Rigaku SmartLab) Upload and Logbook",
        logbook_heading="Logbook of Recent Inorganic XRD Datasets",
        api_base=URL_PREFIX,
        ingestor=INGESTOR,
        extension=PAGE.extension,
        images=PAGE.images,
        csv_filename=PAGE.csv_filename,
    )


register_rigaku_routes(inorganic_xrd_bp, PAGE)
