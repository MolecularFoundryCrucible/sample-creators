// Folder uploads with one dataset per row of files, each linked to the sample chosen in its row
// (B30 XRD-120, Inorganic XRD, Jasco CD). Page settings are data-* attributes on #tab-entry;
// what a row is comes from the page's adapter, window.FolderRowsAdapter:
//
//   readFolder(fileList) -> Promise<{ rows, summary, warnings }>
//       rows: [{ relativePath, files: File[], primary: File, notes: string[], cells: string[],
//                sampleHint, readable, status?, statusKind?, item: {extra create-datasets fields} }]
//   ingestTargets(row, fileMfids: Map<filename, fileMfid>, sent: File[]) -> fileMfid[]
//       which files to request ingestion for once a row's uploads finished
//   uploadedLabel(row) -> status text for a finished row (optional)
//   sha256(file) -> Promise<hex>   checksum of a row's primary file, to reuse its dataset
//
// Direct-to-storage uploads come from window.CrucibleUpload.

function frPageConfig() {
    const d = document.getElementById('tab-entry')?.dataset || {};
    let logbookCols = [];
    try { logbookCols = JSON.parse(d.logbookCols || '[]'); } catch {}
    return {
        apiBase: d.apiBase || '',
        csv: d.csv || '',
        ingestor: d.ingestor || '',
        rowNoun: d.rowNoun || 'file',
        logbookCols,
    };
}

const FR_API = (path) => `${frPageConfig().apiBase}/api/${path}`;
const FR_UPLOAD_WORKERS = 2;

// One entry per row (see the adapter contract above) plus the upload state: include, sample,
// query, status, statusKind, datasetMfid, hubUrl, done, outcome, sha256, toSend.
let frRows = [];
let frBusy = false;

document.addEventListener('DOMContentLoaded', async () => {
    await loadUserState();
});

registerLogoutReset(() => {
    frRows = [];
    const input = document.getElementById('fr-folder');
    if (input) input.value = '';
    document.getElementById('fr-folder-status').textContent = '';
    renderFolderWarnings([]);
    renderFrTable();
});

function frIngestor() {
    return frPageConfig().ingestor;
}

