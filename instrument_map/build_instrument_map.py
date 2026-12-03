"""Build the prod <-> staging instrument lookup table (instrument_map.csv).

Instruments are registered separately on production and staging, so the same instrument has a
different MFID on each. The app names instruments by their production MFID; this table lists
every production instrument with its staging counterpart, matched by instrument_id.

    python instrument_map/build_instrument_map.py PROD.json STAGING.json [-o instrument_map/instrument_map.csv]

Each input is a JSON list of instruments as returned by GET /instruments (fetch every status:
the route defaults to status=active), with at least unique_id, instrument_id, instrument_name
and status.

Matching:
  exact       same instrument_id, ignoring case
  normalized  same instrument_id apart from case, '-', '_', spaces or dots (flagged)
  none        no staging instrument with that id; near-misses by id or name are listed as
              candidates in the flags column, never matched automatically
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from difflib import SequenceMatcher
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DEFAULT_OUT = REPO / "instrument_map" / "instrument_map.csv"
SIMILARITY = 0.8
# Only values given to an instrument_mfid key or INSTRUMENT_MFID constant; config.py also holds
# sample MFIDs. Any 26-character MFID: newer production MFIDs start with 06h, not 0t.
MFID_RE = re.compile(r"""instrument_mfid["']?\s*[:=]\s*["']([0-9a-z]{26})["']""", re.IGNORECASE)
COLUMNS = [
    "prod_instrument_id", "prod_name", "prod_mfid", "prod_status", "used_by_app",
    "staging_instrument_id", "staging_name", "staging_mfid", "staging_status",
    "match", "flags",
]


def norm(value: str | None) -> str:
    return re.sub(r"[\s\-_.]+", "", (value or "").strip().lower())


def similarity(a: str | None, b: str | None) -> float:
    a, b = norm(a), norm(b)
    return SequenceMatcher(None, a, b).ratio() if a and b else 0.0


def app_instrument_mfids(repo: Path = REPO) -> set[str]:
    """Production instrument MFIDs this app names in config.py and the tool plugins."""
    found: set[str] = set()
    for path in [repo / "config.py", *sorted((repo / "tools").rglob("*.py"))]:
        found.update(MFID_RE.findall(path.read_text(encoding="utf-8")))
    return found


def build_rows(prod: list[dict], staging: list[dict], used: set[str] = frozenset()) -> list[dict]:
    by_id = {(s.get("instrument_id") or "").strip().lower(): s for s in staging}
    by_norm: dict[str, list[dict]] = {}
    for s in staging:
        by_norm.setdefault(norm(s.get("instrument_id")), []).append(s)

    rows, matched = [], set()
    for p in sorted(prod, key=lambda i: (i.get("instrument_id") or "").lower()):
        pid = p.get("instrument_id") or ""
        flags = []
        s, match = by_id.get(pid.strip().lower()), "exact"
        if s is None:
            candidates = [c for c in by_norm.get(norm(pid), []) if c["unique_id"] not in matched]
            if len(candidates) == 1:
                s, match = candidates[0], "normalized"
                flags.append(f"id differs in case/separators: '{pid}' vs '{s.get('instrument_id')}'")
            elif len(candidates) > 1:
                flags.append("several staging ids normalize to this id: "
                             + ", ".join(c.get("instrument_id") for c in candidates))
        if s is not None:
            matched.add(s["unique_id"])
            if norm(p.get("instrument_name")) != norm(s.get("instrument_name")):
                flags.append(f"names differ: '{p.get('instrument_name')}' vs '{s.get('instrument_name')}'")
            if (p.get("status") or "active") != (s.get("status") or "active"):
                flags.append(f"status differs: {p.get('status')} vs {s.get('status')}")
        else:
            match = "none"
            near = []
            for c in staging:
                score = max(similarity(pid, c.get("instrument_id")),
                            similarity(p.get("instrument_name"), c.get("instrument_name")))
                if score >= SIMILARITY:
                    near.append((score, c))
            for score, c in sorted(near, key=lambda x: -x[0]):
                flags.append(f"possible match: '{c.get('instrument_id')}' ({c.get('instrument_name')}, similarity {score:.2f})")
        rows.append({
            "prod_instrument_id": pid,
            "prod_name": p.get("instrument_name") or "",
            "prod_mfid": p.get("unique_id") or "",
            "prod_status": p.get("status") or "",
            "used_by_app": "yes" if p.get("unique_id") in used else "",
            "staging_instrument_id": (s or {}).get("instrument_id") or "",
            "staging_name": (s or {}).get("instrument_name") or "",
            "staging_mfid": (s or {}).get("unique_id") or "",
            "staging_status": (s or {}).get("status") or "",
            "match": match,
            "flags": "; ".join(flags),
        })

    for s in sorted(staging, key=lambda i: (i.get("instrument_id") or "").lower()):
        if s["unique_id"] in matched:
            continue
        rows.append({
            "prod_instrument_id": "", "prod_name": "", "prod_mfid": "", "prod_status": "", "used_by_app": "",
            "staging_instrument_id": s.get("instrument_id") or "",
            "staging_name": s.get("instrument_name") or "",
            "staging_mfid": s.get("unique_id") or "",
            "staging_status": s.get("status") or "",
            "match": "staging only",
            "flags": "",
        })
    return rows


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("prod")
    parser.add_argument("staging")
    parser.add_argument("-o", "--out", default=str(DEFAULT_OUT))
    args = parser.parse_args(argv)
    prod = json.loads(Path(args.prod).read_text())
    staging = json.loads(Path(args.staging).read_text())
    used = app_instrument_mfids()
    unknown = used - {p.get("unique_id") for p in prod}
    rows = build_rows(prod, staging, used)
    with open(args.out, "w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["match"]] = counts.get(r["match"], 0) + 1
    print(f"wrote {len(rows)} rows to {args.out}: {counts}")
    if unknown:
        print("app references MFIDs that are not production instruments:", ", ".join(sorted(unknown)), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
