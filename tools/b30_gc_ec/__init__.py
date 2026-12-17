"""B30 GC-EC tool plugin: an optional GC set per upload plus optional EC and mass flow files.

Each upload is a GC-EC parent dataset with children: an optional GC dataset holding one GC set
(FID/TCD logs, control file, chromatograms) found in a folder, any number of EC datasets (one
per Bio-Logic EC-Lab .mpt, flagged gc_coupled when the run is to be paired with the GC data),
and an optional mass flow dataset holding the LabVIEW mass flow
controller .txt. The GC dataset is filed under the GC instrument the user picks (GC_INSTRUMENTS).
All are linked to the upload's optional samples (SAMPLE_SLOTS), whose roles are recorded once,
as sample_roles on the parent. The sample tabs reuse the electrochemistry sample creator
(tools/electrolyte); the default-parameters dataset is defined by DEFAULT_DATASET_SECTIONS.
"""
from __future__ import annotations

import copy
import logging
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor

from crucible.utils.identifiers import is_mfid
from flask import Blueprint, jsonify, render_template, request

from config import EC_SAMPLE_TYPES
from crucible import Dataset
from routes import crucible_api
from routes.deposition_common import parse_ts
from routes.shared import cruc_client, instrument_mfid
from routes.uploader_common import (
    CrossProjectError,
    create_or_update_dataset,
    existing_user_project_dsids,
    hub_dataset_url,
    list_existing_dataset_filenames,
    lookup_sample_in_project,
    register_common_uploader_routes,
    require_logged_in_user,
    resolve_dsid_for_sha256,
    verify_sample_in_project,
)

logger = logging.getLogger(__name__)

NAME = "b30_gc_ec"
KEY = "b30_gc_ec"
DIVISION = "b30"
ORDER = 135
URL_PREFIX = "/b30-gc-ec"
ENDPOINT = "b30_gc_ec.page"
NAV_LABEL = "B30 GC-EC"
CARD_TITLE = "B30 GC / Electrochemistry Upload"
CARD_DESCRIPTION = "Upload one GC set (FID/TCD logs, control file, chromatograms) from a folder and/or Bio-Logic EC-Lab (.mpt) files (each flagged as coupled with the GC data or not) and an optional LabVIEW mass flow (.txt) file, grouped under a GC-EC parent dataset and linked to the electrode/electrolyte samples."
INSTRUMENT_ID = "gc-b30-001"
INSTRUMENT_MFID = "0tmfg17radzgf000w544pxmwer"
# The GCs a GC set can come from. The user picks one by name; its (production) MFID sets the
# instrument of the GC dataset and decides whose calibration is linked. Resolve MFIDs with
# instrument_mfid() while handling a request, as staging maps them to its own instruments.
# Names and control-file ports (other_id) come from Crucible, see _gc_instrument_details().
GC_INSTRUMENTS = (
    {"id": "b30_sri_gc1", "mfid": "0tmfg17radzgf000w544pxmwer"},
    {"id": "b30_sri_gc2", "mfid": "0tnvwym1whst3000t7cvje7ew4"},
    {"id": "b30_sri_gc3", "mfid": "06h66106d1r6sc9sbjjx0zr6qc"},
    {"id": "b30_sri_gc4", "mfid": "06h660d7gntjs3ehajcb2j0xxc"},
    {"id": "b30_sri_gc5", "mfid": "06h65zp9pdya1b08j0rtbrsfpr"},
)
# What a mass flow device can serve (all optional, up to one device each): the electrode ports, then
# spare purposes for further devices. Recorded as mass_flow_roles (purpose -> device id).
MASS_FLOW_PURPOSES = (
    ("anode_inlet", "Anode inlet"), ("anode_outlet", "Anode outlet"),
    ("cathode_inlet", "Cathode inlet"), ("cathode_outlet", "Cathode outlet"),
    *((f"other_{n}", f"Other {n}") for n in range(1, 6)),
)
# Which stream the GC analyzes; recorded as gc_stream.
GC_STREAMS = ("cathode", "anode")
DEFAULT_GC_STREAM = "cathode"
INGESTOR = ""
UI_MODE = "preview"
# The mass flow .txt is uploaded without ingestion until crucible-ingestion has an ingestor for
# it. To request one, set GC_INGESTORS.massflow in static/js/b30_gc_ec.js; nothing on the
# server changes.
MASS_FLOW_MEASUREMENT = "Mass Flow"
POST_PROCESSING = []
# Optional samples of an upload: (role, label). The form field is "<role>_sample_mfid"; the role
# is recorded in sample_roles. Crucible links carry no role, and two electrodes share a type.
SAMPLE_SLOTS = (
    ("anode", "Anode"),
    ("anolyte", "Anolyte"),
    ("cathode", "Cathode"),
    ("catholyte", "Catholyte"),
    ("cell_design", "Cell Design"),
    ("membrane", "Membrane"),
    ("reference_electrode", "Reference Electrode"),
)
SAMPLE_METADATA_FIELDS = {role: f"{role}_sample_mfid" for role, _ in SAMPLE_SLOTS}

TOOL_CONFIG = {
    "name": NAME,
    "key": KEY,
    "division": DIVISION,
    "order": ORDER,
    "url_prefix": URL_PREFIX,
    "endpoint": ENDPOINT,
    "nav_label": NAV_LABEL,
    "card_title": CARD_TITLE,
    "card_description": CARD_DESCRIPTION,
    "instrument_id": INSTRUMENT_ID,
    "instrument_mfid": INSTRUMENT_MFID,
    "ingestor": INGESTOR,
    "ui_mode": UI_MODE,
    "post_processing": POST_PROCESSING,
    "sample_metadata_fields": SAMPLE_METADATA_FIELDS,
    "default_printer": "b30-113",
}

b30_gc_ec_bp = Blueprint("b30_gc_ec", __name__)
BLUEPRINT = b30_gc_ec_bp


@b30_gc_ec_bp.route("/")
def page():
    gc_instruments = _all_gc_instrument_details()
    return render_template("b30_gc_ec.html", tool_config=TOOL_CONFIG,
                           parallel_ingestion=api_merges_nested_metadata(),
                           sample_slots=SAMPLE_SLOTS, ec_sample_types=EC_SAMPLE_TYPES,
                           gc_instruments=gc_instruments, gc_streams=GC_STREAMS,
                           default_gc_stream=DEFAULT_GC_STREAM, mass_flow_purposes=MASS_FLOW_PURPOSES,
                           default_dataset_sections=_default_dataset_sections_for_page(gc_instruments))


# crucible-api merges nested scientific metadata from 4.3.0 on (PR #566). Before that, files of
# one dataset ingested in parallel overwrite each other's entries, so the page ingests GC logs
# and chromatograms one at a time. Checked once per process and cached; unknown counts as no.
NESTED_MERGE_API_VERSION = (4, 3, 0)
_API_VERSION_TTL_S = 600
_api_version_cache: dict = {}


def api_merges_nested_metadata() -> bool:
    now = time.monotonic()
    cached = _api_version_cache.get("value")
    if cached is not None and now - _api_version_cache.get("at", 0) < _API_VERSION_TTL_S:
        return cached
    try:
        health = cruc_client._request("get", "/health")
        version = str(((health or {}).get("build") or {}).get("api_version") or "")
        parts = tuple(int(x) for x in re.findall(r"\d+", version)[:3])
        value = len(parts) == 3 and parts >= NESTED_MERGE_API_VERSION
    except Exception as e:
        logger.warning(f"Could not read the crucible-api version: {e}")
        value = False
    _api_version_cache.update(value=value, at=now)
    return value


register_common_uploader_routes(b30_gc_ec_bp, tool_config=TOOL_CONFIG)


MATERIAL_SPECS = tuple((role, label, f"{role}_sample_mfid") for role, label in SAMPLE_SLOTS)


def _clean(data: dict, key: str) -> str:
    value = data.get(key)
    return value.strip() if isinstance(value, str) else ""


