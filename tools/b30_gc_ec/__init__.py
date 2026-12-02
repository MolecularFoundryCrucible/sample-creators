"""B30 GC-EC tool plugin: Bio-Logic EC-Lab (.mpt) and GC (.log) files with preview review.

Supports interactive metadata preview, material sample MFID resolution
(anode, cathode, electrolyte), and direct Crucible file upload.
"""
from __future__ import annotations

import hashlib
import os
import tempfile

from flask import Blueprint, jsonify, render_template, request, session

from crucible import Dataset, Sample
from routes.shared import cruc_client
from routes.uploader_common import (
    CrossProjectError,
    create_or_update_dataset,
    existing_user_project_dsids,
    hub_dataset_url,
    lookup_sample_in_project,
    register_common_uploader_routes,
    require_logged_in_user,
    resolve_dsid_for_sha256,
    verify_sample_in_project,
)

NAME = "b30_gc_ec"
KEY = "b30_gc_ec"
DIVISION = "b30"
ORDER = 135
URL_PREFIX = "/b30-gc-ec"
ENDPOINT = "b30_gc_ec.page"
NAV_LABEL = "B30 GC-EC"
CARD_TITLE = "B30 GC / Electrochemistry Upload"
CARD_DESCRIPTION = "Upload Bio-Logic EC-Lab (.mpt) and GC (.log) files with interactive metadata preview and electrode/electrolyte sample linking."
INSTRUMENT_ID = "gc-b30-001"
INSTRUMENT_MFID = "0tmfg17radzgf000w544pxmwer"
INGESTOR = ""
UI_MODE = "preview"
POST_PROCESSING = []
SAMPLE_METADATA_FIELDS = {
    "anode_material":      "anode_sample_mfid",
    "anolyte":             "anolyte_sample_mfid",
    "cathode_material":    "cathode_sample_mfid",
    "catholyte":           "catholyte_sample_mfid",
    "cell_design":         "cell_design_sample_mfid",
    "membrane":            "membrane_sample_mfid",
    "reference_electrode": "ref_electrode_sample_mfid",
}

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
    return render_template("b30_gc_ec.html", tool_config=TOOL_CONFIG)


register_common_uploader_routes(b30_gc_ec_bp, tool_config=TOOL_CONFIG)


@b30_gc_ec_bp.route("/api/prepare-preview", methods=["POST"])
def prepare_preview():
    """Resolve optional material samples and check SHA-256 reuse. Strictly read-only in Crucible."""
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    first_file_sha256 = (data.get("first_file_sha256") or "").strip()

    # All material samples are optional
    material_specs = [
        ("anode_material",     "Anode",             data.get("anode_sample_mfid")),
        ("anolyte",            "Anolyte",            data.get("anolyte_sample_mfid")),
        ("cathode_material",   "Cathode",            data.get("cathode_sample_mfid")),
        ("catholyte",          "Catholyte",          data.get("catholyte_sample_mfid")),
        ("cell_design",        "Cell Design",        data.get("cell_design_sample_mfid")),
        ("membrane",           "Membrane",           data.get("membrane_sample_mfid")),
        ("reference_electrode","Reference Electrode",data.get("ref_electrode_sample_mfid")),
    ]

    resolved_materials = {}
    for key, label, raw_mfid in material_specs:
        mfid = (raw_mfid or "").strip()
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

    valid_dsids = existing_user_project_dsids(user["orcid"], user["selected_project"])
    reused_dsid, is_reused = resolve_dsid_for_sha256(first_file_sha256, valid_dsids)

    return jsonify({
        "dsid": reused_dsid,
        "reused_dataset": is_reused,
        "resolved_materials": resolved_materials,
    }), 200


