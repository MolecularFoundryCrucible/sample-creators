"""Electrochemistry sample creator: electrolytes plus the sample types in config.EC_SAMPLE_TYPES.

Each sample is created together with a record dataset holding its details (the electrolyte's
is its preparation dataset). The forms live in templates/partials/ec_sample_forms.html and
static/js/ec_samples.js, so other pages (the GC-EC uploader's sample tabs) reuse them and
these routes rather than copying them.
"""
import math
import time as _time
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

from flask import Blueprint, jsonify, render_template, request, session

from config import EC_SAMPLE_TYPES
from crucible import Dataset, Sample
from routes.shared import cruc_client


electrolyte_bp = Blueprint("electrolyte", __name__)
LA_TZ = ZoneInfo("America/Los_Angeles")

PREPARATION_MEASUREMENT = "electrolyte preparation"
PH_METHODS = ("measured", "calculated")
MAX_TEXT_LENGTH = 2000
INGREDIENT_TYPES_TTL_S = 300
INGREDIENT_TYPES_SCAN = 50
_ingredient_types_cache: dict = {}  # project_id -> (monotonic time, sorted types)


@electrolyte_bp.route("/")
def page():
    return render_template("electrolyte.html", ec_sample_types=EC_SAMPLE_TYPES)


def _require_project():
    user = session.get("user")
    if not user:
        return None, (jsonify({"error": "Not logged in"}), 401)
    if not user.get("selected_project"):
        return None, (jsonify({"error": "No selected project"}), 400)
    return user, None


def _text(data, key):
    value = data.get(key)
    return value.strip() if isinstance(value, str) else ""


def _existing_samples(name, project):
    return cruc_client.samples.list(
        sample_name=name,
        project_id=project,
        limit=10,
    )


def _sample_summaries(samples):
    return [
        {
            "unique_id": item["unique_id"],
            "sample_name": item.get("sample_name", ""),
            "sample_type": item.get("sample_type", ""),
        }
        for item in samples
    ]


def _duplicate_response(name, existing_samples):
    return jsonify({
        "exists": True,
        "error": f"A sample named {name} already exists in this project.",
        "sample_name": name,
        "existing_samples": _sample_summaries(existing_samples),
    }), 409


@electrolyte_bp.route("/api/check-name", methods=["POST"])
def check_name():
    """Whether a sample of this name already exists in the selected project (any sample type)."""
    user, err = _require_project()
    if err:
        return err

    data = request.get_json(silent=True) or {}
    name = _text(data, "name")
    if not name:
        return jsonify({"error": "A sample name is required"}), 400

    try:
        samples = _existing_samples(name, user["selected_project"])
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500

    return jsonify({
        "exists": bool(samples),
        "sample_name": name,
        "existing_samples": _sample_summaries(samples),
    })


@electrolyte_bp.route("/api/existing-preparation", methods=["POST"])
def existing_preparation():
    user, err = _require_project()
    if err:
        return err

    data = request.get_json(silent=True) or {}
    sample_id = _text(data, "sample_id")
    name = _text(data, "name")
    if not sample_id or not name:
        return jsonify({"error": "Sample ID and electrolyte name are required"}), 400

    try:
        matching_samples = _existing_samples(name, user["selected_project"])
        sample = next(
            (item for item in matching_samples if item.get("unique_id") == sample_id),
            None,
        )
        if sample is None:
            return jsonify({"error": "Sample not found in the selected project"}), 404

        preparations = cruc_client.datasets.list(
            sample_mfid=sample_id,
            measurement=PREPARATION_MEASUREMENT,
            project_id=user["selected_project"],
            limit=10,
        )
        if not preparations:
            return jsonify({
                "found": False,
                "sample_id": sample_id,
                "sample_name": sample.get("sample_name", name),
            })

        preparation = cruc_client.datasets.get(
            preparations[0]["unique_id"],
            include_metadata=True,
        )
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500

    metadata = preparation.get("scientific_metadata") or {}
    preparation_date = str(
        metadata.get("preparation_date") or preparation.get("timestamp") or ""
    )[:10]
    ingredients = metadata.get("ingredients") or []
    if not isinstance(ingredients, list):
        ingredients = []

    return jsonify({
        "found": True,
        "sample_id": sample_id,
        "sample_name": sample.get("sample_name", name),
        "dataset_id": preparation.get("unique_id", ""),
        "dataset_name": preparation.get("dataset_name", ""),
        "preparation_date": preparation_date,
        "concentration": metadata.get("electrolyte_concentration", ""),
        "ph": metadata.get("electrolyte_pH", ""),
        "ph_method": metadata.get("electrolyte_pH_method", ""),
        "storage_building": metadata.get("storage_building", ""),
        "storage_room": metadata.get("storage_room", ""),
        "storage_details": metadata.get("storage_details", ""),
        "ingredients": ingredients,
    })