def _gc_instrument_details(instrument: dict) -> dict:
    """The instrument with its Crucible name and control-file port (other_id); both are ""
    if Crucible can't be read, so show the id instead of a missing name."""
    try:
        found = cruc_client.instruments.get(instrument_mfid=instrument_mfid(instrument["mfid"]),
                                            include_owner=False) or {}
    except Exception as e:
        logger.warning(f"Failed looking up GC instrument {instrument['id']}: {e}")
        found = {}
    return {**instrument, "name": str(found.get("instrument_name") or "").strip(),
            "port": str(found.get("other_id") or "").strip()}


def _all_gc_instrument_details() -> list[dict]:
    with ThreadPoolExecutor(max_workers=len(GC_INSTRUMENTS)) as pool:
        return list(pool.map(_gc_instrument_details, GC_INSTRUMENTS))


def _gc_instrument(data: dict, required: bool) -> tuple[dict | None, str | None]:
    """The GC instrument the request names (by id), or the problem with it."""
    chosen = _clean(data, "gc_instrument")
    if not chosen:
        return None, "Select the GC instrument" if required else None
    found = next((i for i in GC_INSTRUMENTS if i["id"] == chosen), None)
    return (found, None) if found else (None, f"Unknown GC instrument '{chosen}'")


def _gc_stream(data: dict) -> tuple[str | None, str | None]:
    stream = _clean(data, "gc_stream") or DEFAULT_GC_STREAM
    if stream not in GC_STREAMS:
        return None, f"gc_stream must be one of: {', '.join(GC_STREAMS)}"
    return stream, None


def _existing_child(anchor_dsid: str | None, filename: str, project_id: str, is_mass_flow: bool,
                    claimed: frozenset[str] | set[str] = frozenset()) -> str | None:
    """The EC (or, with is_mass_flow, the mass flow) dataset next to the anchor dataset (the GC
    dataset, or another reused dataset of the upload) under its GC-EC parent, if it is empty or
    holds a file named filename (an earlier, possibly interrupted, upload). Datasets in claimed
    already belong to another file of this upload."""
    parent = _existing_parent([anchor_dsid], project_id) if anchor_dsid else None
    if not parent:
        return None
    candidates = []
    for child in cruc_client.datasets.list_children(parent, limit=None) or []:
        child_proj = child.get("project_id") or (child.get("project") or {}).get("project_id")
        measurement = child.get("measurement")
        if (child.get("unique_id") in (anchor_dsid, *claimed) or child_proj != project_id
                or measurement in (GC_MEASUREMENT, PARENT_MEASUREMENT)
                or (measurement == MASS_FLOW_MEASUREMENT) != is_mass_flow):
            continue
        names = [f.get("filename") for f in cruc_client.datasets.list_files(child["unique_id"]) or []]
        if filename in names:
            return child["unique_id"]
        if not names:
            candidates.append(child["unique_id"])
    return candidates[0] if candidates else None


def _file_state(dsid: str, filename: str, sha256: str) -> dict:
    """Whether the dataset already holds filename with this content (stored, changed or new),
    and for a held file its newest ingestion request, so an interrupted ingestion is retried."""
    for rec in cruc_client.datasets.list_files(dsid) or []:
        if rec.get("filename") == filename:
            same = (rec.get("sha256_hash") or "").lower() == sha256.lower()
            file_mfid = rec.get("mfid") or rec.get("unique_id")
            return {"state": "stored" if same else "changed", "file_mfid": file_mfid, "etag": rec.get("etag"),
                    "ingestion": _ingestion_summary(_latest_ingestion_requests(dsid).get(file_mfid), rec)}
    return {"state": "new"}


def _gc_dataset_problem(dsid: str, project_id: str) -> str | None:
    """Why dsid can't be updated as this project's GC dataset, or None if it can."""
    if not is_mfid(dsid):
        return "gc_dsid must be a dataset MFID"
    try:
        ds = cruc_client.datasets.get(dsid)
    except Exception:
        return f"GC dataset '{dsid}' was not found"
    ds_proj = ds.get("project_id") or (ds.get("project") or {}).get("project_id")
    if ds_proj != project_id:
        return f"Dataset '{dsid}' belongs to project '{ds_proj}', not '{project_id}'"
    if ds.get("measurement") != GC_MEASUREMENT:
        return f"Dataset '{dsid}' is not a GC dataset"
    return None


@b30_gc_ec_bp.route("/api/prepare-preview", methods=["POST"])
def prepare_preview():
    """Resolve the optional material samples and existing GC/EC/mass flow datasets. Strictly read-only.

    One upload is an optional GC set (one dataset), any number of EC (.mpt) datasets (one per
    file, "ecs") and an optional mass flow (.txt) dataset; it needs a GC set or an EC file. A
    retried upload reuses its datasets, matched by the SHA-256 of the FID log, of each .mpt and of
    the mass flow file.
    """
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    # The preview works without a GC instrument (it then shows no calibration); the upload needs one.
    gc_instrument, problem = _gc_instrument(data, required=False)
    if problem:
        return jsonify({"error": problem}), 400

    # Material samples are optional; the ones given must exist in the selected project.
    resolved_materials = {}
    for key, label, field in MATERIAL_SPECS:
        mfid = _clean(data, field)
        if not mfid:
            continue
        sample, s_err = lookup_sample_in_project(
            project_id=user["selected_project"],
            sample_unique_id=mfid,
        )
        if s_err or not sample:
            return jsonify({
                "error": f"No {label} sample found for MFID '{mfid}' in project '{user['selected_project']}'"
            }), 400
        resolved_materials[key] = {
            "sample_name": sample.get("sample_name", ""),
            "sample_mfid": sample["unique_id"],
        }

    gc_sha256 = _clean(data, "gc_sha256")
    known_gc_dsid = _clean(data, "gc_dsid")
    ec_inputs = _ec_inputs(data)
    if not gc_sha256 and not known_gc_dsid and not ec_inputs:
        return jsonify({"error": "gc_sha256, gc_dsid or an EC file is required"}), 400
    if known_gc_dsid:
        # The set-status check already found this set's GC dataset (an update of a set).
        problem = _gc_dataset_problem(known_gc_dsid, user["selected_project"])
        if problem:
            return jsonify({"error": problem}), 400
    valid_dsids = existing_user_project_dsids(user["orcid"], user["selected_project"])
    gc_dsid, gc_reused = None, False
    if known_gc_dsid:
        gc_dsid, gc_reused = known_gc_dsid, True
    elif gc_sha256:
        gc_dsid, gc_reused = resolve_dsid_for_sha256(gc_sha256, valid_dsids)
    set_name, first_run = _clean(data, "set_name"), _clean(data, "first_run")
    if gc_sha256 and not gc_reused and set_name and first_run:
        # A grown (append-only) log no longer matches by hash; the set's GC dataset is the
        # one with its name and first run, so an update never creates a second GC dataset.
        try:
            existing = next((d for d in _project_gc_datasets(user["selected_project"])
                             if d.get("dataset_name") == set_name and _first_run_of(d) == first_run), None)
        except Exception as e:
            return jsonify({"error": f"Failed checking for this set's GC dataset: {e}"}), 502
        if existing:
            gc_dsid, gc_reused = existing["unique_id"], True

    ecs = [{"dsid": None, "reused_dataset": False, "file": None} for _ in ec_inputs]
    for ec, item in zip(ec_inputs, ecs):
        item["dsid"], item["reused_dataset"] = resolve_dsid_for_sha256(ec["sha256"], valid_dsids)
        if gc_reused and item["reused_dataset"] and gc_dsid == item["dsid"]:
            # A dataset from the earlier combined upload holds both files. GC and EC must be
            # separate datasets, so start both fresh rather than merging them into it.
            gc_dsid, gc_reused = None, False
            item["dsid"], item["reused_dataset"] = None, False
    # Datasets found by hash belong to their file; the fallback below must not hand them out again.
    claimed = {item["dsid"] for item in ecs if item["dsid"]}
    for ec, item in zip(ec_inputs, ecs):
        anchor = gc_dsid if gc_reused else next((i["dsid"] for i in ecs if i["reused_dataset"]), None)
        if not item["reused_dataset"] and anchor and ec["filename"]:
            # An interrupted upload can leave the set's EC dataset without its file, so the hash
            # finds nothing; reuse the EC child of the set's parent instead of adding another.
            try:
                item["dsid"] = _existing_child(anchor, ec["filename"], user["selected_project"],
                                               is_mass_flow=False, claimed=claimed)
            except Exception as e:
                return jsonify({"error": f"Failed checking for this set's EC dataset: {e}"}), 502
            item["reused_dataset"] = bool(item["dsid"])
            if item["dsid"]:
                claimed.add(item["dsid"])
        item["file"] = (_file_state(item["dsid"], ec["filename"], ec["sha256"])
                        if item["reused_dataset"] and ec["filename"] else None)

    mf_sha256, mf_filename = _clean(data, "mf_sha256"), _clean(data, "mf_filename")
    mf_dsid, mf_reused = resolve_dsid_for_sha256(mf_sha256, valid_dsids) if mf_sha256 else (None, False)
    mf_anchor = gc_dsid if gc_reused else next((i["dsid"] for i in ecs if i["reused_dataset"]), None)
    if mf_sha256 and not mf_reused and mf_anchor and mf_filename:
        try:
            mf_dsid = _existing_child(mf_anchor, mf_filename, user["selected_project"], is_mass_flow=True)
        except Exception as e:
            return jsonify({"error": f"Failed checking for this set's mass flow dataset: {e}"}), 502
        mf_reused = bool(mf_dsid)
    mf_file = _file_state(mf_dsid, mf_filename, mf_sha256) if mf_reused and mf_filename else None

    # The outlet flow rate of the analyzed stream picks the calibration made at the closest flow;
    # without one the user chooses (calibration_choices).
    flow_rate = _flow_rate(data.get("flow_rate_sccm"))
    calibration = newer_calibration = None
    choices = []
    if gc_instrument:
        try:
            calibrations = _instrument_calibrations(gc_instrument["mfid"])
            before, newest = _calibration_for(data.get("gc_timestamp"), gc_instrument["mfid"], both=True,
                                              flow_rate=flow_rate, calibrations=calibrations)
            calibration = _calibration_summary(before)
            # Offered only when the newest calibration is a different, later one than the default.
            newer_calibration = _calibration_summary(newest if newest and newest is not before else None)
            if flow_rate is None:
                choices = _calibration_choices(calibrations)
        except Exception as e:
            logger.warning(f"Failed looking up the GC calibration: {e}")
            calibration = newer_calibration = None

    return jsonify({
        "calibration": calibration,
        "newer_calibration": newer_calibration,
        "flow_rate_sccm": flow_rate,
        "calibration_choices": choices,
        "gc": {"dsid": gc_dsid, "reused_dataset": gc_reused} if (gc_sha256 or known_gc_dsid) else None,
        # One entry per EC file, in the order given; "ec" is the first, for single-file callers.
        "ecs": ecs,
        "ec": ecs[0] if ecs else None,
        "mf": {"dsid": mf_dsid, "reused_dataset": mf_reused, "file": mf_file} if mf_sha256 else None,
        "resolved_materials": resolved_materials,
    }), 200