function plural(n, noun) {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

// ========== Folder selection ==========

async function frFolderSelected(fileList) {
    const statusEl = document.getElementById('fr-folder-status');
    const adapter = window.FolderRowsAdapter;
    if (!adapter) {
        showAlert('error', 'The page module did not load. Reload the page and try again.');
        return;
    }
    frRows = [];
    renderFrTable();
    renderFolderWarnings([]);
    statusEl.textContent = 'Reading files…';
    try {
        const { rows, summary, warnings } = await adapter.readFolder(Array.from(fileList || []));
        frRows = rows.map(r => ({
            notes: [], cells: [], sampleHint: '', item: {}, status: '', statusKind: '',
            ...r,
            include: r.readable, sample: null, query: '', datasetMfid: '', hubUrl: '', done: false,
        }));
        statusEl.textContent = summary || '';
        renderFolderWarnings(warnings || []);
    } catch (e) {
        statusEl.textContent = '';
        showAlert('error', `Could not read the folder: ${e.message}`);
    }
    renderFrTable();
}

function renderFolderWarnings(warnings) {
    const el = document.getElementById('fr-folder-warnings');
    if (!el) return;
    el.innerHTML = warnings.map(w => `<div class="alert alert-warning" style="margin:6px 0;">${escapeHtml(w)}</div>`).join('');
}

// ========== Table ==========

function renderFrTable() {
    const wrap = document.getElementById('fr-table-wrap');
    const tbody = document.getElementById('fr-table-body');
    wrap.classList.toggle('hidden', !frRows.length);
    tbody.innerHTML = '';
    frRows.forEach((row, i) => tbody.appendChild(buildRow(row, i)));
    updateUploadButton();
}

function buildRow(row, i) {
    const tr = document.createElement('tr');
    tr.dataset.index = i;
    const locked = row.done || frBusy;
    const hint = row.sampleHint || 'Barcode or sample name';
    tr.innerHTML = `
        <td><input type="checkbox" class="fr-include" ${row.include ? 'checked' : ''} ${row.readable && !locked ? '' : 'disabled'}></td>
        <td class="fr-file-cell" title="${escapeHtml(row.relativePath)}" style="overflow-wrap:anywhere;">
            <div>${escapeHtml(row.relativePath).replaceAll('/', '/<wbr>')}</div>
            ${row.notes.map(n => `<div class="info-text">${escapeHtml(n)}</div>`).join('')}
            <div class="fr-hub-link" style="margin-top:4px;"></div>
        </td>
        ${row.cells.map(c => `<td>${escapeHtml(c)}</td>`).join('')}
        <td class="fr-sample-cell">
            <div class="input-row" style="gap:4px;">
                <div class="typeahead" style="flex:1 1 auto; min-width:0;">
                    <input type="text" class="fr-sample-query" placeholder="${escapeHtml(hint)}" autocomplete="off" style="width:100%;" ${locked ? 'disabled' : ''}>
                    <div class="typeahead-results fr-sample-suggest hidden" style="right:auto; min-width:100%; width:max-content; max-width:420px; max-height:260px; overflow-x:hidden;"></div>
                </div>
                <button type="button" class="btn btn-primary fr-sample-lookup" ${locked ? 'disabled' : ''}>Lookup</button>
                <button type="button" class="btn fr-sample-apply" title="Use this sample for every row below that is not uploaded yet (replaces their samples)" ${row.sample && !locked ? '' : 'disabled'}>↓</button>
                <button type="button" class="btn fr-sample-series" title="${escapeHtml(seriesTitle(row))}" ${canFillSeries(row) && !locked ? '' : 'disabled'}>↓+1</button>
            </div>
            <select class="fr-sample-choices hidden" style="margin-top:4px; width:100%;"></select>
            <div class="fr-sample-chosen info-text" style="margin-top:2px;"></div>
        </td>
        <td class="fr-status"></td>`;

    const include = tr.querySelector('.fr-include');
    include.addEventListener('change', () => {
        row.include = include.checked;
        updateUploadButton();
    });

    const query = tr.querySelector('.fr-sample-query');
    query.value = row.query || '';
    const suggest = attachSampleTypeahead(row, tr, query, tr.querySelector('.fr-sample-suggest'));
    const lookup = () => { suggest.close(); frLookupSample(row, tr); };
    tr.querySelector('.fr-sample-lookup').addEventListener('click', lookup);
    query.addEventListener('keydown', (e) => {
        if (suggest.handleKey(e)) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            lookup();
        }
    });
    tr.querySelector('.fr-sample-apply').addEventListener('click', () => frApplyBelow(i));
    tr.querySelector('.fr-sample-series').addEventListener('click', () => frFillSeries(i));

    renderSampleChosen(row, tr);
    renderRowStatus(row, tr);
    return tr;
}

function rowElement(row) {
    const i = frRows.indexOf(row);
    return document.querySelector(`#fr-table-body tr[data-index="${i}"]`);
}

function renderSampleChosen(row, tr) {
    const el = tr.querySelector('.fr-sample-chosen');
    if (row.sample) {
        el.textContent = `✓ ${row.sample.sample_name} (${row.sample.unique_id})`;
        el.style.color = 'var(--color-success, green)';
    } else {
        el.textContent = 'No sample selected';
        el.style.color = 'var(--color-warning, orange)';
    }
    const apply = tr.querySelector('.fr-sample-apply');
    if (apply) apply.disabled = !row.sample || row.done || frBusy;
    const series = tr.querySelector('.fr-sample-series');
    if (series) {
        series.disabled = !canFillSeries(row) || row.done || frBusy;
        series.title = seriesTitle(row);
    }
}

// ========== Sample series ==========

