"""B30 SEM data entry: images (FEI TIFF) and EDX (Bruker .spx/.rtx), one sample per dataset.

Sample, upload and logbook routes come from routes/instrument_page.py; the FEI SEM and
Bruker EDX ingestors extract the file metadata after the browser uploads the files.
"""
from flask import Blueprint, render_template

from config import B30_SEM_CONFIG
from routes.deposition_common import LA_TZ, clean, parse_ts, pick
from routes.instrument_page import register_instrument_routes
from routes.shared import format_user

b30_sem_bp = Blueprint("b30_sem", __name__)

LOGBOOK_COLS = ["Date", "User", "Vacuum", "Spot", "HV (V)", "Current (µA)",
                "Pressure (Torr)", "EDX", "Energy (keV)", "Comment"]


def _sci_2sig(x):
    """Two significant digits in scientific notation (1.0e-05); non-numbers pass through."""
    try:
        return f"{float(x):.1e}"
    except (TypeError, ValueError):
        return clean(x)


def _microamps(amps):
    """The emission current, stored in A, shown in µA; non-numbers pass through."""
    try:
        return f"{float(amps) * 1e6:g}"
    except (TypeError, ValueError):
        return clean(amps)


def _dataset_to_row(details):
    sci = details.get("scientific_metadata") or {}
    dt = parse_ts(details.get("timestamp"))
    return {
        "Date": dt.astimezone(LA_TZ).strftime("%Y-%m-%d %H:%M") if dt else "",
        "User": format_user(details.get("owner"), pick(details, "owner_orcid", default="")),
        "Vacuum": clean(sci.get("vacuum_level")),
        "Spot": clean(sci.get("spot_size")),
        "HV (V)": clean(sci.get("high_voltage_V")),
        "Current (µA)": _microamps(sci.get("emission_current_A")),
        "Pressure (Torr)": _sci_2sig(sci.get("chamber_pressure_Torr")),
        "EDX": "Yes" if sci.get("edx_used") in (True, "true", "True", 1) else "",
        "Energy (keV)": clean(sci.get("primary_energy_keV")),
        "Comment": clean(sci.get("comment")),
        "_dataset_id": details.get("unique_id") or details.get("dsid") or "",
        "_timestamp": details.get("timestamp") or "",
    }


@b30_sem_bp.route("/")
def page():
    return render_template("b30_sem.html", config=B30_SEM_CONFIG)


register_instrument_routes(
    b30_sem_bp,
    config=B30_SEM_CONFIG,
    session_key="b30_sem",
    dataset_to_row=_dataset_to_row,
    logbook_cols=LOGBOOK_COLS,
    csv_filename="b30_sem_recent_datasets.csv",
    log_prefix="b30_sem",
)


NAME = "b30_sem"
KEY = "b30_sem"
DIVISION = "b30"
ORDER = 120
BLUEPRINT = b30_sem_bp
URL_PREFIX = "/b30-sem"
ENDPOINT = "b30_sem.page"
NAV_LABEL = "B30 SEM"
CARD_TITLE = "B30 SEM Data Entry"
CARD_DESCRIPTION = "Look up or create samples by barcode and upload SEM/EDX images to Crucible."
INSTRUMENT_ID = ""
INSTRUMENT_MFID = B30_SEM_CONFIG["instrument_mfid"]
INGESTOR = ""
UI_MODE = "form"
POST_PROCESSING = []
