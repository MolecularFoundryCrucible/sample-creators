"""Shared backend for folder uploaders: one dataset per row of files, one sample per row.

The browser groups the files of a chosen folder into rows (an XRD scan and its 2D image, a CD
front/back pair, ...), the user picks a sample for each row (barcode or name search), and these
routes create one dataset per row, linked to that row's sample. The browser then uploads the
files straight to storage and requests the page's ingestor. Each page passes a FolderRowsPage
saying what differs: the instrument, how a row's files are named and validated, the dataset's
fields and metadata, and the logbook. Used by B30 XRD-120, Inorganic XRD and Jasco CD.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import PurePosixPath
from typing import Callable

from crucible.utils.identifiers import is_mfid
from flask import jsonify, request

from routes.deposition_common import LA_TZ, clean, csv_response, incremental_refresh_rows, parse_ts
from routes.shared import cruc_client, format_user, instrument_mfid
from routes.uploader_common import (
    CrossProjectError,
    create_or_update_dataset,
    existing_user_project_dsids,
    hub_dataset_url,
    require_logged_in_user,
    resolve_dsid_for_sha256,
    verify_sample_in_project,
)

logger = logging.getLogger(__name__)

MAX_ROWS = 500
MAX_NAMES = 200
SEARCH_LIMIT = 20
MIN_SEARCH_CHARS = 3
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._+-]+")


class RowError(ValueError):
    """A row the page's parse_files rejected; the message is shown to the user."""


@dataclass
class RowFiles:
    """What a page's parse_files makes of one row's file fields."""
    primary: str                 # the file whose SHA-256 identifies the row's dataset on re-upload
    files: list[str]             # every file the row uploads (primary included)
    name_stem: str               # dataset name is "<name_stem>_<measurement>_on_<sample>"
    data_format: str
    metadata: dict = field(default_factory=dict)  # page keys, merged into scientific_metadata


def is_ingestor_child(details: dict) -> bool:
    """Datasets an ingestor made from a row (e.g. an extracted text table)."""
    sci = details.get("scientific_metadata") or {}
    return bool(sci.get("parent_dataset_mfid"))


@dataclass(frozen=True)
class FolderRowsPage:
    key: str                                 # log prefix, cache key and CSV file name stem
    instrument_mfid: str                     # production MFID; instrument_mfid() maps it per request
    measurement: str
    data_type: str
    parse_files: Callable[[dict], RowFiles]  # raises RowError for a bad row
    logbook_cols: list[str]
    dataset_to_row: Callable[[dict], dict]
    is_child: Callable[[dict], bool] = is_ingestor_child
    # New datasets get the upload time when the row has no measurement time. Off for pages
    # whose ingestor sets the timestamp from the file (it only does so when none is set).
    default_timestamp: bool = True

    @property
    def csv_filename(self) -> str:
        return f"{self.key}_recent_datasets.csv"


def basename(value) -> str:
    return PurePosixPath(str(value or "")).name