const SERIES_BATCH = 200; // names per resolve-sample-names request (the route's limit)

function sampleSeries(name, count) {
    return (window.FolderRows && window.FolderRows.sampleSeries(name, count)) || [];
}

function canFillSeries(row) {
    return !!(row.sample && sampleSeries(row.sample.sample_name, 1).length);
}

function seriesTitle(row) {
    if (!row.sample) return 'Choose a sample first, then fill the rows below with the next names in its series';
    const next = sampleSeries(row.sample.sample_name, 2);
    return next.length
        ? `Fill the rows below that are not uploaded yet with the next sample names in this project (replaces their samples): ${next.join(', ')}, …`
        : `${row.sample.sample_name} does not end in a number, so there is no series to continue`;
}

// Fills the rows below with the next names in the chosen sample's series, one per row in
// order (TF00235 -> TF00236, TF00237, …), looking each name up in the selected project. Every
// row below that is not uploaded yet is overwritten, so pressing ↓+1 again further down restarts
// the series from there; a name with no (or no unique) sample leaves its row empty.
async function frFillSeries(index) {
    const base = frRows[index].sample;
    if (!base) return;
    const below = frRows.slice(index + 1).filter(r => r.readable && !r.done);
    const names = sampleSeries(base.sample_name, below.length);
    const wanted = below.map((row, k) => ({ row, name: names[k] })).filter(w => w.name);
    if (!wanted.length) {
        showAlert('info', 'There are no rows below to fill.');
        return;
    }
    frBusy = true;
    renderFrTable();
    const found = {};
    const missing = [];
    const ambiguous = [];
    try {
        for (let k = 0; k < wanted.length; k += SERIES_BATCH) {
            const res = await api(FR_API('resolve-sample-names'), 'POST', { names: wanted.slice(k, k + SERIES_BATCH).map(w => w.name) });
            Object.assign(found, res.samples || {});
            missing.push(...(res.missing || []));
            ambiguous.push(...(res.ambiguous || []));
        }
    } catch (e) {
        frBusy = false;
        renderFrTable();
        showAlert('error', `Sample lookup failed: ${e.message}`);
        return;
    }
    frBusy = false;
    let filled = 0;
    for (const w of wanted) {
        w.row.sample = found[w.name] || null;
        w.row.query = w.name;
        if (w.row.sample) filled++;
    }
    renderFrTable();
    const list = (xs) => xs.slice(0, 5).join(', ') + (xs.length > 5 ? `, … (${xs.length})` : '');
    const parts = [`Filled ${plural(filled, 'row')} from ${base.sample_name}'s series`];
    if (missing.length) parts.push(`not in this project: ${list(missing)}`);
    if (ambiguous.length) parts.push(`more than one sample named ${list(ambiguous)}`);
    showAlert(missing.length || ambiguous.length ? (filled ? 'info' : 'error') : 'success', parts.join('; ') + '.', { durationMs: 10000 });
}

function setRowStatus(row, text, kind) {
    row.status = text;
    row.statusKind = kind;
    const tr = rowElement(row);
    if (tr) renderRowStatus(row, tr);
}

function renderRowStatus(row, tr) {
    const cell = tr.querySelector('.fr-status');
    cell.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = row.status || '';
    if (row.statusKind === 'error') span.style.color = 'var(--color-error, #c62828)';
    if (row.statusKind === 'done') span.style.color = 'var(--color-success, green)';
    cell.appendChild(span);

    // The Hub link sits under the file name so it is visible without scrolling sideways.
    const linkEl = tr.querySelector('.fr-hub-link');
    linkEl.innerHTML = '';
    if (row.hubUrl && /^(https?:\/\/|\/)/i.test(row.hubUrl)) {
        const a = document.createElement('a');
        a.href = row.hubUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.style.fontWeight = '600';
        a.style.wordBreak = 'normal';
        a.textContent = 'View in Crucible Hub ↗';
        linkEl.appendChild(a);
    }
}

// ========== Sample autofill ==========

