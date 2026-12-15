# Agent guide

How to work on sample-creators. Read this before changing code. [README.md](README.md) covers running the app and the test commands.

## What this repository is

A Flask app with plain-JS pages and a few Vite/React bundles. It lets Molecular Foundry and ALS users create samples, enter instrument data, and upload files into Crucible. Production runs at `https://crucible.lbl.gov/sample-creators/` against the production Crucible API. Crucible itself (API, Hub, ingestion) lives in other repositories: `crucible-api`, `crucible-hub`, `crucible-ingestion`. Name the dependency when a change belongs there instead of working around it here.

## Build on what exists

New pages, instruments, panels and routes must look and work like the existing ones. Before writing anything, find the closest existing tool and follow it:

| Kind of tool | Follow | Shared code |
|---|---|---|
| One sample per dataset, files from the browser | `tools/b30_sem`, `tools/b30_raman` | `routes/instrument_page.py`, `static/js/instrument_page.js` |
| File uploads with a metadata preview | `tools/b30_gc_ec`, `tools/insitu_pl` | `routes/uploader_common.py`, `static/js/uploader_common.js` |
| A folder of files, one dataset per row (file group), a sample per row | `tools/b30_xrd120`, `tools/inorganic_xrd`, `tools/jasco_cd` | `routes/folder_rows_common.py`, `templates/folder_rows.html`, `static/js/folder_rows.js` (plus a page `FolderRowsAdapter`) |
| Whole session folders | `tools/tem_sessions` | `routes/session_uploader.py`, `static/js/session_uploader.js` |
| Deposition logbooks | `tools/b30_sputter`, `tools/b30_ebeam` | `routes/deposition_common.py`, `static/js/deposition_common.js` |
| React islands | `tools/synthesis`, `tools/fabrication` | `frontend/src/manual-synthesis/`, `frontend/src/chip-map/` |

Keep the code modular and lean:

- Reuse the shared modules above, `routes/shared.py`, `static/js/shared.js`, the upload client in `frontend/src/upload/` and the parsers in `frontend/src/parsers/`. When two tools need the same thing, move it into a shared module instead of copying it.
- Keep a tool's code in its plugin (`tools/<name>/`, its template, its page script). Don't add tool-specific branches to shared code; give the shared code a parameter instead.
- Match the existing page structure, element naming, styles and messages, so every page behaves the same for users.
- Prefer the smallest coherent change. Don't add dependencies, frameworks or abstractions the task doesn't need, and remove code your change makes unused.
- Put file parsing and other logic that needs tests in TypeScript under `frontend/src/` with vitest tests, not in untested page scripts.

## Layout

- `tools/<name>/__init__.py`: one plugin per tool, discovered by `tools/registry.py`. It declares `NAME`, `DIVISION`, `ORDER`, `URL_PREFIX`, `NAV_LABEL`, the card text, `BLUEPRINT` (or `register(app)`) and its instrument constants. Copy the shape of an existing plugin.
- `routes/<name>.py` for a migrated tool is only a compatibility alias of its plugin; don't add code there. `routes/` otherwise holds the shared modules and `uploads.py`, `crucible_api.py` and `shared.py`.
- `config.py`: divisions and instrument configs. `tool_registry.py` builds the navigation from them.
- `templates/`, `static/js/`: classic pages. `frontend/src/`: TypeScript, React, parsers and the upload client, built into `static/dist` by Vite (not committed).
- `tests/`: Python unit tests. `frontend/src/**/*.test.ts`: vitest.

## Crucible rules

- **Uploads go browser-direct.** Files are hashed in the browser and uploaded straight to storage through `window.CrucibleUpload` and the `/api/uploads` routes. File bytes never pass through Flask or Cloud Run: Cloud Run caps request size, and large uploads would tie up the app. Never add a route that accepts files (`request.files`) and uploads them server-side. Request ingestion per file with an explicit ingestion class.
- **Check the project on every access.** The app talks to Crucible with one broadly privileged service key (a platform admin on production), so Crucible's own permissions don't protect users from each other here. Every route must confirm that each dataset, sample and file it reads or changes belongs to the logged-in user's selected project (`verify_sample_in_project`, the project checks in `routes/uploader_common.py`). Never return a record by ID without that check. The one deliberate exception is the B30 instrument logbooks (SEM, Raman, XPS, sputter, e-beam, XRD-120), which list every entry recorded on the instrument from all projects so users can see the instrument's history; they still require a logged-in user with a selected project.
- **Instruments are referenced by their production MFID** in the plugin or `config.py`. Staging registers instruments under other MFIDs; its deploy maps them through `INSTRUMENT_MFID_OVERRIDES` (a value may be a staging MFID or an instrument slug). Always go through `instrument_mfid()` from `routes/shared.py`, and only while handling a request, never at import or route registration: a slug lookup needs the API, which isn't available while the app starts. Never hardcode other production record IDs in code.
- **Read single resources for metadata.** Nested child listings (`list_children`, samples by parent) come back without scientific metadata even though the client accepts `include_metadata`; fetch each record with `get(..., include_metadata=True)` when you need it.
- **Keep app-written metadata apart from ingestor-written metadata.** When ingestion merges into a dataset, values already on the record win. So keys this app writes at creation must not overlap keys an ingestor fills, or the ingestor's values are lost. Use a distinct key for the app's data.
- Don't send a `Crucible-Privilege-Mode` header; the service account relies on the default.

## Tests

- Unit tests use `tests/fake_crucible.py`, an in-memory Crucible that checks every call against the real client's signatures and reproduces real API response shapes, including the shallow child listings. It's fast, offline and needs no credentials. Add or extend tests there for new routes, including permission and failure cases.
- Run the suites from [README.md](README.md) before asking for review: Python unit tests, `npm --prefix frontend test` and `npm --prefix frontend run typecheck`. Check edited plain-JS page scripts with `node --check`.
- Changes that talk to Crucible also get an end-to-end check on staging before they are merged to `main`: upload real-format data, then verify the records, links, metadata and ingestion results through the staging API, not just the page.

## Staging and production

- `main` deploys to production through the Cloud Build trigger `mf-sample-creator-apps` (us-central1). Merging to `main` is a production deploy.
- The `staging` branch deploys to `https://staging.crucible.lbl.gov/sample-creators/` through the trigger `sample-creators-staging`. Staging uses its own Crucible at `https://staging.crucible.lbl.gov` (API `/api/v4`, Hub `/hub`) with its own database, keys and instrument MFIDs.
- `staging` is shared by several features at once: merge your branch into it, never reset or force-push it, and tell the others when you do.
- Every deploy starts new instances, and login sessions don't survive it, so anyone using that environment is logged out. Avoid deploying to staging while someone is testing.
- Staging test records go in the project `adept_tests`, with `TEST_` names and a description saying they are automated tests.

## Safety

- Ask the maintainer before merging, pushing to `main` or `staging`, deploying, changing Cloud Build triggers or IAM, or writing to any Crucible environment. Approval for one action doesn't cover the next.
- Never write to production records as part of development or testing.
- Never read, print, log or commit API keys, cookies or signed URLs. Keys live in Secret Manager and are referenced by name.
- Keep real instrument data out of Git: GDS inputs go in the ignored `chipmap_inputs/`, and test data folders stay uncommitted unless reduced to small fixtures.
- Branch from `main` and open a pull request; the maintainer reviews and merges.