@b30_gc_ec_bp.route("/api/confirm-upload", methods=["POST"])
def confirm_upload():
    """Create or update dataset and link material + primary samples."""
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    dsid = (data.get("dsid") or "").strip() or None
    dataset_fields = data.get("dataset_fields") or {}
    scientific_metadata = data.get("scientific_metadata") or {}
    keywords = data.get("keywords") or []
    sample_mfid_keys = [
        "anode_sample_mfid", "anolyte_sample_mfid",
        "cathode_sample_mfid", "catholyte_sample_mfid",
        "cell_design_sample_mfid", "membrane_sample_mfid", "ref_electrode_sample_mfid",
    ]
    all_material_mfids = [(data.get(k) or "").strip() for k in sample_mfid_keys]
    all_material_mfids = [m for m in all_material_mfids if m]

    try:
        for mfid in all_material_mfids:
            verify_sample_in_project(mfid, user["selected_project"])
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except LookupError as e:
        return jsonify({"error": str(e)}), 404

    try:
        final_dsid, reused = create_or_update_dataset(
            orcid=user["orcid"],
            project_id=user["selected_project"],
            prod_instrument_mfid=INSTRUMENT_MFID,
            dsid=dsid,
            dataset_name=dataset_fields.get("dataset_name"),
            measurement=dataset_fields.get("measurement"),
            data_type=dataset_fields.get("data_type"),
            session_name=dataset_fields.get("session_name"),
            scientific_metadata=scientific_metadata,
            keywords=keywords,
        )
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    # Link material samples
    for mfid in all_material_mfids:
        try:
            cruc_client.datasets.link_sample(dataset_mfid=final_dsid, sample_mfid=mfid)
        except Exception as e:
            return jsonify({"error": f"Failed linking material sample {mfid}: {e}"}), 500

    return jsonify({
        "ok": True,
        "dataset_mfid": final_dsid,
        "reused": reused,
        "hub_url": hub_dataset_url(final_dsid),
    }), 200


@b30_gc_ec_bp.route("/api/direct-upload", methods=["POST"])
def direct_upload():
    """Upload GC-EC files without client-side parsing/preview (backend proxy flow)."""
    user, err = _require_user_project()
    if err:
        return err

    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "No files provided"}), 400

    dataset_name = (request.form.get("dataset_name") or "").strip()
    if not dataset_name:
        dataset_name = os.path.splitext(files[0].filename or "gc-ec-dataset")[0]

    keywords_raw = (request.form.get("keywords") or "").strip()
    keywords = [k.strip() for k in keywords_raw.split(",") if k.strip()] or None
    comments = (request.form.get("comments") or "").strip()
    ingestor_override = (request.form.get("ingestor") or "").strip() or None
    default_dataset_mfid = (request.form.get("default_dataset_mfid") or "").strip() or None

    sample_mfid_keys = [
        "anode_sample_mfid", "anolyte_sample_mfid",
        "cathode_sample_mfid", "catholyte_sample_mfid",
        "cell_design_sample_mfid", "membrane_sample_mfid", "ref_electrode_sample_mfid",
    ]
    all_material_mfids = [(request.form.get(k) or "").strip() for k in sample_mfid_keys]
    all_material_mfids = [m for m in all_material_mfids if m]

    try:
        for mfid in all_material_mfids:
            verify_sample_in_project(mfid, user["selected_project"])
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except LookupError as e:
        return jsonify({"error": str(e)}), 404

    sci_meta = {}
    if comments:
        sci_meta["comments"] = comments
    if default_dataset_mfid:
        sci_meta["default_dataset_mfid"] = default_dataset_mfid

    with tempfile.TemporaryDirectory() as tmp:
        file_paths = []
        for f in files:
            safe_name = os.path.basename(f.filename or "file")
            path = os.path.join(tmp, safe_name)
            f.save(path)
            file_paths.append(path)

        # SHA-256 deduplication: reuse existing dataset if first file already uploaded (fix 2)
        first_sha256 = _sha256_file(file_paths[0])
        valid_dsids = existing_user_project_dsids(user["orcid"], user["selected_project"])
        reused_dsid, is_reused = resolve_dsid_for_sha256(first_sha256, valid_dsids)

        try:
            if is_reused:
                ds_mfid = reused_dsid
                created_name = dataset_name
            else:
                ds = cruc_client.datasets.create(
                    Dataset(
                        dataset_name=dataset_name,
                        measurement="electrochemistry",
                        owner=user["orcid"],
                        project_id=user["selected_project"],
                        instrument_mfid=INSTRUMENT_MFID,
                    ),
                    scientific_metadata=sci_meta or None,
                    keywords=keywords,
                )
                ds_mfid = ds["dataset_mfid"]
                created_name = (ds.get("created_record") or {}).get("dataset_name") or dataset_name

            for path in file_paths:
                cruc_client.datasets.add_file(
                    dataset_mfid=ds_mfid,
                    file_path=path,
                )
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    for mfid in all_material_mfids:
        try:
            cruc_client.datasets.link_sample(dataset_mfid=ds_mfid, sample_mfid=mfid)
        except Exception:
            pass

    return jsonify({
        "ok": True,
        "dataset_mfid": ds_mfid,
        "dataset_name": created_name,
        "hub_url": hub_dataset_url(ds_mfid),
    }), 200