const SUGGEST_MIN_CHARS = 3;
const SUGGEST_DELAY_MS = 250;

// Suggests project samples while typing (same search as Lookup). Returns {close, handleKey};
// handleKey(e) returns true when it consumed the key (arrow navigation, Enter on a suggestion).
function attachSampleTypeahead(row, tr, input, box) {
    let timer = null;
    let seq = 0;
    let items = [];
    let active = -1;

    const close = () => {
        clearTimeout(timer);
        seq++;
        items = [];
        active = -1;
        box.classList.add('hidden');
        box.innerHTML = '';
    };
    const pick = (sample) => {
        close();
        input.value = sample.sample_name;
        row.query = input.value;
        selectSample(row, sample);
    };
    const highlight = () => {
        box.querySelectorAll('.typeahead-item').forEach((el, k) => {
            el.style.background = k === active ? '#edf2f7' : '';
        });
    };
    const render = () => {
        if (!items.length) {
            box.innerHTML = '<div class="typeahead-item" style="color:#718096; cursor:default;">No matching samples</div>';
            box.classList.remove('hidden');
            return;
        }
        box.innerHTML = items.map((s) =>
            `<button type="button" class="typeahead-item" style="white-space:normal;">${escapeHtml(s.sample_name)}`
            + `<div style="color:#718096; font-size:12px;">${escapeHtml(s.sample_type || 'sample')} · ${escapeHtml(s.unique_id)}</div></button>`
        ).join('');
        box.classList.remove('hidden');
        box.querySelectorAll('button.typeahead-item').forEach((btn, k) => {
            // mousedown, so the pick happens before the input loses focus
            btn.addEventListener('mousedown', (e) => { e.preventDefault(); pick(items[k]); });
        });
        highlight();
    };

    input.addEventListener('input', () => {
        row.query = input.value;
        const q = input.value.trim();
        clearTimeout(timer);
        if (q.length < SUGGEST_MIN_CHARS) { close(); return; }
        timer = setTimeout(async () => {
            const mine = ++seq;
            try {
                const res = await api(FR_API('search-samples'), 'POST', { q });
                if (mine !== seq) return; // a newer keystroke won
                items = res.samples || [];
                active = items.length ? 0 : -1;
                render();
            } catch {
                if (mine === seq) close(); // stay quiet while typing; Lookup reports errors
            }
        }, SUGGEST_DELAY_MS);
    });
    input.addEventListener('blur', () => setTimeout(close, 150));

    const handleKey = (e) => {
        if (box.classList.contains('hidden')) return false;
        if (e.key === 'Escape') { close(); e.preventDefault(); return true; }
        if (!items.length) return false;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
            highlight();
            e.preventDefault();
            return true;
        }
        if (e.key === 'Enter' && active >= 0) {
            e.preventDefault();
            pick(items[active]);
            return true;
        }
        return false;
    };
    return { close, handleKey };
}

function selectSample(row, sample) {
    row.sample = sample;
    const tr = rowElement(row);
    if (!tr) return;
    tr.querySelector('.fr-sample-choices').classList.add('hidden');
    renderSampleChosen(row, tr);
    updateUploadButton();
}

async function frLookupSample(row, tr) {
    const q = tr.querySelector('.fr-sample-query').value.trim()
        || row.sampleHintQuery || '';
    if (!q) {
        showAlert('error', 'Enter a barcode or a sample name');
        return;
    }
    const choices = tr.querySelector('.fr-sample-choices');
    choices.classList.add('hidden');
    try {
        const res = await api(FR_API('search-samples'), 'POST', { q });
        const samples = res.samples || [];
        if (!samples.length) {
            showAlert('info', `No sample matching "${q}" in this project`);
            return;
        }
        // Name search is fuzzy; a single exact (case-insensitive) name or barcode match wins.
        const exact = samples.filter(s => s.unique_id === q
            || (s.sample_name || '').toLowerCase() === q.toLowerCase());
        if (samples.length === 1 || exact.length === 1) {
            selectSample(row, samples.length === 1 ? samples[0] : exact[0]);
            return;
        }
        choices.innerHTML = `<option value="">${samples.length} matches — choose one…</option>`
            + samples.map((s, k) => `<option value="${k}">${escapeHtml(s.sample_name)} (${escapeHtml(s.unique_id)})${s.sample_type ? ' — ' + escapeHtml(s.sample_type) : ''}</option>`).join('');
        choices.classList.remove('hidden');
        choices.onchange = () => {
            if (choices.value !== '') selectSample(row, samples[Number(choices.value)]);
        };
    } catch (e) {
        showAlert('error', e.message);
    }
}

