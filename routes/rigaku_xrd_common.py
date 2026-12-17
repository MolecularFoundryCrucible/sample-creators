"""Rigaku SmartLab folder uploaders (B30 XRD-120 .ras, Inorganic XRD .rasx).

One dataset per scan file, linked to the sample chosen in its row; on .rasx pages a 2D
detector image recorded with a scan rides along in that scan's dataset. The routes come from
routes/folder_rows_common.py; this module only says what is XRD-specific.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from flask import render_template

from routes.deposition_common import clean
from routes.folder_rows_common import (
    FolderRowsPage,
    RowError,
    RowFiles,
    basename,
    is_ingestor_child,
    logbook_row_base,
    register_folder_rows_routes,
)

MEASUREMENT = "XRD"
DATA_TYPE = "XRD Pattern"
LOGBOOK_COLS = ["Date", "User", "Sample", "File", "Scan Axis", "Range (°)", "Optics", "Operator", "Comment"]
ROW_COLUMNS = ["Scan start", "Axis", "Range (°)", "Optics"]


@dataclass(frozen=True)
class RigakuXrdPage:
    key: str                     # log prefix, cache key and CSV file name stem
    instrument_mfid: str         # production MFID; instrument_mfid() maps it per request
    ingestor: str
    extension: str               # ".ras" or ".rasx"
    images: bool = False         # a 2D detector image may join its scan's dataset
    is_child: Callable[[dict], bool] = is_ingestor_child
    logbook_all_projects: bool = False  # list the instrument's datasets from every project

    @property
    def data_format(self) -> str:
        return self.extension.lstrip(".")

    @property
    def csv_filename(self) -> str:
        return f"{self.key}_recent_datasets.csv"


def _row_files(page: RigakuXrdPage):
    def parse(raw: dict) -> RowFiles:
        filename = basename(raw.get("filename"))
        if not filename.lower().endswith(page.extension):
            raise RowError(f"only {page.extension} files can be uploaded")
        image = basename(raw.get("image_filename"))
        if image and not page.images:
            raise RowError("this page does not take detector images")
        if image and (not image.lower().endswith(page.extension) or image == filename):
            raise RowError(f"the detector image must be a different {page.extension} file")
        stem = filename.rsplit(".", 1)[0]
        return RowFiles(primary=filename, files=[filename] + ([image] if image else []),
                        name_stem=stem, data_format=page.data_format,
                        metadata={"image_file": image} if image else {})
    return parse


def dataset_to_row(details: dict) -> dict:
    sci = details.get("scientific_metadata") or {}
    scans = sci.get("scans") if isinstance(sci.get("scans"), list) else []
    first = scans[0] if scans and isinstance(scans[0], dict) else {}
    rng = first.get("angle_range_deg")
    return {
        **logbook_row_base(details),
        "Sample": clean(sci.get("linked_sample_name")),
        # Datasets from older uploaders have no source_file; their name is the next best thing.
        "File": clean(sci.get("source_file")) or clean(details.get("dataset_name")),
        "Scan Axis": ", ".join(sci.get("scan_axes") or []) or clean(first.get("scan_axis")),
        "Range (°)": f"{rng[0]:g} – {rng[1]:g}" if isinstance(rng, list) and len(rng) == 2 else "",
        "Optics": clean(sci.get("optics")),
        "Operator": clean(sci.get("operator")),
        "Comment": clean(sci.get("comment")),
    }


def register_rigaku_routes(bp, page: RigakuXrdPage) -> None:
    """Register search-samples, create-datasets and the logbook routes on bp."""
    register_folder_rows_routes(bp, FolderRowsPage(
        key=page.key,
        instrument_mfid=page.instrument_mfid,
        measurement=MEASUREMENT,
        data_type=DATA_TYPE,
        parse_files=_row_files(page),
        logbook_cols=LOGBOOK_COLS,
        dataset_to_row=dataset_to_row,
        is_child=page.is_child,
        logbook_all_projects=page.logbook_all_projects,
    ))


def render_rigaku_page(page: RigakuXrdPage, *, api_base: str, page_title: str, heading: str,
                       logbook_heading: str):
    return render_template(
        "rigaku_xrd.html",
        page_title=page_title,
        heading=heading,
        logbook_heading=logbook_heading,
        folder_heading="Scans",
        folder_label=f"Folder with Rigaku SmartLab scans ({page.extension})",
        row_noun="scan",
        row_columns=ROW_COLUMNS,
        logbook_cols=LOGBOOK_COLS,
        api_base=api_base,
        ingestor=page.ingestor,
        extension=page.extension,
        images=page.images,
        csv_filename=page.csv_filename,
    )
