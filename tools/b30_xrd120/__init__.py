"""B30 XRD-120 uploader: a folder of Rigaku SmartLab .ras scans, one dataset per file.

The browser lists every .ras file in the chosen folder with its scan header, the user picks
a sample for each row (barcode or name search), and this blueprint creates one dataset per
file linked to that row's sample. The browser then uploads each .ras straight to storage
and requests RigakuSmartLab120Ingestor, which adds the scan metadata and a child dataset
holding the extracted 2theta/cps text file.
"""
from __future__ import annotations

import logging
import re
from datetime import datetime
from pathlib import PurePosixPath

from crucible.utils import get_tz_isoformat
from crucible.utils.identifiers import is_mfid
from flask import Blueprint, jsonify, render_template, request

from routes.deposition_common import LA_TZ, clean, csv_response, incremental_refresh_rows, parse_ts
from routes.shared import cruc_client, format_user, instrument_mfid
from routes.uploader_common import (
    CrossProjectError,
    create_or_update_dataset,
    existing_user_project_dsids,
    hub_dataset_url,
    list_existing_dataset_filenames,
    require_logged_in_user,
    resolve_dsid_for_sha256,
    verify_sample_in_project,
)

logger = logging.getLogger(__name__)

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

MEASUREMENT = "XRD"
DATA_TYPE = "XRD Pattern"
MAX_FILES = 500
SEARCH_LIMIT = 20
MIN_SEARCH_CHARS = 3
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._+-]+")

LOGBOOK_COLS = ["Date", "User", "Sample", "File", "Scan Axis", "Range (°)", "Optics", "Operator", "Comment"]

b30_xrd120_bp = Blueprint("b30_xrd120", __name__)
BLUEPRINT = b30_xrd120_bp


@b30_xrd120_bp.route("/")
def page():
    return render_template("b30_xrd120.html", ingestor=INGESTOR)


def _sample_summary(sample: dict) -> dict:
    return {
        "unique_id": sample.get("unique_id", ""),
        "sample_name": sample.get("sample_name", ""),
        "sample_type": sample.get("sample_type") or "",
    }


@b30_xrd120_bp.route("/api/search-samples", methods=["POST"])
def search_samples():
    """Find samples in the selected project by barcode (MFID) or by name."""
    user, err = require_logged_in_user()
    if err:
        return err
    project_id = user["selected_project"]
    query = ((request.get_json(silent=True) or {}).get("q") or "").strip()
    if not query:
        return jsonify({"error": "Enter a barcode or a sample name"}), 400

    if is_mfid(query):
        try:
            sample = verify_sample_in_project(query, project_id)
        except CrossProjectError as e:
            return jsonify({"error": str(e)}), 403
        except LookupError:
            sample = None
        if sample:
            return jsonify({"samples": [_sample_summary(sample)], "exact": True})

    if len(query) < MIN_SEARCH_CHARS:
        return jsonify({"error": f"Name search needs at least {MIN_SEARCH_CHARS} characters"}), 400
    try:
        matches = cruc_client.samples.search(q=query, project_id=project_id, limit=SEARCH_LIMIT) or []
    except Exception as e:
        logger.error(f"[b30_xrd120] sample search failed: {e}")
        return jsonify({"error": f"Sample search failed: {e}"}), 500

    samples = [_sample_summary(s) for s in matches
               if s.get("unique_id") and (s.get("project_id") in (None, project_id))]
    return jsonify({"samples": samples, "exact": False})