// Gives every row below that is not uploaded yet this row's sample, replacing what they had,
// so pressing ↓ again further down takes over from there.
function frApplyBelow(index) {
    const sample = frRows[index].sample;
    if (!sample) return;
    let n = 0;
    for (const row of frRows.slice(index + 1)) {
        if (!row.done && row.readable) {
            row.sample = sample;
            row.query = sample.sample_name;
            n++;
        }
    }
    renderFrTable();
    showAlert('success', `Applied ${sample.sample_name} to ${n} row(s)`);
}

function frToggleAll(checked) {
    for (const row of frRows) {
        if (row.readable && !row.done) row.include = checked;
    }
    renderFrTable();
}

function pendingRows() {
    return frRows.filter(r => r.include && r.readable && !r.done);
}

function updateUploadButton() {
    const btn = document.getElementById('fr-upload-btn');
    const summary = document.getElementById('fr-upload-summary');
    const noun = frPageConfig().rowNoun;
    const rows = pendingRows();
    const missing = rows.filter(r => !r.sample).length;
    btn.disabled = frBusy || !rows.length || missing > 0;
    if (!frRows.length) summary.textContent = '';
    else if (!rows.length) summary.textContent = `No ${noun}s selected for upload.`;
    else if (missing) summary.textContent = `${missing} of ${plural(rows.length, noun)} still need a sample.`;
    else summary.textContent = `${plural(rows.length, noun)} ready to upload.`;
}

// ========== Upload ==========

function frUpload() {
    const rows = pendingRows();
    if (!rows.length || rows.some(r => !r.sample)) {
        updateUploadButton();
        return;
    }
    const noun = frPageConfig().rowNoun;
    const body = `<p>One dataset will be created per ${noun}, linked to the sample in its row:</p>`
        + '<table class="preview-table"><thead><tr><th>Files</th><th>Sample</th></tr></thead><tbody>'
        + rows.map(r => `<tr><td>${escapeHtml(r.relativePath)}${r.notes.map(n => `<br><span class="info-text">${escapeHtml(n)}</span>`).join('')}</td><td>${escapeHtml(r.sample.sample_name)}</td></tr>`).join('')
        + '</tbody></table>';
    showModal('Confirm Upload', body, () => doFrUpload(rows), `Upload ${plural(rows.length, noun)}`);
}