def _ec_inputs(data: dict) -> list[dict]:
    """The EC files of a request: "ecs" ([{sha256, filename}]), or the single ec_sha256/ec_filename."""
    raw = data.get("ecs")
    if raw is None:
        raw = [{"sha256": data.get("ec_sha256"), "filename": data.get("ec_filename")}]
    inputs = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, dict) and _clean(item, "sha256"):
            inputs.append({"sha256": _clean(item, "sha256"), "filename": _clean(item, "filename")})
    return inputs


def _save_dataset(user: dict, payload: dict, prod_instrument_mfid: str = INSTRUMENT_MFID) -> tuple[str, bool]:
    fields = payload.get("dataset_fields") or {}
    return create_or_update_dataset(
        orcid=user["orcid"],
        project_id=user["selected_project"],
        prod_instrument_mfid=prod_instrument_mfid,
        dsid=_clean(payload, "dsid") or None,
        dataset_name=fields.get("dataset_name"),
        measurement=fields.get("measurement"),
        data_type=fields.get("data_type"),
        data_format=fields.get("data_format"),
        session_name=fields.get("session_name"),
        timestamp=fields.get("timestamp"),
        scientific_metadata=payload.get("scientific_metadata") or {},
        keywords=payload.get("keywords") or [],
    )


PARENT_MEASUREMENT = "GC-EC Experiment"
PARENT_DATA_TYPE = "GC-EC Set"
# App-written flag on each EC dataset: true when the run is to be paired with the GC data (the
# page presets it for chronopotentiometry/-amperometry; CV and other techniques default to false).
GC_COUPLED_KEY = "gc_coupled"
# App-written on the GC dataset (and copied to the parent): the GC it came from and the stream it analyzed.
GC_INSTRUMENT_KEY = "gc_instrument_mfid"
GC_INSTRUMENT_NAME_KEY = "gc_instrument_name"
GC_STREAM_KEY = "gc_stream"
# Set-level keys the page sends once as parent_metadata, not on every child.
PARENT_ONLY_KEYS = ("sample_roles", "default_parameters_dataset_mfid", "default_parameters", "comments")
PARENT_GC_GROUP = "GC"


def _link_child(parent_mfid: str, child_mfid: str, relationship_type: str = "is_part_of") -> None:
    """Link a child under the parent, tolerating a link left by an earlier attempt."""
    try:
        cruc_client.datasets.link(parent_mfid, child_mfid, relationship_type=relationship_type)
    except Exception:
        children = cruc_client.datasets.list_children(parent_mfid, limit=None) or []
        if not any(c.get("unique_id") == child_mfid for c in children):
            raise


# GC calibrations of this instrument are datasets with data_type "Calibration" (their
# measurement is "Gas Chromatography", like ordinary runs); measurement "Calibration" is
# accepted too. Each GC dataset is linked to the calibration in force when it was measured:
# the newest calibration whose timestamp is at or before the GC dataset's (first injection)
# timestamp. A calibration records the outlet flow it was made at in its scientific metadata
# (flow_rate_sccm); when the outlet flow of the analyzed stream is known, the calibration with
# the closest flow rate is used instead (the newest among equally close ones).
CALIBRATION_LABEL = "Calibration"
CALIBRATION_METADATA_KEY = "calibration_dataset_mfid"


class CalibrationNotFound(LookupError):
    """The calibration the user chose is not one of the GC instrument's."""


def _is_calibration(ds: dict) -> bool:
    return CALIBRATION_LABEL in (ds.get("data_type"), ds.get("measurement"))


def _calibration_time(ds: dict):
    return parse_ts(ds.get("timestamp") or ds.get("creation_time"))


def _flow_rate(value) -> float | None:
    """A flow rate in sccm from a number or numeric text; None for anything else ("n/a", "", 0, negative)."""
    if isinstance(value, bool):
        return None
    try:
        rate = float(value)
    except (TypeError, ValueError):
        return None
    return rate if math.isfinite(rate) and rate > 0 else None


def _calibration_flow_rate(ds: dict) -> float | None:
    return _flow_rate((ds.get("scientific_metadata") or {}).get("flow_rate_sccm"))


def _instrument_calibrations(prod_instrument_mfid: str) -> list[dict]:
    """Every calibration of that GC instrument, with its scientific metadata (the flow rate).

    Listings come back without metadata, so each calibration is fetched. One that cannot be
    fetched stays in, without a flow rate."""
    inst = instrument_mfid(prod_instrument_mfid)
    found: dict[str, dict] = {}
    for label_field in ("data_type", "measurement"):
        for ds in cruc_client.datasets.list(instrument_mfid=inst, limit=None, **{label_field: CALIBRATION_LABEL}) or []:
            if ds.get("unique_id") and _is_calibration(ds):
                found[ds["unique_id"]] = ds
    def with_metadata(ds: dict) -> dict:
        try:
            return cruc_client.datasets.get(ds["unique_id"], include_metadata=True) or ds
        except Exception as e:
            logger.warning(f"Failed reading calibration '{ds['unique_id']}': {e}")
            return ds

    if not found:
        return []
    with ThreadPoolExecutor(max_workers=min(8, len(found))) as pool:
        return list(pool.map(with_metadata, found.values()))


