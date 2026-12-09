"""Jasco CD uploader: a folder of JASCO J-815 Spectra Manager .jws spectra, one dataset per sample.

Each sample is measured from the front and from the back (front-N.jws / back-N.jws). Both
sides of one sample in one folder become one dataset, linked to the sample chosen in its row,
together with any jws2txt .txt export lying next to a .jws. Only the .jws are ingested, with one
request per dataset: JascoCdIngestor reads both sides, adds the measurement metadata, the derived
CD (gen), CD (LD/LB), absorbance and g-factor spectra as a child dataset and a preview, and
writes the .txt exports that are missing. The routes come from routes/folder_rows_common.py.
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

NAME = "jasco_cd"
KEY = "jasco_cd"
DIVISION = "b67"
ORDER = 300
URL_PREFIX = "/jasco-cd"
ENDPOINT = "jasco_cd.page"
NAV_LABEL = "Bio - Jasco CD"
CARD_TITLE = "Bio - Jasco CD"
CARD_DESCRIPTION = ("Upload a folder of JASCO CD spectra (.jws), one dataset per sample with its "
                    "front and back measurement, each linked to the sample chosen in its row.")
INSTRUMENT_ID = "jasco_cd"
INSTRUMENT_MFID = "06h5r1cvcdr5q6zn4eh88ggn6c"  # "Jasco CD Spectrometer" (prod MFID)
INGESTOR = "JascoCdIngestor"
UI_MODE = "folder_rows"
POST_PROCESSING = []

MEASUREMENT = "CD"
DATA_TYPE = "CD Spectrum"
SIDES = ("front", "back")
ROW_COLUMNS = ["Sample #", "Sides", ".txt export"]
LOGBOOK_COLS = ["Date", "User", "Sample", "Measurement", "Sides", "Range (nm)", "Bandwidth",
                "Scan speed", "Accum.", "Comment"]


def _stem(name: str) -> str:
    return name.rsplit(".", 1)[0].lower()


def parse_files(raw: dict) -> RowFiles:
    """A row's files: up to one .jws per side, each with an optional .txt export of the same name."""
    files, metadata = [], {}
    for side in SIDES:
        jws = basename(raw.get(f"{side}_file"))
        txt = basename(raw.get(f"{side}_txt"))
        if jws and not jws.lower().endswith(".jws"):
            raise RowError(f"the {side} file must be a .jws file")
        if txt and (not jws or not txt.lower().endswith(".txt") or _stem(txt) != _stem(jws)):
            raise RowError(f"the {side} .txt must be the export of the {side} .jws (same name)")
        if jws:
            files.append(jws)
            metadata[f"{side}_file"] = jws
        if txt:
            files.append(txt)
            metadata[f"{side}_txt"] = txt
    if not any(metadata.get(f"{side}_file") for side in SIDES):
        raise RowError("a row needs a front or a back .jws file")
    if metadata.get("front_file") and metadata.get("front_file") == metadata.get("back_file"):
        raise RowError("front and back must be different files")
    label = clean(raw.get("pair_label")) or _stem(files[0])
    metadata["pair_label"] = label
    return RowFiles(primary=files[0], files=files, name_stem=label, data_format="jws", metadata=metadata)


def _num(value) -> str:
    return f"{value:g}" if isinstance(value, (int, float)) else clean(value)


def dataset_to_row(details: dict) -> dict:
    sci = details.get("scientific_metadata") or {}
    params = sci.get("measurement_parameters") if isinstance(sci.get("measurement_parameters"), dict) else {}
    start, stop = params.get("x_initial_nm"), params.get("x_final_nm")
    return {
        **logbook_row_base(details),
        "Sample": clean(sci.get("linked_sample_name")),
        "Measurement": clean(sci.get("pair_label")) or clean(details.get("dataset_name")),
        "Sides": " + ".join(side for side in SIDES if sci.get(f"{side}_file")),
        "Range (nm)": f"{_num(start)} – {_num(stop)}" if start is not None and stop is not None else "",
        "Bandwidth": clean(params.get("bandwidth")),
        "Scan speed": clean(params.get("scanning_speed")),
        "Accum.": _num(params.get("accumulations")),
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
    # JascoCdIngestor sets the timestamp from the front side's measurement start.
    default_timestamp=False,
)

jasco_cd_bp = Blueprint("jasco_cd", __name__)
BLUEPRINT = jasco_cd_bp


@jasco_cd_bp.route("/")
def page():
    return render_template(
        "jasco_cd.html",
        page_title="Jasco CD Upload",
        heading="Bio - Jasco CD Spectrometer Upload and Logbook",
        logbook_heading="Logbook of Recent Jasco CD Datasets",
        folder_heading="Spectra",
        folder_label="Folder with JASCO CD spectra (.jws)",
        row_noun="measurement",
        row_columns=ROW_COLUMNS,
        logbook_cols=LOGBOOK_COLS,
        api_base=URL_PREFIX,
        ingestor=INGESTOR,
        csv_filename=PAGE.csv_filename,
    )


register_folder_rows_routes(jasco_cd_bp, PAGE)