async function doFrUpload(rows) {
    if (!window.CrucibleUpload || !window.FolderRowsAdapter) {
        showAlert('error', 'The upload module did not load. Reload the page and try again.');
        return;
    }
    const adapter = window.FolderRowsAdapter;
    frBusy = true;
    renderFrTable();
    const releaseGuard = beginUploadTabGuard();
    const progressEl = document.getElementById('upload-progress');
    const progress = renderSingleUploadProgress(progressEl, { label: 'Checking files', detail: 'Computing checksums…' });
    const totalBytes = rows.reduce((sum, r) => sum + r.primary.size, 0) || 1;

    try {
        // 1. Checksums of each row's primary file, so a re-upload reuses its dataset.
        let hashed = 0;
        for (const row of rows) {
            setRowStatus(row, 'Checking…', '');
            row.sha256 = await adapter.sha256(row.primary);
            hashed += row.primary.size;
            progress.update({ label: 'Checking files', detail: row.relativePath, percent: (100 * hashed) / totalBytes });
        }

        // 2. Datasets: every sample is validated server-side before anything is created.
        progress.update({ label: 'Creating datasets', detail: `${rows.length} dataset(s)`, percent: 0 });
        let created;
        try {
            created = await api(FR_API('create-datasets'), 'POST', {
                comment: document.getElementById('fr-comment').value.trim(),
                items: rows.map((r, k) => ({
                    row: k,
                    relative_path: r.relativePath,
                    sha256: r.sha256,
                    sample_unique_id: r.sample.unique_id,
                    ...r.item,
                })),
            });
        } catch (e) {
            for (const p of (e.data && e.data.rows) || []) {
                if (rows[p.row]) setRowStatus(rows[p.row], p.error, 'error');
            }
            for (const row of rows) if (row.status === 'Checking…') setRowStatus(row, '', '');
            throw e;
        }

        // 3. Files the dataset does not hold yet, straight to storage; then ingestion for the
        //    files the page's adapter names.
        const queue = [];
        for (const res of created.results || []) {
            const row = rows[res.row];
            if (!row) continue;
            if (!res.ok) {
                row.outcome = 'failed';
                setRowStatus(row, res.error || 'Dataset could not be created', 'error');
                continue;
            }
            row.datasetMfid = res.dataset_mfid;
            row.hubUrl = res.hub_url || hubDatasetUrl(res.dataset_mfid);
            row.fileMfids = new Map(Object.entries(res.present_files || {}));
            row.toSend = row.files.filter(f => !row.fileMfids.has(f.name));
            if (!row.toSend.length) {
                row.done = true;
                row.outcome = 'skipped';
                setRowStatus(row, 'Already in Crucible (skipped)', 'done');
            } else {
                setRowStatus(row, res.reused ? 'Queued (existing dataset)' : 'Queued', '');
                queue.push(row);
            }
        }

        const rowBytes = (r) => r.toSend.reduce((sum, f) => sum + f.size, 0);
        const uploadTotal = queue.reduce((sum, r) => sum + rowBytes(r), 0) || 1;
        const sent = new Map();
        const report = (row) => {
            let done = 0;
            for (const v of sent.values()) done += v;
            progress.update({ label: `Uploading ${plural(queue.length, frPageConfig().rowNoun)}`, detail: row.relativePath, percent: (100 * done) / uploadTotal });
        };
        let next = 0;
        const worker = async () => {
            while (next < queue.length) {
                const row = queue[next++];
                setRowStatus(row, 'Uploading…', '');
                const fileSent = new Map();
                const results = await window.CrucibleUpload.uploadFiles({
                    datasetMfid: row.datasetMfid,
                    files: row.toSend,
                    onProgress: (file, p) => {
                        fileSent.set(file, Math.min(file.size, p.uploadedBytes || 0));
                        sent.set(row, [...fileSent.values()].reduce((a, b) => a + b, 0));
                        report(row);
                    },
                });
                const failed = results.filter(r => !r.ok);
                for (const r of results) if (r.ok && r.record) row.fileMfids.set(r.file.name, r.record.mfid);
                if (failed.length) {
                    row.outcome = 'failed';
                    setRowStatus(row, failed.map(r => `Upload of ${r.file.name} failed: ${r.error}`).join('; '), 'error');
                    continue;
                }
                row.done = true;
                row.outcome = 'uploaded';
                sent.set(row, rowBytes(row));
                const notRequested = [];
                for (const fileMfid of adapter.ingestTargets(row, row.fileMfids, row.toSend)) {
                    try {
                        await window.CrucibleUpload.requestIngestion({ datasetMfid: row.datasetMfid, fileMfid, ingestionClass: frIngestor() });
                    } catch (e) {
                        notRequested.push(e.message);
                    }
                }
                if (notRequested.length) setRowStatus(row, `Uploaded; ingestion not requested: ${notRequested.join('; ')}`, 'error');
                else setRowStatus(row, (adapter.uploadedLabel && adapter.uploadedLabel(row)) || 'Uploaded', 'done');
            }
        };
        await Promise.all(Array.from({ length: Math.min(FR_UPLOAD_WORKERS, queue.length) }, worker));

        const { kind, label, message } = frUploadSummary(rows);
        progress.update({ label, detail: message, percent: 100, isDone: true });
        showAlert(kind, message, { durationMs: 10000 });
    } catch (e) {
        showAlert('error', `Upload failed: ${e.message}`);
        if (progressEl) progressEl.innerHTML = '';
    } finally {
        releaseGuard();
        frBusy = false;
        renderFrTable();
    }
}