def _best_calibration(calibrations: list[dict], flow_rate: float | None) -> dict | None:
    """The newest of the calibrations, or with a flow rate the one calibrated closest to it.

    Calibrations without a recorded flow rate only count when none has one."""
    rated = [ds for ds in calibrations if _calibration_flow_rate(ds) is not None]
    if flow_rate is None or not rated:
        return max(calibrations, key=_calibration_time, default=None)
    return max(rated, key=lambda ds: (-abs(_calibration_flow_rate(ds) - flow_rate), _calibration_time(ds)))


def _calibration_for(gc_timestamp, prod_instrument_mfid: str, both: bool = False, newest: bool = False,
                     flow_rate: float | None = None, chosen: str | None = None,
                     calibrations: list[dict] | None = None):
    """The calibration of that GC instrument in force at gc_timestamp, or None.

    both=True returns (in force, newest of the instrument or None) for offering a later one;
    newest=True returns the instrument's newest calibration, even if after gc_timestamp.
    flow_rate (sccm) picks the calibration made at the closest flow rate instead of the newest
    one, among the same candidates. chosen is the unique_id of a calibration of the
    instrument the user picked; it wins over everything else (CalibrationNotFound if it is none).
    calibrations are the instrument's, when already fetched (_instrument_calibrations).

    Calibrations can be uploaded late, so they are ordered by their own timestamp (the
    calibration time), not by upload order; the API cannot sort by timestamp.
    """
    if calibrations is None and (chosen or parse_ts(gc_timestamp) != parse_ts(None)):
        calibrations = _instrument_calibrations(prod_instrument_mfid)
    if chosen:
        for ds in calibrations:
            if ds["unique_id"] == chosen:
                return (ds, None) if both else ds
        raise CalibrationNotFound(f"{chosen} is not a calibration of this GC instrument")
    measured = parse_ts(gc_timestamp)
    if measured == parse_ts(None):
        return (None, None) if both else None
    best = _best_calibration([ds for ds in calibrations if _calibration_time(ds) <= measured], flow_rate)
    latest = _best_calibration(calibrations, flow_rate)
    if both:
        return best, latest
    return latest if newest else best


def _calibration_summary(ds: dict | None) -> dict | None:
    if not ds:
        return None
    return {
        "dataset_mfid": ds["unique_id"],
        "dataset_name": ds.get("dataset_name"),
        "timestamp": ds.get("timestamp") or ds.get("creation_time"),
        "flow_rate_sccm": _calibration_flow_rate(ds),
        "hub_url": hub_dataset_url(ds["unique_id"]),
    }


def _calibration_choices(calibrations: list[dict]) -> list[dict]:
    """An instrument's calibrations, newest first, for the user to choose from."""
    return [_calibration_summary(ds) for ds in sorted(calibrations, key=_calibration_time, reverse=True)]


def _existing_parent(child_mfids: list[str], project_id: str) -> str | None:
    """The GC-EC parent of a reused child, so a retry does not create a second parent."""
    for child in child_mfids:
        try:
            parents = cruc_client.datasets.list_parents(child, limit=None) or []
        except Exception as e:
            logger.warning(f"Failed listing parents of dataset '{child}': {e}")
            continue
        for parent in parents:
            parent_proj = parent.get("project_id") or (parent.get("project") or {}).get("project_id")
            if parent.get("measurement") == PARENT_MEASUREMENT and parent_proj == project_id:
                return parent["unique_id"]
    return None


def _parent_payload(gc: dict | None, ecs: list[dict], mf: dict | None, dsid: str | None,
                    parent_meta: dict | None = None) -> dict:
    """The parent takes its name and time from the GC dataset, or, for an upload without GC files,
    from the first EC dataset. Its set-level metadata (PARENT_ONLY_KEYS) is the page's
    parent_metadata; a key it lacks falls back to the lead dataset's own.

    The default parameters' sections (cell, anode, ...) sit directly in the metadata, and its GC
    setup is one "GC" group with the GC set's own summary and the instrument and stream."""
    lead = gc or ecs[0]
    lead_fields = lead.get("dataset_fields") or {}
    lead_meta = lead.get("scientific_metadata") or {}
    given = {k: (parent_meta[k] if parent_meta and k in parent_meta else lead_meta[k])
             for k in PARENT_ONLY_KEYS if (parent_meta and k in parent_meta) or k in lead_meta}
    default_parameters = given.pop("default_parameters", None)
    meta = dict(given)
    gc_group = {}
    if isinstance(lead_meta.get("gc_set"), dict):
        gc_group.update(lead_meta["gc_set"])
    for key, name in ((GC_STREAM_KEY, "stream"), (GC_INSTRUMENT_KEY, "instrument_mfid"),
                      (GC_INSTRUMENT_NAME_KEY, "instrument_name")):
        if key in lead_meta:
            gc_group[name] = lead_meta[key]
    if isinstance(default_parameters, dict):
        for key, value in default_parameters.items():
            if key == PARENT_GC_GROUP and isinstance(value, dict):
                gc_group.update(value)
            else:
                meta.setdefault(key, value)
    if gc_group:
        meta[PARENT_GC_GROUP] = gc_group

    def names(payloads):
        return [(p.get("dataset_fields") or {}).get("dataset_name") for p in payloads]

    meta["children"] = {}
    if gc:
        meta["children"]["gc"] = names([gc])[0]
    if ecs:
        meta["children"]["ec"] = names(ecs)
        # The EC datasets to pair with the GC data; each also carries gc_coupled itself.
        meta["children"]["gc_coupled_ec"] = names(
            [e for e in ecs if (e.get("scientific_metadata") or {}).get(GC_COUPLED_KEY)])
    if mf:
        meta["children"]["mass_flow"] = names([mf])[0]
    keywords = list(dict.fromkeys(k for p in (gc, *ecs, mf) if p for k in p.get("keywords") or []))
    return {
        "dsid": dsid,
        "dataset_fields": {
            "dataset_name": lead_fields.get("dataset_name"),
            "measurement": PARENT_MEASUREMENT,
            "data_type": PARENT_DATA_TYPE,
            "timestamp": lead_fields.get("timestamp"),
        },
        "scientific_metadata": meta,
        "keywords": keywords,
    }


