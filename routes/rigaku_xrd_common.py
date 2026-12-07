"""Shared backend for the Rigaku SmartLab folder uploaders (B30 XRD-120, Inorganic XRD).

The browser lists every scan file in the chosen folder with its header, the user picks a
sample for each row (barcode or name search), and these routes create one dataset per scan,
linked to that row's sample. The browser then uploads the file(s) straight to storage and
requests the page's ingestor. Each page passes a RigakuXrdPage describing what differs: the
instrument, the file extension, the ingestor, and whether a 2D detector image can ride along
with its scan in the same dataset (.rasx only).
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import datetime
from pathlib import PurePosixPath
from typing import Callable

from crucible.utils import get_tz_isoformat
from crucible.utils.identifiers import is_mfid
from flask import jsonify, request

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

MEASUREMENT = "XRD"
DATA_TYPE = "XRD Pattern"
MAX_FILES = 500
SEARCH_LIMIT = 20
MIN_SEARCH_CHARS = 3
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._+-]+")

LOGBOOK_COLS = ["Date", "User", "Sample", "File", "Scan Axis", "Range (°)", "Optics", "Operator", "Comment"]


def is_ingestor_child(details: dict) -> bool:
    """Datasets the ingestor made from a scan (the extracted 2theta/cps .txt)."""
    sci = details.get("scientific_metadata") or {}
    return bool(sci.get("parent_dataset_mfid"))


@dataclass(frozen=True)
class RigakuXrdPage:
    key: str                     # log prefix, cache key and CSV file name stem
    instrument_mfid: str         # production MFID; instrument_mfid() maps it per request
    ingestor: str
    extension: str               # ".ras" or ".rasx"
    images: bool = False         # a 2D detector image may join its scan's dataset
    is_child: Callable[[dict], bool] = is_ingestor_child

    @property
    def data_format(self) -> str:
        return self.extension.lstrip(".")

    @property
    def csv_filename(self) -> str:
        return f"{self.key}_recent_datasets.csv"


def _sample_summary(sample: dict) -> dict:
    return {
        "unique_id": sample.get("unique_id", ""),
        "sample_name": sample.get("sample_name", ""),
        "sample_type": sample.get("sample_type") or "",
    }


def scan_timestamp(raw) -> str | None:
    """Scan start -> ISO 8601 with offset.

    .ras headers hold instrument-local wall-clock time ('YYYY-MM-DDTHH:MM:SS', taken as
    America/Los_Angeles); .rasx files hold UTC ('...Z'), which keeps its offset.
    """
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=LA_TZ)
    return moment.isoformat()


def dataset_name(filename: str, sample_name: str) -> str:
    stem = PurePosixPath(filename).stem
    return f"{stem}_XRD_on_{_SAFE_NAME_RE.sub('_', sample_name).strip('_') or 'sample'}"


def _parse_items(raw_items, page: RigakuXrdPage):
    if not isinstance(raw_items, list) or not raw_items:
        return None, "No files to upload"
    if len(raw_items) > MAX_FILES:
        return None, f"At most {MAX_FILES} files per upload"
    items = []
    for i, raw in enumerate(raw_items):
        if not isinstance(raw, dict):
            return None, f"Row {i + 1} is malformed"
        filename = PurePosixPath(str(raw.get("filename") or "")).name
        if not filename.lower().endswith(page.extension):
            return None, f"Row {i + 1}: only {page.extension} files can be uploaded"
        image = PurePosixPath(str(raw.get("image_filename") or "")).name
        if image and not page.images:
            return None, f"Row {i + 1}: this page does not take detector images"
        if image and (not image.lower().endswith(page.extension) or image == filename):
            return None, f"Row {i + 1}: the detector image must be a different {page.extension} file"
        sample_id = str(raw.get("sample_unique_id") or "").strip()
        if not sample_id:
            return None, f"Row {i + 1} ({filename}) has no sample"
        items.append({
            "row": raw.get("row", i),
            "filename": filename,
            "relative_path": str(raw.get("relative_path") or filename),
            "image_filename": image,
            "sha256": str(raw.get("sha256") or "").strip().lower(),
            "sample_unique_id": sample_id,
            "timestamp": scan_timestamp(raw.get("scan_start")),
        })
    return items, None


def dataset_to_row(details: dict) -> dict:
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
        # Datasets from older uploaders have no source_file; their name is the next best thing.
        "File": clean(sci.get("source_file")) or clean(details.get("dataset_name")),
        "Scan Axis": ", ".join(sci.get("scan_axes") or []) or clean(first.get("scan_axis")),
        "Range (°)": f"{rng[0]:g} – {rng[1]:g}" if isinstance(rng, list) and len(rng) == 2 else "",
        "Optics": clean(sci.get("optics")),
        "Operator": clean(sci.get("operator")),
        "Comment": clean(sci.get("comment")),
        "_dataset_id": details.get("unique_id") or "",
        "_timestamp": details.get("timestamp") or "",
        "_child": False,
    }


def register_rigaku_routes(bp, page: RigakuXrdPage) -> None:
    """Register search-samples, create-datasets and the logbook routes on bp."""

    @bp.route("/api/search-samples", methods=["POST"])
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
            logger.error(f"[{page.key}] sample search failed: {e}")
            return jsonify({"error": f"Sample search failed: {e}"}), 500

        samples = [_sample_summary(s) for s in matches
                   if s.get("unique_id") and (s.get("project_id") in (None, project_id))]
        return jsonify({"samples": samples, "exact": False})

    @bp.route("/api/create-datasets", methods=["POST"])
    def create_datasets():
        """Create (or reuse, by scan-file SHA-256) one dataset per row and link each row's sample.

        Every sample is checked against the selected project before anything is written.
        """
        user, err = require_logged_in_user()
        if err:
            return err
        data = request.get_json(silent=True) or {}
        items, msg = _parse_items(data.get("items"), page)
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
                if item["image_filename"]:
                    sci_meta["image_file"] = item["image_filename"]
                if comment:
                    sci_meta["comment"] = comment
                dsid, is_existing = create_or_update_dataset(
                    orcid=user["orcid"],
                    project_id=project_id,
                    prod_instrument_mfid=page.instrument_mfid,
                    dsid=reused_dsid,
                    dataset_name=dataset_name(item["filename"], sample_name),
                    measurement=MEASUREMENT,
                    data_type=DATA_TYPE,
                    data_format=page.data_format,
                    timestamp=item["timestamp"] or (None if reused else get_tz_isoformat()),
                    scientific_metadata=sci_meta,
                )
                cruc_client.datasets.link_sample(dataset_mfid=dsid, sample_mfid=sample["unique_id"])
                present = list_existing_dataset_filenames(dsid) if is_existing else set()
                result.update(ok=True, dataset_mfid=dsid, reused=is_existing,
                              file_present=item["filename"] in present,
                              sample_name=sample_name, hub_url=hub_dataset_url(dsid))
                if item["image_filename"]:
                    result["image_present"] = item["image_filename"] in present
            except CrossProjectError as e:
                result.update(ok=False, error=str(e))
            except Exception as e:
                logger.error(f"[{page.key}] creating dataset for {item['filename']} failed: {e}")
                result.update(ok=False, error=str(e))
            results.append(result)

        return jsonify({"results": results})

    def logbook_rows(project_id: str) -> list[dict]:
        # instrument_mfid() is resolved per request, never at import: with a slug override it
        # calls the API, which would fail before the client is signed in at startup.
        instrument = instrument_mfid(page.instrument_mfid)

        def build_row(details: dict) -> dict:
            row = dataset_to_row(details)
            row["_child"] = page.is_child(details)
            return row

        rows = incremental_refresh_rows(
            cache_key=(page.key, project_id, instrument),
            fetch_summaries=lambda: cruc_client.datasets.list(
                project_id=project_id, instrument_mfid=instrument, limit=2000),
            build_row=build_row,
        )
        return [row for row in rows if not row.get("_child")]

    @bp.route("/api/recent-datasets", methods=["GET"])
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
                    for row in logbook_rows(user["selected_project"])[:limit]]
        except Exception as e:
            logger.error(f"[{page.key}] logbook failed: {e}")
            return jsonify({"error": str(e)}), 500
        return jsonify({"rows": rows, "count": len(rows)})

    @bp.route(f"/api/recent-datasets/{page.csv_filename}", methods=["GET"])
    def export_recent_datasets_csv():
        user, err = require_logged_in_user()
        if err:
            return err
        try:
            return csv_response(LOGBOOK_COLS, logbook_rows(user["selected_project"])[:500],
                                page.csv_filename.rsplit(".", 1)[0])
        except Exception as e:
            logger.error(f"[{page.key}] logbook CSV failed: {e}")
            return jsonify({"error": str(e)}), 500