def _scan_timestamp(raw) -> str | None:
    """'YYYY-MM-DDTHH:MM:SS' instrument-local wall-clock time -> ISO 8601 with LA offset."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        local = datetime.fromisoformat(raw.strip())
    except ValueError:
        return None
    if local.tzinfo is None:
        local = local.replace(tzinfo=LA_TZ)
    return local.isoformat()


def _dataset_name(filename: str, sample_name: str) -> str:
    stem = PurePosixPath(filename).stem
    return f"{stem}_XRD_on_{_SAFE_NAME_RE.sub('_', sample_name).strip('_') or 'sample'}"


def _parse_items(raw_items):
    if not isinstance(raw_items, list) or not raw_items:
        return None, "No files to upload"
    if len(raw_items) > MAX_FILES:
        return None, f"At most {MAX_FILES} files per upload"
    items = []
    for i, raw in enumerate(raw_items):
        if not isinstance(raw, dict):
            return None, f"Row {i + 1} is malformed"
        filename = PurePosixPath(str(raw.get("filename") or "")).name
        if not filename.lower().endswith(".ras"):
            return None, f"Row {i + 1}: only .ras files can be uploaded"
        sample_id = str(raw.get("sample_unique_id") or "").strip()
        if not sample_id:
            return None, f"Row {i + 1} ({filename}) has no sample"
        items.append({
            "row": raw.get("row", i),
            "filename": filename,
            "relative_path": str(raw.get("relative_path") or filename),
            "sha256": str(raw.get("sha256") or "").strip().lower(),
            "sample_unique_id": sample_id,
            "timestamp": _scan_timestamp(raw.get("scan_start")),
        })
    return items, None


@b30_xrd120_bp.route("/api/create-datasets", methods=["POST"])
def create_datasets():
    """Create (or reuse, by .ras SHA-256) one dataset per row and link each row's sample.

    Every sample is checked against the selected project before anything is written.
    """
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    items, msg = _parse_items(data.get("items"))
    if msg:
        return jsonify({"error": msg}), 400
    comment = clean(data.get("comment"))
    project_id = user["selected_project"]

    samples: dict[str, dict] = {}
    problems = []
    for item in items:
        sid = item["sample_unique_id"]
        if sid in samples:
            continue
        try:
            samples[sid] = verify_sample_in_project(sid, project_id)
        except (CrossProjectError, LookupError) as e:
            problems.append({"row": item["row"], "filename": item["filename"], "error": str(e)})
    if problems:
        return jsonify({"error": "Some samples are not in the selected project; nothing was created.",
                        "rows": problems}), 400

    valid_dsids = existing_user_project_dsids(user["orcid"], project_id)
    results = []
    for item in items:
        sample = samples[item["sample_unique_id"]]
        sample_name = sample.get("sample_name") or sample["unique_id"]
        result = {"row": item["row"], "filename": item["filename"]}
        try:
            reused_dsid, reused = resolve_dsid_for_sha256(item["sha256"], valid_dsids)
            sci_meta = {"source_file": item["filename"], "relative_path": item["relative_path"],
                        "linked_sample_name": sample_name}
            if comment:
                sci_meta["comment"] = comment
            dsid, is_existing = create_or_update_dataset(
                orcid=user["orcid"],
                project_id=project_id,
                prod_instrument_mfid=INSTRUMENT_MFID,
                dsid=reused_dsid,
                dataset_name=_dataset_name(item["filename"], sample_name),
                measurement=MEASUREMENT,
                data_type=DATA_TYPE,
                data_format="ras",
                timestamp=item["timestamp"] or (None if reused else get_tz_isoformat()),
                scientific_metadata=sci_meta,
            )
            cruc_client.datasets.link_sample(dataset_mfid=dsid, sample_mfid=sample["unique_id"])
            already = is_existing and item["filename"] in list_existing_dataset_filenames(dsid)
            result.update(ok=True, dataset_mfid=dsid, reused=is_existing, file_present=already,
                          sample_name=sample_name, hub_url=hub_dataset_url(dsid))
        except CrossProjectError as e:
            result.update(ok=False, error=str(e))
        except Exception as e:
            logger.error(f"[b30_xrd120] creating dataset for {item['filename']} failed: {e}")
            result.update(ok=False, error=str(e))
        results.append(result)

    return jsonify({"results": results})


def _dataset_to_row(details: dict) -> dict:
    sci = details.get("scientific_metadata") or {}
    # parse_ts gives datetime.min for a missing timestamp; converting that to LA_TZ overflows.
    dt = parse_ts(details.get("timestamp")) if details.get("timestamp") else None
    scans = sci.get("scans") if isinstance(sci.get("scans"), list) else []
    first = scans[0] if scans and isinstance(scans[0], dict) else {}
    rng = first.get("angle_range_deg")
    return {
        "Date": dt.astimezone(LA_TZ).strftime("%Y-%m-%d %H:%M") if dt else "",
        "User": format_user(details.get("owner"), details.get("owner_orcid") or ""),
        "Sample": clean(sci.get("linked_sample_name")),
        "File": clean(sci.get("source_file")),
        "Scan Axis": ", ".join(sci.get("scan_axes") or []) or clean(first.get("scan_axis")),
        "Range (°)": f"{rng[0]:g} – {rng[1]:g}" if isinstance(rng, list) and len(rng) == 2 else "",
        "Optics": clean(sci.get("optics")),
        "Operator": clean(sci.get("operator")),
        "Comment": clean(sci.get("comment")),
        "_dataset_id": details.get("unique_id") or "",
        "_timestamp": details.get("timestamp") or "",
        # Children made by RigakuSmartLab120Ingestor (the 2theta/cps .txt) share the instrument.
        "_child": bool(sci.get("parent_dataset_mfid")) or details.get("data_format") == "txt",
    }


CSV_FILENAME = "b30_xrd120_recent_datasets.csv"


def _logbook_rows(project_id: str) -> list[dict]:
    # instrument_mfid() is resolved per request, never at import: with a slug override it
    # calls the API, which would fail before the client is signed in at startup.
    instrument = instrument_mfid(INSTRUMENT_MFID)
    rows = incremental_refresh_rows(
        cache_key=("b30_xrd120", project_id, instrument),
        fetch_summaries=lambda: cruc_client.datasets.list(
            project_id=project_id, instrument_mfid=instrument, limit=2000),
        build_row=_dataset_to_row,
    )
    return [row for row in rows if not row.get("_child")]


@b30_xrd120_bp.route("/api/recent-datasets", methods=["GET"])
def recent_datasets():
    user, err = require_logged_in_user()
    if err:
        return err
    try:
        limit = max(1, min(int(request.args.get("limit", 100)), 5000))
    except (TypeError, ValueError):
        limit = 100
    try:
        rows = [{k: v for k, v in row.items() if not k.startswith("_")}
                for row in _logbook_rows(user["selected_project"])[:limit]]
    except Exception as e:
        logger.error(f"[b30_xrd120] logbook failed: {e}")
        return jsonify({"error": str(e)}), 500
    return jsonify({"rows": rows, "count": len(rows)})


@b30_xrd120_bp.route(f"/api/recent-datasets/{CSV_FILENAME}", methods=["GET"])
def export_recent_datasets_csv():
    user, err = require_logged_in_user()
    if err:
        return err
    try:
        return csv_response(LOGBOOK_COLS, _logbook_rows(user["selected_project"])[:500],
                            CSV_FILENAME.rsplit(".", 1)[0])
    except Exception as e:
        logger.error(f"[b30_xrd120] logbook CSV failed: {e}")
        return jsonify({"error": str(e)}), 500