@b30_gc_ec_bp.route("/api/confirm-upload", methods=["POST"])
def confirm_upload():
    """Create or update one upload: a GC-EC parent with an optional GC child, EC children (one per file) and an optional mass flow child.

    The parent holds no files; the GC set's files go to the GC child, the .mpt to the EC child
    and the mass flow .txt to the mass flow child. Every dataset is linked to every sample of
    the upload (SAMPLE_SLOTS).
    """
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    gc = data.get("gc")
    mf = data.get("mf")
    parent_meta = data.get("parent_metadata")
    if parent_meta is not None and not isinstance(parent_meta, dict):
        return jsonify({"error": "parent_metadata must be an object"}), 400
    # "ecs" is a list of EC dataset payloads; a single "ec" object is accepted as a list of one.
    ecs = data.get("ecs")
    if ecs is None:
        ecs = [data["ec"]] if data.get("ec") is not None else []
    if gc is not None and not isinstance(gc, dict):
        return jsonify({"error": "gc must be an object"}), 400
    if not isinstance(ecs, list) or not all(isinstance(e, dict) for e in ecs):
        return jsonify({"error": "ecs must be a list of objects"}), 400
    if mf is not None and not isinstance(mf, dict):
        return jsonify({"error": "mf must be an object"}), 400
    if gc is None and not ecs:
        return jsonify({"error": "gc or at least one EC file is required"}), 400
    # A GC set needs the GC it was measured on; that decides the dataset's instrument and calibration.
    gc_instrument, problem = _gc_instrument(data, required=gc is not None)
    gc_stream, stream_problem = _gc_stream(data)
    if problem or stream_problem:
        return jsonify({"error": problem or stream_problem}), 400

    sample_ids = [_clean(data, field) for _, _, field in MATERIAL_SPECS]
    sample_ids = list(dict.fromkeys(s for s in sample_ids if s))
    try:
        for mfid in sample_ids:
            verify_sample_in_project(mfid, user["selected_project"])
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except LookupError as e:
        return jsonify({"error": str(e)}), 404

    # The calibration is looked up here from the GC dataset's timestamp and the outlet flow rate;
    # the browser only says which of the instrument's calibrations the user chose, if any.
    gc_timestamp = ((gc or {}).get("dataset_fields") or {}).get("timestamp")
    calibration = None
    no_calibration = bool(data.get("no_calibration"))
    if gc:
        try:
            # The user can choose the instrument's newest calibration over the one in force at the
            # run, or (when no outlet flow rate is known) any calibration of the instrument or none.
            calibration = None if no_calibration else _calibration_for(
                gc_timestamp, gc_instrument["mfid"], newest=bool(data.get("use_newest_calibration")),
                flow_rate=_flow_rate(data.get("flow_rate_sccm")), chosen=_clean(data, "calibration_mfid") or None)
        except CalibrationNotFound as e:
            return jsonify({"error": str(e)}), 400
        except Exception as e:
            logger.warning(f"Failed looking up the GC calibration: {e}")
        gc_meta = {**(gc.get("scientific_metadata") or {}), GC_STREAM_KEY: gc_stream}
        try:
            gc_meta[GC_INSTRUMENT_KEY] = instrument_mfid(gc_instrument["mfid"])
        except Exception as e:
            return jsonify({"error": f"Could not resolve the GC instrument: {e}"}), 502
        gc_instrument = _gc_instrument_details(gc_instrument)
        if gc_instrument["name"]:
            gc_meta[GC_INSTRUMENT_NAME_KEY] = gc_instrument["name"]
        if calibration:
            gc_meta[CALIBRATION_METADATA_KEY] = calibration["unique_id"]
        gc = {**gc, "scientific_metadata": gc_meta}

    def save_child(payload, prod_instrument_mfid=INSTRUMENT_MFID):
        dsid, reused = _save_dataset(user, payload, prod_instrument_mfid)
        return {
            "dataset_mfid": dsid,
            "reused": reused,
            "hub_url": hub_dataset_url(dsid),
            # A retry skips files that an earlier attempt already stored.
            "existing_filenames": list_existing_dataset_filenames(dsid) if reused else [],
        }

    results = {}
    ec_results = []
    try:
        if gc:
            results["gc"] = save_child(gc, gc_instrument["mfid"])
        ec_results = [save_child(payload) for payload in ecs]
        if mf:
            results["mf"] = save_child(mf)
        children = [*results.values(), *ec_results]
        reused_children = [r["dataset_mfid"] for r in children if r["reused"]]
        parent_dsid = _existing_parent(reused_children, user["selected_project"]) if reused_children else None
        parent_mfid, parent_reused = _save_dataset(user, _parent_payload(gc, ecs, mf, parent_dsid, parent_meta))
        results["parent"] = {"dataset_mfid": parent_mfid, "reused": parent_reused, "hub_url": hub_dataset_url(parent_mfid)}
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except Exception as e:
        return jsonify({"error": f"Failed saving dataset: {e}", "datasets": {**results, "ecs": ec_results}}), 500

    for result in [*results.values(), *ec_results]:
        for mfid in sample_ids:
            try:
                cruc_client.datasets.link_sample(dataset_mfid=result["dataset_mfid"], sample_mfid=mfid)
            except Exception as e:
                return jsonify({"error": f"Failed linking sample {mfid}: {e}", "datasets": {**results, "ecs": ec_results}}), 500

    to_link = [(label, r) for label, r in (("GC", results.get("gc")), ("mass flow", results.get("mf"))) if r]
    to_link += [("EC", r) for r in ec_results]
    for label, result in to_link:
        try:
            _link_child(parent_mfid, result["dataset_mfid"])
        except Exception as e:
            return jsonify({"error": f"Failed linking the {label} dataset to its parent: {e}",
                            "datasets": {**results, "ecs": ec_results}}), 500

    # A missing calibration link must not fail the upload: the calibration can sit in a
    # project where the link needs rights the app's key lacks. It is reported instead.
    calibration_warning = None
    if calibration:
        try:
            _link_child(calibration["unique_id"], results["gc"]["dataset_mfid"], relationship_type="is_derived_from")
        except Exception as e:
            calibration_warning = f"Could not link the GC dataset to calibration {calibration['unique_id']}: {e}"
            logger.warning(calibration_warning)
    elif gc_timestamp and not no_calibration:
        calibration_warning = f"No calibration of {gc_instrument['name'] or gc_instrument['id']} was found from before this run."

    return jsonify({
        "ok": True,
        "parent": results["parent"],
        "gc": results.get("gc"),
        "ecs": ec_results,
        # The first EC dataset, for single-file callers.
        "ec": ec_results[0] if ec_results else None,
        "mf": results.get("mf"),
        "calibration": _calibration_summary(calibration),
        "calibration_warning": calibration_warning,
    }), 200


GC_MEASUREMENT = "Gas Chromatography"
MAX_STATUS_SETS = 200
MAX_STATUS_FILES = 5000
SHA256_LEN = 64


def _parse_status_sets(raw_sets) -> tuple[list[dict] | None, str | None]:
    if not isinstance(raw_sets, list) or not raw_sets:
        return None, "sets must be a non-empty list"
    if len(raw_sets) > MAX_STATUS_SETS:
        return None, f"at most {MAX_STATUS_SETS} sets per request"
    parsed, total_files = [], 0
    for i, raw in enumerate(raw_sets):
        if not isinstance(raw, dict) or not isinstance(raw.get("name"), str) or not raw["name"].strip():
            return None, f"sets[{i}].name is required"
        files = raw.get("files")
        if not isinstance(files, list):
            return None, f"sets[{i}].files must be a list"
        total_files += len(files)
        if total_files > MAX_STATUS_FILES:
            return None, f"at most {MAX_STATUS_FILES} files per request"
        clean_files = []
        for j, f in enumerate(files):
            name = f.get("name") if isinstance(f, dict) else None
            sha = f.get("sha256") if isinstance(f, dict) else None
            if not isinstance(name, str) or not name or not isinstance(sha, str) or len(sha) != SHA256_LEN:
                return None, f"sets[{i}].files[{j}] needs a name and a sha256"
            clean_files.append({"name": name, "sha256": sha.lower()})
        fid_log = raw.get("fid_log") if isinstance(raw.get("fid_log"), str) else ""
        gc_dsid = raw.get("gc_dsid") if isinstance(raw.get("gc_dsid"), str) else ""
        first_run = raw.get("first_run") if isinstance(raw.get("first_run"), str) else ""
        parsed.append({"name": raw["name"].strip(), "fid_log": fid_log, "gc_dsid": gc_dsid.strip(),
                       "first_run": first_run.strip(), "files": clean_files})
    return parsed, None


def _first_run_of(ds: dict) -> str | None:
    gc_set = (ds.get("scientific_metadata") or {}).get("gc_set")
    return gc_set.get("first_run") if isinstance(gc_set, dict) else None


def _project_gc_datasets(project_id: str) -> list[dict]:
    """The GC datasets of the project from any of the tool's GC instruments, newest first."""
    # Staging can map several of them to one instrument; each is listed once.
    instruments = dict.fromkeys(instrument_mfid(m) for m in (INSTRUMENT_MFID, *(i["mfid"] for i in GC_INSTRUMENTS)))
    datasets = []
    for inst in instruments:
        datasets += cruc_client.datasets.list(
            project_id=project_id, instrument_mfid=inst,
            measurement=GC_MEASUREMENT, include_metadata=True, limit=None,
        ) or []
    gc = []
    for ds in datasets:
        ds_proj = ds.get("project_id") or (ds.get("project") or {}).get("project_id")
        # Calibrations share the GC measurement but are never a GC set.
        if (ds.get("measurement") == GC_MEASUREMENT and ds_proj == project_id and ds.get("unique_id")
                and not _is_calibration(ds)):
            gc.append(ds)
    return sorted(gc, key=lambda d: str(d.get("modification_time") or d.get("timestamp") or ""), reverse=True)