@b30_gc_ec_bp.route("/api/lookup-dataset", methods=["POST"])
def lookup_dataset():
    """Return a dataset's name and scientific metadata by MFID."""
    user, err = require_logged_in_user()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    mfid = (data.get("dataset_mfid") or "").strip()
    if not mfid:
        return jsonify({"error": "dataset_mfid is required"}), 400
    try:
        ds = cruc_client.datasets.get(mfid, include_metadata=True)
    except Exception as e:
        return jsonify({"error": str(e)}), 404
    return jsonify({
        "dataset_name": ds.get("dataset_name", ""),
        "scientific_metadata": ds.get("scientific_metadata") or {},
    }), 200


@b30_gc_ec_bp.route("/api/create-sample-dataset", methods=["POST"])
def create_sample_dataset():
    """Create a new dataset, link it to a sample, and upload files to it."""
    user, err = _require_user_project()
    if err:
        return err
    sample_mfid = (request.form.get("sample_mfid") or "").strip()
    dataset_name = (request.form.get("dataset_name") or "").strip()
    measurement = (request.form.get("measurement") or "cell design files").strip()
    files = request.files.getlist("files")
    if not sample_mfid or not dataset_name:
        return jsonify({"error": "sample_mfid and dataset_name are required"}), 400
    if not files:
        return jsonify({"error": "No files provided"}), 400

    try:
        verify_sample_in_project(sample_mfid, user["selected_project"])
    except CrossProjectError as e:
        return jsonify({"error": str(e)}), 403
    except LookupError as e:
        return jsonify({"error": str(e)}), 404

    with tempfile.TemporaryDirectory() as tmp:
        file_paths = []
        for f in files:
            safe_name = os.path.basename(f.filename or "file")
            path = os.path.join(tmp, safe_name)
            f.save(path)
            file_paths.append(path)
        try:
            ds = cruc_client.datasets.create(
                Dataset(
                    dataset_name=dataset_name,
                    measurement=measurement,
                    owner=user["orcid"],
                    project_id=user["selected_project"],
                ),
            )
            ds_mfid = ds["dataset_mfid"]
            cruc_client.datasets.link_sample(dataset_mfid=ds_mfid, sample_mfid=sample_mfid)
            for path in file_paths:
                cruc_client.datasets.add_file(dataset_mfid=ds_mfid, file_path=path)
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    created_name = (ds.get("created_record") or {}).get("dataset_name") or dataset_name
    return jsonify({"ok": True, "dataset_mfid": ds_mfid, "dataset_name": created_name}), 200


@b30_gc_ec_bp.route("/api/upload-sample-files", methods=["POST"])
def upload_sample_files():
    """Accept files via multipart form and upload them to a provenance dataset."""
    user, err = _require_user_project()
    if err:
        return err
    dataset_mfid = (request.form.get("dataset_mfid") or "").strip()
    if not dataset_mfid:
        return jsonify({"error": "dataset_mfid is required"}), 400
    files = request.files.getlist("files")
    if not files:
        return jsonify({"error": "No files provided"}), 400

    # Verify the dataset belongs to the user's selected project (fix 1)
    try:
        ds_meta = cruc_client.datasets.get(dataset_mfid)
    except Exception:
        return jsonify({"error": "Dataset not found"}), 404
    if ds_meta.get("project_id") != user["selected_project"]:
        return jsonify({"error": "Dataset does not belong to the selected project"}), 403

    uploaded = []
    errors = []
    with tempfile.TemporaryDirectory() as tmp:
        for f in files:
            safe_name = os.path.basename(f.filename or "upload")
            tmp_path = os.path.join(tmp, safe_name)
            f.save(tmp_path)
            try:
                cruc_client.datasets.add_file(
                    dataset_mfid=dataset_mfid,
                    file_path=tmp_path,
                    skip_ingestion=True,
                )
                uploaded.append(safe_name)
            except Exception as e:
                errors.append({"file": safe_name, "error": str(e)})

    if errors and not uploaded:
        return jsonify({"error": errors[0]["error"], "details": errors}), 500
    return jsonify({"ok": True, "uploaded": uploaded, "errors": errors}), 200


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()