// Final message that says what actually happened: new uploads, rows that were already in
// Crucible (same checksum, so skipped), and failures.
function frUploadSummary(rows) {
    const n = (outcome) => rows.filter(r => r.outcome === outcome).length;
    const uploaded = n('uploaded');
    const skipped = n('skipped');
    const failed = rows.length - uploaded - skipped;
    const files = (k) => plural(k, frPageConfig().rowNoun);

    if (!failed && !skipped) {
        return { kind: 'success', label: 'Upload finished', message: `${files(uploaded)} uploaded.` };
    }
    if (!failed && !uploaded) {
        return {
            kind: 'info', label: 'Nothing new to upload',
            message: skipped === 1
                ? `This ${frPageConfig().rowNoun} already existed in Crucible; nothing was uploaded again.`
                : `All ${files(skipped)} already existed in Crucible; nothing was uploaded again.`,
        };
    }
    const parts = [];
    if (skipped) parts.push(`${files(skipped)} already existed in Crucible and ${skipped === 1 ? 'was' : 'were'} skipped`);
    if (uploaded) parts.push(`${files(uploaded)} uploaded`);
    if (failed) parts.push(`${files(failed)} failed (see the Status column)`);
    const message = parts.join('; ').replace(/^./, c => c.toUpperCase()) + '.';
    return { kind: failed ? 'error' : 'success', label: failed ? 'Upload finished with errors' : 'Upload finished', message };
}

// ========== Logbook ==========


function recentLimit() {
    return encodeURIComponent(document.getElementById('recent-limit')?.value || '100');
}

function setRecentLoading(isLoading) {
    document.getElementById('recent-loading')?.classList.toggle('hidden', !isLoading);
    for (const id of ['recent-fetch-btn', 'recent-export-btn']) {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = isLoading;
    }
}

async function fetchRecentDatasets() {
    setRecentLoading(true);
    try {
        const res = await api(`${FR_API('recent-datasets')}?limit=${recentLimit()}`);
        const rows = res.rows || [];
        const tbody = document.getElementById('recent-table-body');
        tbody.innerHTML = rows.length
            ? rows.map((r, i) => `<tr style="background:${i % 2 === 0 ? '#ffffff' : '#f2f2f2'}">`
                + frPageConfig().logbookCols.map(c => `<td>${escapeHtml(String(r[c] ?? ''))}</td>`).join('') + '</tr>').join('')
            : `<tr><td colspan="${frPageConfig().logbookCols.length}">No datasets found.</td></tr>`;
    } catch (e) {
        showAlert('error', `Failed to load recent datasets: ${e.message}`);
    } finally {
        setRecentLoading(false);
    }
}

async function exportRecentDatasets() {
    try {
        const base = (typeof BASE_URL !== 'undefined' ? BASE_URL : '');
        const res = await fetch(`${base}${FR_API(`recent-datasets/${frPageConfig().csv}`)}?limit=${recentLimit()}`);
        if (!res.ok) {
            let msg = 'Export failed';
            try { msg = (await res.json()).error || msg; } catch {}
            throw new Error(msg);
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = frPageConfig().csv;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showAlert('success', 'CSV downloaded');
    } catch (e) {
        showAlert('error', e.message);
    }
}