MAX_INGESTION_PAGES = 20
INGESTION_PAGE_SIZE = 1000


def _latest_ingestion_requests(dsid: str) -> dict[str, dict]:
    """The newest ingestion request of each file of the dataset, by file MFID."""
    latest: dict[str, dict] = {}
    for page in range(MAX_INGESTION_PAGES):
        items = crucible_api.list_ingestion_requests(
            dsid, limit=INGESTION_PAGE_SIZE, offset=page * INGESTION_PAGE_SIZE,
        ).get("items") or []
        for req in items:
            fid = req.get("file_mfid")
            if not fid:
                continue
            best = latest.get(fid)
            if best is None or (req.get("id") or 0) > (best.get("id") or 0):
                latest[fid] = req
        if len(items) < INGESTION_PAGE_SIZE:
            break
    return latest


def _ingestion_summary(req: dict | None, file_record: dict) -> dict | None:
    """The file's newest ingestion request, and whether it covered the current content.

    A request records the file's storage path when it was made; replacing the file moves
    its content to a new path, so a request with another path ingested an older version.
    """
    if not req:
        return None
    current_path = file_record.get("storage_path")
    requested_path = req.get("file_to_upload")
    return {
        "request_id": req.get("id"),
        "status": req.get("status"),
        "ingestion_class": req.get("ingestion_class"),
        "time_created": req.get("time_created"),
        "current": not (current_path and requested_path and current_path != requested_path),
    }


@b30_gc_ec_bp.route("/api/set-status", methods=["POST"])
def set_status():
    """Which GC sets of a folder are already in Crucible. Strictly read-only.

    A set's GC dataset is the given gc_dsid (right after an upload, whose dataset name the
    user may have edited), else a dataset with its name among this instrument's GC datasets in
    the selected project that holds the same log (same first run), else the dataset holding its
    FID log's exact content (SHA-256). Each file of the set is then
    "stored" (same name and content), "changed" (same name, different content) or "new".
    A set is "uploaded" when every file is stored, "changed" when its dataset exists but
    some files differ or are missing, and "new" when it has no dataset yet.
    """
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    sets, problem = _parse_status_sets(data.get("sets"))
    if problem:
        return jsonify({"error": problem}), 400
    project_id = user["selected_project"]
    try:
        gc_datasets = _project_gc_datasets(project_id)
    except Exception as e:
        return jsonify({"error": f"Failed listing GC datasets: {e}"}), 502
    by_name: dict[str, list[dict]] = {}
    for ds in gc_datasets:
        by_name.setdefault(ds.get("dataset_name") or "", []).append(ds)
    gc_ids = {ds["unique_id"] for ds in gc_datasets}

    results = []
    for s in sets:
        ds = next((d for d in gc_datasets if d["unique_id"] == s["gc_dsid"]), None) if s["gc_dsid"] else None
        # Log names can be generic ("GC_FID.LOG" gives set "GC"), so a dataset with the same
        # name is only this set if it holds the same (append-only) log: same first run.
        ds = ds or next((d for d in by_name.get(s["name"], [])
                         if s["first_run"] and _first_run_of(d) == s["first_run"]), None)
        fid_sha = next((f["sha256"] for f in s["files"] if f["name"] == s["fid_log"]), None)
        if ds is None and fid_sha and gc_ids:
            dsid, found = resolve_dsid_for_sha256(fid_sha, gc_ids)
            ds = next((d for d in gc_datasets if d["unique_id"] == dsid), None) if found else None
        if ds is None:
            results.append({"name": s["name"], "status": "new", "files": {f["name"]: {"state": "new"} for f in s["files"]}})
            continue

        dsid = ds["unique_id"]
        try:
            stored_files = cruc_client.datasets.list_files(dsid) or []
        except Exception as e:
            return jsonify({"error": f"Failed listing files of dataset '{dsid}': {e}"}), 502
        stored = {}
        for rec in stored_files:
            name = rec.get("filename") if isinstance(rec, dict) else None
            if isinstance(name, str):
                stored[name] = rec
        try:
            latest = _latest_ingestion_requests(dsid)
        except Exception as e:
            return jsonify({"error": f"Failed listing ingestion requests of dataset '{dsid}': {e}"}), 502
        files = {}
        for f in s["files"]:
            rec = stored.get(f["name"])
            if rec is None:
                files[f["name"]] = {"state": "new"}
                continue
            same = (rec.get("sha256_hash") or "").lower() == f["sha256"]
            file_mfid = rec.get("mfid") or rec.get("unique_id")
            files[f["name"]] = {
                "state": "stored" if same else "changed",
                "file_mfid": file_mfid,
                "etag": rec.get("etag"),
                "ingestion": _ingestion_summary(latest.get(file_mfid), rec),
            }
        complete = all(entry["state"] == "stored" for entry in files.values())
        results.append({
            "name": s["name"],
            "status": "uploaded" if complete else "changed",
            "gc_dsid": dsid,
            "gc_dataset_name": ds.get("dataset_name"),
            "hub_url": hub_dataset_url(dsid),
            "parent_dsid": _existing_parent([dsid], project_id),
            "files": files,
        })
    return jsonify({"sets": results}), 200


# ========== Default parameters ==========
# A "default parameters" dataset holds an experiment's usual setup (cell, electrodes, GC, linked
# samples). Loading one fills the upload's sample slots; the upload records its MFID. Sections map
# to scientific_metadata[section][field] ("" = top level). "sample" fields hold a sample MFID and
# name the upload slot they fill. A field with "entry" sets a choice of the Entry tab (the GC, the
# mass flow device purposes) instead of an editable parameter: it is not shown in the preview or
# saved as default_parameters. In a section with "unique", no two fields may hold the same value.
# Fields follow the first GC-EC design; scientists will review them.
DEFAULT_DATASET_MEASUREMENT = "GC-EC default parameters"
_ELECTRODE_TYPES = ["GDE", "thin film", "patterned film", "nanoparticle", "foil", "mesh", "RDE", "RRDE",
                    "pellet", "single crystal", "MEA", "flow field plate"]
_FEED_GASES = ["n/a", "CO2", "N2", "H2", "Ar", "O2", "Air"]


def _electrode_fields(slot_electrode, slot_electrolyte):
    return [
        {"key": "sample_mfid", "label": f"{slot_electrode.title()} MFID", "type": "sample", "slot": slot_electrode},
        {"key": "type", "label": "Electrode Type", "type": "select", "options": _ELECTRODE_TYPES},
        {"key": "geometric_surface_area_cm2", "label": "Geometric Surface Area (cm²)", "type": "text", "placeholder": "e.g. 4"},
        {"key": "gasket_material", "label": "Gasket Material", "type": "text", "placeholder": "e.g. silicone, PTFE, Viton"},
        {"key": "gasket_thickness_um", "label": "Gasket Thickness (µm)", "type": "text", "placeholder": "e.g. 500"},
        {"key": "feed_gas", "label": "Feed Gas", "type": "select", "options": _FEED_GASES},
        {"key": "feed_gas_flow_rate_sccm", "label": "Feed Gas Flow Rate (sccm)", "type": "text", "placeholder": "e.g. 5, n/a"},
        {"key": "outlet_gas_flow_rate_sccm", "label": "Outlet Gas Flow Rate (sccm)", "type": "text", "placeholder": "e.g. 4.5, n/a"},
        {"key": "electrolyte_mfid", "label": "Electrolyte MFID", "type": "sample", "slot": slot_electrolyte},
        {"key": "electrolyte_volume_ml", "label": "Electrolyte Volume (mL)", "type": "text", "placeholder": "e.g. 100"},
    ]


# A field with "requires" is only shown (and saved) while that field of its section has that value.
_THREE_ELECTRODE = {"field": "configuration", "value": "three-electrode"}

