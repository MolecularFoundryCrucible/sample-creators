"""Jupiter AFM uploader: a folder of Asylum Research .ibw images, one dataset per image.

Each image becomes its own dataset, linked to the sample chosen in its row; several images of
one sample get the same sample (the "↓" and "↓+1" buttons fill the rows below). The browser
reads each image's note for the table and the save time; AFMIngestor adds the scan settings,
per-channel statistics and a preview after upload. The routes come from
routes/folder_rows_common.py.
"""
from __future__ import annotations

from flask import Blueprint, render_template

from routes.deposition_common import clean
from routes.folder_rows_common import (
    FolderRowsPage,
    RowError,
    RowFiles,
    basename,
    logbook_row_base,
    register_folder_rows_routes,
)

NAME = "jupiter_afm"
KEY = "jupiter_afm"
DIVISION = "b67"
ORDER = 295
URL_PREFIX = "/jupiter-afm"
ENDPOINT = "jupiter_afm.page"
NAV_LABEL = "Imaging - Jupiter AFM"
CARD_TITLE = "Imaging - Jupiter AFM"
CARD_DESCRIPTION = ("Upload a folder of Asylum Research Jupiter AFM images (.ibw), one dataset per "
                    "image, each linked to the sample chosen in its row.")
INSTRUMENT_ID = "jupiter_afm"
INSTRUMENT_MFID = "0sk7det5fhsjh000g5pqvh741c"  # "jupiterafm" (prod MFID)
INGESTOR = "AFMIngestor"
UI_MODE = "folder_rows"
POST_PROCESSING = []

MEASUREMENT = "AFM"
DATA_TYPE = "AFM Image"
ROW_COLUMNS = ["Saved", "Mode", "Scan size", "Pixels", "Rate (Hz)", "Channels"]
LOGBOOK_COLS = ["Date", "User", "Sample", "File", "Mode", "Scan size (µm)", "Pixels", "Rate (Hz)",
                "Channels", "Comment"]


def parse_files(raw: dict) -> RowFiles:
    filename = basename(raw.get("filename"))
    if not filename.lower().endswith(".ibw"):
        raise RowError("only .ibw files can be uploaded")
    return RowFiles(primary=filename, files=[filename], name_stem=filename.rsplit(".", 1)[0],
                    data_format="ibw")


def _num(value, scale=1.0) -> str:
    return f"{value * scale:.4g}" if isinstance(value, (int, float)) and not isinstance(value, bool) else ""


def dataset_to_row(details: dict) -> dict:
    sci = details.get("scientific_metadata") or {}
    px = sci.get("image_size_px")
    channels = sci.get("channel_names")
    return {
        **logbook_row_base(details),
        "Sample": clean(sci.get("linked_sample_name")),
        # Datasets from the 2025 automatic uploader have no source_file; their name is the file.
        "File": clean(sci.get("source_file")) or clean(details.get("dataset_name")),
        "Mode": clean(sci.get("imaging_mode")),
        # scan_size_m is the note's ScanSize; 2025 datasets only have scan_size_x_m.
        "Scan size (µm)": _num(sci.get("scan_size_m", sci.get("scan_size_x_m")), 1e6),
        "Pixels": " × ".join(str(p) for p in px) if isinstance(px, list) and px else "",
        "Rate (Hz)": _num(sci.get("scan_rate_hz")),
        "Channels": ", ".join(channels) if isinstance(channels, list) else "",
        "Comment": clean(sci.get("comment")),
    }


PAGE = FolderRowsPage(
    key=KEY,
    instrument_mfid=INSTRUMENT_MFID,
    measurement=MEASUREMENT,
    data_type=DATA_TYPE,
    parse_files=parse_files,
    logbook_cols=LOGBOOK_COLS,
    dataset_to_row=dataset_to_row,
)

jupiter_afm_bp = Blueprint("jupiter_afm", __name__)
BLUEPRINT = jupiter_afm_bp


@jupiter_afm_bp.route("/")
def page():
    return render_template(
        "jupiter_afm.html",
        page_title="Jupiter AFM Upload",
        heading="Imaging - Jupiter AFM (Asylum Research) Upload and Logbook",
        logbook_heading="Logbook of Recent Jupiter AFM Datasets",
        folder_heading="Images",
        folder_label="Folder with Jupiter AFM images (.ibw)",
        row_noun="image",
        row_columns=ROW_COLUMNS,
        logbook_cols=LOGBOOK_COLS,
        api_base=URL_PREFIX,
        ingestor=INGESTOR,
        csv_filename=PAGE.csv_filename,
    )


register_folder_rows_routes(jupiter_afm_bp, PAGE)