def _require_user_project():
    user = session.get("user")
    if not user:
        return None, (jsonify({"error": "Not logged in"}), 401)
    if not user.get("selected_project"):
        return None, (jsonify({"error": "No project selected"}), 400)
    return user, None


def _create_simple_sample(sample_type, extra_keys=()):
    """Create a sample; metadata keys to read from the request body are listed in extra_keys."""
    user, err = _require_user_project()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    name = str(data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Name is required"}), 400
    description = str(data.get("description") or "").strip()

    sci_meta = {k: str(data.get(k) or "").strip() for k in extra_keys if data.get(k)}
    if description:
        sci_meta["description"] = description

    try:
        sample = cruc_client.samples.create(Sample(
            sample_name=name,
            sample_type=sample_type,
            owner=user["orcid"],
            project_id=user["selected_project"],
        ))
        provenance = cruc_client.datasets.create(
            Dataset(
                dataset_name=f"{name} record",
                measurement=f"{sample_type} record",
                owner=user["orcid"],
                project_id=user["selected_project"],
            ),
            scientific_metadata=sci_meta,
        )
        cruc_client.datasets.link_sample(
            dataset_mfid=provenance["dataset_mfid"],
            sample_mfid=sample["unique_id"],
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    return jsonify({
        "ok": True,
        "sample_name": sample["sample_name"],
        "unique_id": sample["unique_id"],
        "dataset_id": provenance["dataset_mfid"],
    }), 200


@b30_gc_ec_bp.route("/api/create-cell-design", methods=["POST"])
def create_cell_design():
    return _create_simple_sample("cell design", ["cell_type", "active_area_cm2"])


@b30_gc_ec_bp.route("/api/create-membrane", methods=["POST"])
def create_membrane():
    return _create_simple_sample("membrane", [
        "membrane_type", "thickness_um",
        "acquisition_date", "date_package_opened",
        "storage_method", "pretreatment_method",
        "purchase_order_number", "batch_number",
    ])


@b30_gc_ec_bp.route("/api/create-reference-electrode", methods=["POST"])
def create_reference_electrode():
    return _create_simple_sample("reference electrode", [
        "electrode_type", "serial_number",
        "potential_V_vs_SHE", "date_first_used",
        "storage_solution", "filling_solution",
    ])


@b30_gc_ec_bp.route("/api/create-default-dataset", methods=["POST"])
def create_default_dataset():
    user, err = _require_user_project()
    if err:
        return err
    data = request.get_json(silent=True) or {}
    name = str(data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Dataset name is required"}), 400
    sci_meta = data.get("scientific_metadata") or {}
    if not isinstance(sci_meta, dict):
        return jsonify({"error": "scientific_metadata must be an object"}), 400
    # Collect any sample MFIDs provided so we can link them
    linked_mfids = []
    for path in [
        ("cell", "sample_mfid"),
        ("membrane", "sample_mfid"),
        ("reference_electrode", "sample_mfid"),
        ("anode", "electrolyte_mfid"),
        ("cathode", "electrolyte_mfid"),
    ]:
        val = sci_meta
        for key in path:
            if isinstance(val, dict):
                val = val.get(key, "")
            else:
                val = ""
        if isinstance(val, str) and val.strip():
            linked_mfids.append(val.strip())

    try:
        ds = cruc_client.datasets.create(
            Dataset(
                dataset_name=name,
                measurement="GC-EC default parameters",
                owner=user["orcid"],
                project_id=user["selected_project"],
            ),
            scientific_metadata=sci_meta,
        )
        ds_mfid = ds["dataset_mfid"]
        for mfid in linked_mfids:
            try:
                cruc_client.datasets.link_sample(dataset_mfid=ds_mfid, sample_mfid=mfid)
            except Exception:
                pass  # linking is best-effort; don't fail the whole request
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    dataset_name = (ds.get("created_record") or {}).get("dataset_name") or name
    return jsonify({
        "ok": True,
        "dataset_name": dataset_name,
        "dataset_mfid": ds_mfid,
        "hub_url": hub_dataset_url(ds_mfid),
    }), 200