DEFAULT_DATASET_SECTIONS = [
    {"key": "cell", "label": "Cell", "fields": [
        {"key": "sample_mfid", "label": "Cell Design MFID", "type": "sample", "slot": "cell_design"},
        {"key": "type", "label": "Cell Type", "type": "select",
         "options": ["flow cell", "microfluidic flow cell", "H cell", "beaker cell", "GDE cell", "MEA cell",
                     "zero gap cell", "coin cell", "scanning droplet cell", "custom cell"]},
        {"key": "manufacturer", "label": "Manufacturer", "type": "text", "placeholder": "e.g. home-made, Scribner"},
        {"key": "temperature_C", "label": "Temperature (°C)", "type": "text", "placeholder": "e.g. 25"},
        {"key": "torque", "label": "Torque", "type": "text", "placeholder": "e.g. 0.1"},
        {"key": "torque_unit", "label": "Torque Unit", "type": "select", "options": ["N m", "lbf in", "lbf ft"]},
    ]},
    # The reference electrode and iR compensation only exist in a three-electrode setup.
    {"key": "electrode_configuration", "label": "Electrode Configuration", "fields": [
        {"key": "configuration", "label": "Configuration", "type": "select",
         "options": ["two-electrode", "three-electrode"]},
        {"key": "ir_compensation_ohm", "label": "iR Compensation (Ω)", "type": "text", "placeholder": "e.g. 5.2, n/a",
         "requires": _THREE_ELECTRODE},
        {"key": "reference_electrode_mfid", "label": "Reference Electrode MFID", "type": "sample",
         "slot": "reference_electrode", "requires": _THREE_ELECTRODE},
        {"key": "reference_electrode_potential_V_vs_SHE", "label": "Potential (V vs SHE)", "type": "text",
         "placeholder": "e.g. 0.197", "requires": _THREE_ELECTRODE},
    ]},
    {"key": "GC", "label": "GC Setup", "fields": [
        {"key": "instrument", "label": "GC Instrument", "type": "select", "entry": True,
         "options": [i["id"] for i in GC_INSTRUMENTS], "option_labels": {}},
        {"key": "stream", "label": "Stream Analyzed by the GC", "type": "select", "entry": True,
         "options": list(GC_STREAMS)},
        {"key": "carrier_gas_1", "label": "Carrier Gas 1", "type": "select", "options": ["Ar", "N2", "He"]},
        {"key": "carrier_gas_2", "label": "Carrier Gas 2", "type": "select", "options": ["n/a", "Ar", "N2", "He"]},
        {"key": "sample_loop_volume_uL", "label": "Sample Loop Volume (µL)", "type": "text", "placeholder": "e.g. 1000"},
    ]},
    # The mass flow device (its ID in the mass flow file) serving each purpose; a device has one
    # purpose. The page lists the devices and lets the user pick each one's purpose ("layout"), but
    # the dataset stores purpose -> device.
    {"key": "mass_flow", "label": "Mass Flow Devices", "unique": True, "layout": "devices", "fields": [
        {"key": role, "label": f"{label} Device", "type": "text", "entry": True}
        for role, label in MASS_FLOW_PURPOSES
    ]},
    {"key": "membrane", "label": "Membrane", "fields": [
        {"key": "sample_mfid", "label": "Membrane MFID", "type": "sample", "slot": "membrane"},
    ]},
    {"key": "anode", "label": "Anode", "fields": _electrode_fields("anode", "anolyte")},
    {"key": "cathode", "label": "Cathode", "fields": _electrode_fields("cathode", "catholyte")},
]
_MAX_TEXT = 2000


def _default_dataset_sections_for_page(instruments: list[dict]) -> list[dict]:
    """The sections with the GC instrument names Crucible gives (the id where it has none)."""
    sections = copy.deepcopy(DEFAULT_DATASET_SECTIONS)
    labels = {i["id"]: i["name"] or i["id"] for i in instruments}
    for field in (f for section in sections for f in section["fields"]):
        if "option_labels" in field:
            field["option_labels"] = labels
    return sections


def _current_default_layout(metadata: dict) -> dict:
    """Metadata of a default-parameters dataset in today's layout. Earlier datasets kept
    electrode_configuration and ir_compensation_ohm at the top level and the reference electrode
    in its own group; they are regrouped under electrode_configuration."""
    old = metadata.get("electrode_configuration")
    if not (isinstance(old, str) or "ir_compensation_ohm" in metadata
            or isinstance(metadata.get("reference_electrode"), dict)):
        return metadata
    metadata = dict(metadata)
    group = dict(metadata.pop("electrode_configuration")) if isinstance(old, dict) else {}
    if isinstance(old, str):
        group["configuration"] = old
    if "ir_compensation_ohm" in metadata:
        group["ir_compensation_ohm"] = metadata.pop("ir_compensation_ohm")
    reference = metadata.pop("reference_electrode", None)
    if isinstance(reference, dict):
        if "sample_mfid" in reference:
            group["reference_electrode_mfid"] = reference["sample_mfid"]
        if "potential_V_vs_SHE" in reference:
            group["reference_electrode_potential_V_vs_SHE"] = reference["potential_V_vs_SHE"]
    metadata["electrode_configuration"] = group
    return metadata


def _default_dataset_slots(metadata: dict) -> dict:
    """Sample MFIDs a default-parameters dataset names, by upload slot."""
    metadata = _current_default_layout(metadata)
    slots = {}
    for section in DEFAULT_DATASET_SECTIONS:
        values = metadata.get(section["key"]) if section["key"] else metadata
        if not isinstance(values, dict):
            continue
        for field in section["fields"]:
            value = values.get(field["key"])
            if field["type"] == "sample" and isinstance(value, str) and value.strip():
                slots[field["slot"]] = value.strip()
    return slots


def _default_dataset_parameters(metadata: dict) -> dict:
    """The editable values of a default-parameters dataset (neither samples nor Entry tab choices),
    shaped like its metadata."""
    metadata = _current_default_layout(metadata)
    params = {}
    for section in DEFAULT_DATASET_SECTIONS:
        values = metadata.get(section["key"]) if section["key"] else metadata
        if not isinstance(values, dict):
            continue
        found = {f["key"]: values[f["key"]].strip() for f in section["fields"]
                 if f["type"] != "sample" and not f.get("entry")
                 and isinstance(values.get(f["key"]), str) and values[f["key"]].strip()}
        if section["key"]:
            if found:
                params[section["key"]] = found
        else:
            params.update(found)
    return params


def _default_dataset_values(metadata: dict) -> dict:
    """Every field value of a default-parameters dataset, samples included, shaped like the form's
    {section: {field: value}}, for loading the dataset back into the Default Dataset tab."""
    metadata = _current_default_layout(metadata)
    values = {}
    for section in DEFAULT_DATASET_SECTIONS:
        given = metadata.get(section["key"]) if section["key"] else metadata
        if not isinstance(given, dict):
            continue
        found = {f["key"]: given[f["key"]].strip() for f in section["fields"]
                 if isinstance(given.get(f["key"]), str) and given[f["key"]].strip()}
        if section["key"]:
            if found:
                values[section["key"]] = found
        else:
            values.update(found)
    return values


def _default_dataset_metadata(raw: dict, project_id: str) -> tuple[dict | None, list[str], str | None]:
    """Validated metadata from the form's {section: {field: value}}, and the samples it names."""
    if not isinstance(raw, dict):
        return None, [], "scientific_metadata must be an object"
    metadata, samples = {}, []
    for section in DEFAULT_DATASET_SECTIONS:
        given = raw.get(section["key"]) if section["key"] else raw
        given = given if isinstance(given, dict) else {}
        values = {}
        for field in section["fields"]:
            # A field hidden by its condition (e.g. the reference electrode of a two-electrode
            # setup) is not saved, whatever the request holds.
            requires = field.get("requires")
            if requires and str(given.get(requires["field"]) or "").strip() != requires["value"]:
                continue
            value = given.get(field["key"])
            value = value.strip() if isinstance(value, str) else value
            if value in (None, ""):
                continue
            label = f"{section['label']}: {field['label']}"
            if not isinstance(value, str):
                return None, [], f"{label} must be text"
            if field["type"] == "select" and value not in field["options"]:
                return None, [], f"{label} must be one of: {', '.join(field['options'])}"
            if field["type"] == "sample":
                try:
                    verify_sample_in_project(value, project_id)
                except (CrossProjectError, LookupError) as e:
                    return None, [], f"{label}: {e}"
                samples.append(value)
            values[field["key"]] = value[:_MAX_TEXT]
        if section.get("unique"):
            held = [values[f["key"]] for f in section["fields"] if f.get("entry") and f["key"] in values]
            repeated = sorted({v for v in held if held.count(v) > 1})
            if repeated:
                return None, [], f"{section['label']}: {', '.join(repeated)} given more than once"
        if section["key"]:
            if values:
                metadata[section["key"]] = values
        else:
            metadata.update(values)
    return metadata, list(dict.fromkeys(samples)), None