@electrolyte_bp.route("/api/ingredient-types", methods=["GET"])
def ingredient_types():
    """Ingredient names used in the project's recent electrolyte preparations, for a typeahead."""
    user, err = _require_project()
    if err:
        return err
    project = user["selected_project"]
    cached = _ingredient_types_cache.get(project)
    if cached and _time.monotonic() - cached[0] < INGREDIENT_TYPES_TTL_S:
        return jsonify({"types": cached[1]})

    try:
        preparations = cruc_client.datasets.list(
            measurement=PREPARATION_MEASUREMENT,
            project_id=project,
            include_metadata=True,
            limit=INGREDIENT_TYPES_SCAN,
        ) or []
    except Exception as exc:
        return jsonify({"error": f"Could not list electrolyte preparations: {exc}"}), 502

    seen = set()
    for preparation in preparations:
        if preparation.get("project_id") not in (None, project):
            continue
        for ingredient in (preparation.get("scientific_metadata") or {}).get("ingredients") or []:
            name = ingredient.get("type") if isinstance(ingredient, dict) else None
            if isinstance(name, str) and name.strip():
                seen.add(name.strip())
    types = sorted(seen, key=lambda name: (name.lower(), name))
    _ingredient_types_cache[project] = (_time.monotonic(), types)
    return jsonify({"types": types})


@electrolyte_bp.route("/api/create", methods=["POST"])
def create_electrolyte():
    user, err = _require_project()
    if err:
        return err

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid request"}), 400

    name = _text(data, "name")
    preparation_date = _text(data, "preparation_date")
    concentration = _text(data, "concentration")
    raw_ingredients = data.get("ingredients") or []

    if not name:
        return jsonify({"error": "Electrolyte name is required"}), 400
    if not concentration:
        return jsonify({"error": "Electrolyte concentration is required"}), 400

    try:
        prepared_on = date.fromisoformat(preparation_date)
    except ValueError:
        return jsonify({"error": "A valid preparation date is required"}), 400

    ph = None
    raw_ph = data.get("ph")
    if raw_ph is not None and str(raw_ph).strip():
        try:
            ph = float(raw_ph)
        except (TypeError, ValueError):
            return jsonify({"error": "Electrolyte pH must be a number"}), 400
        if not math.isfinite(ph) or not 0 <= ph <= 14:
            return jsonify({"error": "Electrolyte pH must be between 0 and 14"}), 400
    ph_method = _text(data, "ph_method")
    if ph is not None and ph_method and ph_method not in PH_METHODS:
        return jsonify({"error": f"pH method must be one of: {', '.join(PH_METHODS)}"}), 400

    if not isinstance(raw_ingredients, list):
        return jsonify({"error": "Ingredients must be a list"}), 400

    ingredients = []
    for ingredient in raw_ingredients:
        if not isinstance(ingredient, dict):
            return jsonify({"error": "Each ingredient must include a type and amount"}), 400
        ingredient_type = str(ingredient.get("type") or "").strip()
        amount = str(ingredient.get("amount") or "").strip()
        if not ingredient_type or not amount:
            return jsonify({"error": "Each ingredient must include a type and amount"}), 400
        ingredients.append({"type": ingredient_type, "amount": amount})

    if not ingredients:
        return jsonify({"error": "At least one ingredient is required"}), 400

    timestamp = datetime.combine(prepared_on, time.min, LA_TZ).isoformat()
    preparation_metadata = {
        "preparation_date": preparation_date,
        "ingredients": ingredients,
        "electrolyte_concentration": concentration,
    }
    if ph is not None:
        preparation_metadata["electrolyte_pH"] = ph
        if ph_method:
            preparation_metadata["electrolyte_pH_method"] = ph_method
    for key in ("storage_building", "storage_room", "storage_details"):
        value = _text(data, key)[:MAX_TEXT_LENGTH]
        if value:
            preparation_metadata[key] = value

    try:
        existing_samples = _existing_samples(name, user["selected_project"])

        existing_sample_id = _text(data, "existing_sample_id")
        if existing_sample_id:
            sample = next(
                (item for item in existing_samples
                 if item.get("unique_id") == existing_sample_id),
                None,
            )
            if sample is None:
                return jsonify({
                    "error": "The selected sample no longer matches this name and project"
                }), 409
        elif existing_samples and not data.get("allow_duplicate"):
            return _duplicate_response(name, existing_samples)
        else:
            sample = cruc_client.samples.create(Sample(
                sample_name=name,
                sample_type="electrolyte",
                timestamp=timestamp,
                owner=user["orcid"],
                project_id=user["selected_project"],
            ))

        preparation = cruc_client.datasets.create(
            Dataset(
                dataset_name=f"{name} electrolyte preparation {preparation_date}",
                measurement=PREPARATION_MEASUREMENT,
                timestamp=timestamp,
                owner=user["orcid"],
                project_id=user["selected_project"],
            ),
            scientific_metadata=preparation_metadata,
        )
        cruc_client.datasets.link_sample(
            dataset_mfid=preparation["dataset_mfid"],
            sample_mfid=sample["unique_id"],
        )
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500

    _ingredient_types_cache.pop(user["selected_project"], None)
    return jsonify({
        "unique_id": sample["unique_id"],
        "sample_name": sample["sample_name"],
        "dataset_id": preparation["dataset_mfid"],
        "dataset_name": preparation["created_record"]["dataset_name"],
        "existing_sample_reused": bool(existing_sample_id),
    }), 201