def measurement_timestamp(raw) -> str | None:
    """Measurement start -> ISO 8601 with offset.

    Instrument-local wall-clock times ('YYYY-MM-DDTHH:MM:SS') are taken as
    America/Los_Angeles; UTC times ('...Z') keep their offset.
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


def dataset_name(stem: str, measurement: str, sample_name: str) -> str:
    sample = _SAFE_NAME_RE.sub("_", sample_name).strip("_") or "sample"
    return f"{_SAFE_NAME_RE.sub('_', stem).strip('_')}_{measurement}_on_{sample}"


def dataset_file_mfids(dataset_mfid: str) -> dict[str, str]:
    """Filename -> file MFID for the files already on a dataset ({} on error)."""
    try:
        records = cruc_client.datasets.list_files(dataset_mfid) or []
    except Exception as e:
        logger.warning(f"Failed listing existing files for dataset '{dataset_mfid}': {e}")
        return {}
    found: dict[str, str] = {}
    for rec in records:
        if not isinstance(rec, dict):
            continue
        name = rec.get("filename") or rec.get("name") or rec.get("file_name")
        if isinstance(name, str) and name and name not in found:
            found[name] = rec.get("mfid") or rec.get("unique_id") or ""
    return found


def logbook_row_base(details: dict) -> dict:
    """Date, User and the hidden ids every logbook row starts with."""
    # parse_ts gives datetime.min for a missing timestamp; converting that to LA_TZ overflows.
    dt = parse_ts(details.get("timestamp")) if details.get("timestamp") else None
    return {
        "Date": dt.astimezone(LA_TZ).strftime("%Y-%m-%d %H:%M") if dt else "",
        "User": format_user(details.get("owner"), details.get("owner_orcid") or ""),
        "_dataset_id": details.get("unique_id") or "",
        "_timestamp": details.get("timestamp") or "",
    }


def _sample_summary(sample: dict) -> dict:
    return {
        "unique_id": sample.get("unique_id", ""),
        "sample_name": sample.get("sample_name", ""),
        "sample_type": sample.get("sample_type") or "",
    }


def _parse_items(raw_items, page: FolderRowsPage):
    if not isinstance(raw_items, list) or not raw_items:
        return None, "No files to upload"
    if len(raw_items) > MAX_ROWS:
        return None, f"At most {MAX_ROWS} rows per upload"
    items = []
    for i, raw in enumerate(raw_items):
        if not isinstance(raw, dict):
            return None, f"Row {i + 1} is malformed"
        try:
            files = page.parse_files(raw)
        except RowError as e:
            return None, f"Row {i + 1}: {e}"
        sample_id = str(raw.get("sample_unique_id") or "").strip()
        if not sample_id:
            return None, f"Row {i + 1} ({files.primary}) has no sample"
        items.append({
            "row": raw.get("row", i),
            "files": files,
            "relative_path": str(raw.get("relative_path") or files.primary),
            "sha256": str(raw.get("sha256") or "").strip().lower(),
            "sample_unique_id": sample_id,
            "timestamp": measurement_timestamp(raw.get("scan_start")),
        })
    return items, None


def register_folder_rows_routes(bp, page: FolderRowsPage) -> None:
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

    @bp.route("/api/resolve-sample-names", methods=["POST"])
    def resolve_sample_names():
        """Exact sample names -> the one sample with that name in the selected project.

        Used to fill rows with a series of names (TF00236, TF00237, ...). A name with no sample,
        or with several, maps to null and is reported in "missing" or "ambiguous".
        """
        user, err = require_logged_in_user()
        if err:
            return err
        project_id = user["selected_project"]
        names = (request.get_json(silent=True) or {}).get("names")
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            return jsonify({"error": "names must be a list of sample names"}), 400
        names = list(dict.fromkeys(n.strip() for n in names if n.strip()))
        if len(names) > MAX_NAMES:
            return jsonify({"error": f"At most {MAX_NAMES} names per request"}), 400

        samples, missing, ambiguous = {}, [], []
        for name in names:
            try:
                found = cruc_client.samples.list(sample_name=name, project_id=project_id, limit=5) or []
            except Exception as e:
                logger.error(f"[{page.key}] sample lookup for {name!r} failed: {e}")
                return jsonify({"error": f"Sample lookup failed: {e}"}), 500
            # Only exact names in this project; the list filter is not trusted to be exact.
            found = [s for s in found if s.get("unique_id") and s.get("sample_name") == name
                     and s.get("project_id") in (None, project_id)]
            if len(found) == 1:
                samples[name] = _sample_summary(found[0])
            else:
                samples[name] = None
                (ambiguous if found else missing).append(name)
        return jsonify({"samples": samples, "missing": missing, "ambiguous": ambiguous})

    @bp.route("/api/create-datasets", methods=["POST"])
    def create_datasets():
        """Create (or reuse, by the primary file's SHA-256) one dataset per row and link its sample.

        Every sample is checked against the selected project before anything is written. Each
        result lists which of the row's files the dataset already holds (name -> file MFID).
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
                problems.append({"row": item["row"], "filename": item["files"].primary, "error": str(e)})
        if problems:
            return jsonify({"error": "Some samples are not in the selected project; nothing was created.",
                            "rows": problems}), 400

        valid_dsids = existing_user_project_dsids(user["orcid"], project_id)
        results = []
        for item in items:
            files: RowFiles = item["files"]
            sample = samples[item["sample_unique_id"]]
            sample_name = sample.get("sample_name") or sample["unique_id"]
            result = {"row": item["row"], "filename": files.primary}
            try:
                reused_dsid, reused = resolve_dsid_for_sha256(item["sha256"], valid_dsids)
                sci_meta = {"source_file": files.primary, "relative_path": item["relative_path"],
                            **files.metadata, "linked_sample_name": sample_name}
                if comment:
                    sci_meta["comment"] = comment
                dsid, is_existing = create_or_update_dataset(
                    orcid=user["orcid"],
                    project_id=project_id,
                    prod_instrument_mfid=page.instrument_mfid,
                    dsid=reused_dsid,
                    dataset_name=dataset_name(files.name_stem, page.measurement, sample_name),
                    measurement=page.measurement,
                    data_type=page.data_type,
                    data_format=files.data_format,
                    timestamp=item["timestamp"],
                    stamp_new=page.default_timestamp,
                    scientific_metadata=sci_meta,
                )
                cruc_client.datasets.link_sample(dataset_mfid=dsid, sample_mfid=sample["unique_id"])
                on_dataset = dataset_file_mfids(dsid) if is_existing else {}
                present = {name: on_dataset[name] for name in files.files if name in on_dataset}
                result.update(ok=True, dataset_mfid=dsid, reused=is_existing,
                              file_present=files.primary in present, present_files=present,
                              sample_name=sample_name, hub_url=hub_dataset_url(dsid))
            except CrossProjectError as e:
                result.update(ok=False, error=str(e))
            except Exception as e:
                logger.error(f"[{page.key}] creating dataset for {files.primary} failed: {e}")
                result.update(ok=False, error=str(e))
            results.append(result)

        return jsonify({"results": results})

    def logbook_rows(project_id: str) -> list[dict]:
        # instrument_mfid() is resolved per request, never at import: with a slug override it
        # calls the API, which would fail before the client is signed in at startup.
        instrument = instrument_mfid(page.instrument_mfid)

        def build_row(details: dict) -> dict:
            row = page.dataset_to_row(details)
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
            return csv_response(page.logbook_cols, logbook_rows(user["selected_project"])[:500],
                                page.csv_filename.rsplit(".", 1)[0])
        except Exception as e:
            logger.error(f"[{page.key}] logbook CSV failed: {e}")
            return jsonify({"error": str(e)}), 500