@b30_gc_ec_bp.route("/api/check-gc-instrument", methods=["POST"])
def check_gc_instrument():
    """Compare the channel 1 port of a GC control file with the other ID of the selected GC.

    Advisory only: any lookup problem answers "unknown" rather than an error."""
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    selected, problem = _gc_instrument(data, required=True)
    port = _clean(data, "port")
    if problem or not port:
        return jsonify({"error": problem or "port is required"}), 400
    selected = _gc_instrument_details(selected)
    expected = selected["port"]
    if not expected:
        return jsonify({"status": "unknown", "port": port})
    if expected == port:
        return jsonify({"status": "match", "port": port})
    return jsonify({
        "status": "mismatch", "port": port, "expected_port": expected,
        "instrument_name": selected["name"] or selected["id"],
        "suggested": [d["name"] or d["id"] for d in _all_gc_instrument_details() if d["port"] == port],
    })


@b30_gc_ec_bp.route("/api/default-datasets", methods=["POST"])
def create_default_dataset():
    """Create a default-parameters dataset and link the samples it names."""
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    name = _clean(data, "dataset_name")
    if not name:
        return jsonify({"error": "dataset_name is required"}), 400
    metadata, samples, problem = _default_dataset_metadata(data.get("scientific_metadata") or {}, user["selected_project"])
    if problem:
        return jsonify({"error": problem}), 400
    try:
        created = cruc_client.datasets.create(
            Dataset(
                dataset_name=name,
                measurement=DEFAULT_DATASET_MEASUREMENT,
                owner=user["orcid"],
                project_id=user["selected_project"],
                instrument_mfid=instrument_mfid(INSTRUMENT_MFID),
            ),
            scientific_metadata=metadata,
        )
    except Exception as e:
        return jsonify({"error": f"Failed creating the default-parameters dataset: {e}"}), 500
    dsid = created.get("dataset_mfid") or (created.get("created_record") or {}).get("unique_id")
    failed = []
    for sample_id in samples:
        try:
            cruc_client.datasets.link_sample(dataset_mfid=dsid, sample_mfid=sample_id)
        except Exception as e:
            failed.append(f"{sample_id}: {e}")
    if failed:
        return jsonify({"error": f"Dataset {dsid} was created, but linking these samples failed: {'; '.join(failed)}",
                        "dataset_mfid": dsid}), 500
    return jsonify({"dataset_mfid": dsid, "dataset_name": name, "hub_url": hub_dataset_url(dsid)}), 201


def _own_default_dataset(dsid: str, user: dict):
    """The default-parameters dataset of the selected project, or (None, error response)."""
    if not is_mfid(dsid):
        return None, (jsonify({"error": "A valid dataset MFID is required"}), 400)
    try:
        ds = cruc_client.datasets.get(dsid, include_metadata=True)
    except Exception:
        return None, (jsonify({"error": f"Dataset '{dsid}' was not found"}), 404)
    ds_proj = ds.get("project_id") or (ds.get("project") or {}).get("project_id")
    if ds_proj != user["selected_project"]:
        return None, (jsonify({"error": f"Dataset '{dsid}' belongs to project '{ds_proj}', not '{user['selected_project']}'"}), 403)
    if ds.get("measurement") != DEFAULT_DATASET_MEASUREMENT:
        return None, (jsonify({"error": f"Dataset '{dsid}' is not a GC-EC default-parameters dataset"}), 400)
    return ds, None


@b30_gc_ec_bp.route("/api/default-dataset", methods=["POST"])
def lookup_default_dataset():
    """A default-parameters dataset of the selected project, and the sample slots it fills."""
    user, err = require_logged_in_user()
    if err:
        return err
    dsid = _clean(request.get_json(silent=True) or {}, "dataset_mfid")
    ds, err = _own_default_dataset(dsid, user)
    if err:
        return err
    metadata = ds.get("scientific_metadata") or {}
    return jsonify({
        "dataset_mfid": dsid,
        "dataset_name": ds.get("dataset_name", ""),
        "slots": _default_dataset_slots(metadata),
        "parameters": _default_dataset_parameters(metadata),
        "values": _default_dataset_values(metadata),
    }), 200


@b30_gc_ec_bp.route("/api/default-datasets/<dsid>", methods=["PUT"])
def update_default_dataset(dsid):
    """Overwrite a default-parameters dataset of the selected project with the form's values."""
    user, err = require_logged_in_user()
    if err:
        return err
    ds, err = _own_default_dataset(dsid, user)
    if err:
        return err
    data = request.get_json(silent=True) or {}
    name = _clean(data, "dataset_name")
    if not name:
        return jsonify({"error": "dataset_name is required"}), 400
    metadata, samples, problem = _default_dataset_metadata(data.get("scientific_metadata") or {}, user["selected_project"])
    if problem:
        return jsonify({"error": problem}), 400
    previous = set(_default_dataset_slots(ds.get("scientific_metadata") or {}).values())
    try:
        if name != ds.get("dataset_name"):
            cruc_client.datasets.update(dsid, dataset_name=name)
        # Replaces the whole metadata, so a field cleared in the form is removed, not kept.
        cruc_client.datasets.update_scientific_metadata(dsid, metadata, overwrite=True)
    except Exception as e:
        return jsonify({"error": f"Failed updating the default-parameters dataset: {e}"}), 500
    failed = []
    for sample_id in samples:
        if sample_id in previous:
            continue
        try:
            cruc_client.datasets.link_sample(dataset_mfid=dsid, sample_mfid=sample_id)
        except Exception as e:
            failed.append(f"{sample_id}: {e}")
    if failed:
        return jsonify({"error": f"Dataset {dsid} was updated, but linking these samples failed: {'; '.join(failed)}",
                        "dataset_mfid": dsid}), 500
    # Unlinking needs admin rights, so samples no longer named stay linked.
    still_linked = sorted(previous - set(samples))
    return jsonify({"dataset_mfid": dsid, "dataset_name": name, "hub_url": hub_dataset_url(dsid),
                    "still_linked_samples": still_linked}), 200


@b30_gc_ec_bp.route("/api/ingestion-status", methods=["GET"])
def ingestion_status():
    """Ingestion requests of one dataset in the selected project, newest first."""
    user, err = require_logged_in_user()
    if err:
        return err
    dsid = (request.args.get("dataset_mfid") or "").strip()
    if not dsid or not is_mfid(dsid):
        return jsonify({"error": "A valid dataset_mfid is required"}), 400
    try:
        ds = cruc_client.datasets.get(dsid)
    except Exception as e:
        return jsonify({"error": f"Dataset '{dsid}' not found: {e}"}), 404
    ds_proj = ds.get("project_id") or (ds.get("project") or {}).get("project_id")
    if ds_proj != user["selected_project"]:
        return jsonify({"error": f"Dataset '{dsid}' belongs to project '{ds_proj}', not '{user['selected_project']}'"}), 403
    try:
        response = crucible_api.list_ingestion_requests(dsid)
    except Exception as e:
        return jsonify({"error": f"Failed listing ingestion requests: {e}"}), 502
    return jsonify({"requests": [{
        "request_id": r.get("id"),
        "file_mfid": r.get("file_mfid"),
        "status": r.get("status"),
        "ingestion_class": r.get("ingestion_class"),
        "time_created": r.get("time_created"),
        "time_completed": r.get("time_completed"),
    } for r in (response.get("items") or [])]}), 200