def _sample_fields(spec, data):
    """The configured fields of one sample type from the request, validated; blanks dropped."""
    metadata = {}
    for field in spec["fields"]:
        key, label = field["key"], field["label"]
        raw = data.get(key)
        value = raw.strip() if isinstance(raw, str) else raw
        if value is None or value == "":
            if field.get("required"):
                return None, f"{label} is required"
            continue
        kind = field.get("type", "text")
        if kind == "number":
            try:
                number = float(value)
            except (TypeError, ValueError):
                return None, f"{label} must be a number"
            if not math.isfinite(number):
                return None, f"{label} must be a number"
            metadata[key] = number
        elif kind == "date":
            try:
                metadata[key] = date.fromisoformat(str(value)).isoformat()
            except ValueError:
                return None, f"{label} must be a date (YYYY-MM-DD)"
        elif kind == "select":
            allowed = [option[0] for option in field.get("options", [])]
            if value not in allowed:
                return None, f"{label} must be one of: {', '.join(allowed)}"
            metadata[key] = value
        else:
            if not isinstance(value, str):
                return None, f"{label} must be text"
            metadata[key] = value[:MAX_TEXT_LENGTH]
    return metadata, None


@electrolyte_bp.route("/api/samples/<type_key>/create", methods=["POST"])
def create_ec_sample(type_key):
    """Create a sample of a configured type with its record dataset.

    Files (cell design drawings) are uploaded by the browser straight into the returned record
    dataset through /api/uploads; they never pass through this app.
    """
    spec = EC_SAMPLE_TYPES.get(type_key)
    if spec is None:
        return jsonify({"error": f"Unknown sample type '{type_key}'"}), 404
    user, err = _require_project()
    if err:
        return err

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid request"}), 400
    name = _text(data, "name")
    if not name:
        return jsonify({"error": f"{spec['label']} name is required"}), 400
    description = _text(data, "description")[:MAX_TEXT_LENGTH]
    metadata, problem = _sample_fields(spec, data)
    if problem:
        return jsonify({"error": problem}), 400

    project = user["selected_project"]
    timestamp = datetime.now(LA_TZ).isoformat()
    try:
        existing_samples = _existing_samples(name, project)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if existing_samples and not data.get("allow_duplicate"):
        return _duplicate_response(name, existing_samples)

    try:
        sample = cruc_client.samples.create(Sample(
            sample_name=name,
            sample_type=spec["sample_type"],
            description=description or None,
            timestamp=timestamp,
            owner=user["orcid"],
            project_id=project,
        ))
    except Exception as exc:
        return jsonify({"error": f"Could not create the sample: {exc}"}), 500

    try:
        record = cruc_client.datasets.create(
            Dataset(
                dataset_name=f"{name} {spec['sample_type']} record",
                measurement=f"{spec['sample_type']} record",
                timestamp=timestamp,
                owner=user["orcid"],
                project_id=project,
            ),
            scientific_metadata=metadata,
        )
        cruc_client.datasets.link_sample(dataset_mfid=record["dataset_mfid"], sample_mfid=sample["unique_id"])
    except Exception as exc:
        return jsonify({
            "error": f"Sample {sample['unique_id']} was created, but its record dataset could not be: {exc}",
            "unique_id": sample["unique_id"],
        }), 500

    return jsonify({
        "unique_id": sample["unique_id"],
        "sample_name": sample["sample_name"],
        "sample_type": spec["sample_type"],
        "dataset_id": record["dataset_mfid"],
        "dataset_name": (record.get("created_record") or {}).get("dataset_name") or f"{name} {spec['sample_type']} record",
    }), 201


NAME = "electrolyte"
KEY = "electrolyte"
DIVISION = "b30"
ORDER = 140
BLUEPRINT = electrolyte_bp
URL_PREFIX = "/electrolyte"
ENDPOINT = "electrolyte.page"
NAV_LABEL = "Electrochemistry Samples"
CARD_TITLE = "Electrochemistry Sample Creator"
CARD_DESCRIPTION = "Create electrolyte, membrane, reference electrode and cell design samples with their details and barcodes."
INSTRUMENT_ID = ""
INSTRUMENT_MFID = ""
INGESTOR = ""
UI_MODE = "form"
POST_PROCESSING = []
