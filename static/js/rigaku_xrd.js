// Rigaku SmartLab folder uploads (B30 XRD-120 .ras, Inorganic XRD .rasx): one dataset per scan,
// each linked to the sample chosen in its row. On .rasx pages a 2D detector image recorded with
// a scan (same start time) is uploaded into that scan's dataset. The header readers and SHA-256
// come from window.RigakuXrd (frontend/src/rigaku_xrd), direct-to-storage uploads from
// window.CrucibleUpload. Page settings are data-* attributes on #tab-entry.

function xrdPageConfig() {
    const d = document.getElementById('tab-entry')?.dataset || {};
    return {
        apiBase: d.apiBase || '/b30-xrd120',
        extension: d.extension || '.ras',
        images: d.images === 'true',
        csv: d.csv || 'b30_xrd120_recent_datasets.csv',
        ingestor: d.ingestor || 'RigakuSmartLab120Ingestor',
    };
}

const XRD_API = (path) => `${xrdPageConfig().apiBase}/api/${path}`;
const XRD_UPLOAD_WORKERS = 2;

// One entry per scan file: { file, relativePath, summary, imageFile, imageRelativePath, include,
// sample, status, statusKind, datasetMfid, hubUrl, done }. Images that matched no scan get a
// row too (summary null), so the user sees they were not uploaded.
let xrdRows = [];
let xrdBusy = false;

document.addEventListener('DOMContentLoaded', async () => {
    await loadUserState();
});

registerLogoutReset(() => {
    xrdRows = [];
    const input = document.getElementById('xrd-folder');
    if (input) input.value = '';
    renderXrdTable();
});

function xrdIngestor() {
    return xrdPageConfig().ingestor;
}

// ========== Folder selection ==========

async function xrdFolderSelected(fileList) {
    const statusEl = document.getElementById('xrd-folder-status');
    if (!window.RigakuXrd) {
        showAlert('error', 'The XRD module did not load. Reload the page and try again.');
        return;
    }
    const { extension, images } = xrdPageConfig();
    const { ras, ignored } = window.RigakuXrd.listRasFiles(fileList || [], extension);
    xrdRows = ras.map(({ file, relativePath }) => ({
        file, relativePath, summary: null, imageFile: null, imageRelativePath: '', include: true, sample: null,
        status: 'Reading…', statusKind: '', datasetMfid: '', hubUrl: '', done: false,
    }));
    const ignoredNote = ignored.length ? `${ignored.length} other file(s) ignored` : '';
    statusEl.textContent = ras.length
        ? `${ras.length} ${extension} file(s) found${ignoredNote ? `, ${ignoredNote}` : ''}.`
        : `No ${extension} files in this folder${ignoredNote ? ` (${ignoredNote})` : ''}.`;
    renderXrdTable();

    const read = extension === '.rasx' ? window.RigakuXrd.readRasxSummary : window.RigakuXrd.readRasSummary;
    const summaries = await Promise.all(xrdRows.map(async (row) => {
        try {
            return { summary: await read(row.file) };
        } catch (e) {
            return { error: e.message };
        }
    }));

    // .rasx: a 2D detector image travels with the scan it was recorded with.
    let pairing = null;
    if (extension === '.rasx') pairing = window.RigakuXrd.pairRasxImages(summaries.map(r => r.summary || null));
    const rows = [];
    xrdRows.forEach((row, i) => {
        const { summary, error } = summaries[i];
        if (summary && summary.kind === 'image') return; // attached below, or listed as unpaired
        row.summary = summary || null;
        if (error) {
            row.include = false;
            row.status = `Could not read: ${error}`;
            row.statusKind = 'error';
        } else if (!summary) {
            row.include = false;
            row.status = `Not a readable ${extension} file`;
            row.statusKind = 'error';
        } else {
            row.status = '';
            const img = pairing && pairing.imageFor.get(i);
            if (img !== undefined && images) {
                row.imageFile = xrdRows[img].file;
                row.imageRelativePath = xrdRows[img].relativePath;
            }
        }
        rows.push(row);
    });
    for (const i of (pairing ? pairing.unpairedImages : [])) {
        const row = xrdRows[i];
        row.include = false;
        row.status = '2D image with no matching scan in this folder; not uploaded';
        row.statusKind = 'error';
        rows.push(row);
    }
    xrdRows = rows;
    renderXrdTable();
}

// ========== Table ==========

function fmtRange(s) {
    if (!s || s.startDeg === null || s.stopDeg === null) return '';
    const step = s.stepDeg !== null ? ` (step ${s.stepDeg})` : '';
    return `${s.startDeg} – ${s.stopDeg}${step}`;
}

function fmtStart(s) {
    return s && s.scanStart ? s.scanStart.replace('T', ' ') : '';
}

function renderXrdTable() {
    const wrap = document.getElementById('xrd-table-wrap');
    const tbody = document.getElementById('xrd-table-body');
    wrap.classList.toggle('hidden', !xrdRows.length);
    tbody.innerHTML = '';
    xrdRows.forEach((row, i) => tbody.appendChild(buildRow(row, i)));
    updateUploadButton();
}

function buildRow(row, i) {
    const tr = document.createElement('tr');
    tr.dataset.index = i;
    const s = row.summary;
    const readable = !!s;
    const locked = row.done || xrdBusy;

    const hint = s && s.sampleName ? `In file: ${s.sampleName}` : 'Barcode or sample name';
    tr.innerHTML = `
        <td><input type="checkbox" class="xrd-include" ${row.include ? 'checked' : ''} ${readable && !locked ? '' : 'disabled'}></td>
        <td class="xrd-file-cell" title="${escapeHtml(row.relativePath)}" style="overflow-wrap:anywhere;">
            <div>${escapeHtml(row.relativePath).replaceAll('/', '/<wbr>')}</div>
            ${row.imageFile ? `<div class="info-text" title="${escapeHtml(row.imageRelativePath)}">+ 2D image: ${escapeHtml(row.imageFile.name)}</div>` : ''}
            <div class="xrd-hub-link" style="margin-top:4px;"></div>
        </td>
        <td style="white-space:nowrap;">${escapeHtml(fmtStart(s))}</td>
        <td>${escapeHtml(s ? s.scanAxis : '')}${s && s.scanCount > 1 ? ` <em>(${s.scanCount} scans)</em>` : ''}</td>
        <td style="white-space:nowrap;">${escapeHtml(fmtRange(s))}</td>
        <td>${escapeHtml(s ? s.optics : '')}</td>
        <td class="xrd-sample-cell">
            <div class="input-row" style="gap:4px;">
                <div class="typeahead" style="flex:1 1 auto; min-width:0;">
                    <input type="text" class="xrd-sample-query" placeholder="${escapeHtml(hint)}" autocomplete="off" style="width:100%;" ${locked ? 'disabled' : ''}>
                    <div class="typeahead-results xrd-sample-suggest hidden" style="right:auto; min-width:100%; width:max-content; max-width:420px; max-height:260px; overflow-x:hidden;"></div>
                </div>
                <button type="button" class="btn btn-primary xrd-sample-lookup" ${locked ? 'disabled' : ''}>Lookup</button>
                <button type="button" class="btn xrd-sample-apply" title="Use this sample for every row below that has none" ${row.sample && !locked ? '' : 'disabled'}>↓</button>
            </div>
            <select class="xrd-sample-choices hidden" style="margin-top:4px; width:100%;"></select>
            <div class="xrd-sample-chosen info-text" style="margin-top:2px;"></div>
        </td>
        <td class="xrd-status"></td>`;

    const include = tr.querySelector('.xrd-include');
    include.addEventListener('change', () => {
        row.include = include.checked;
        updateUploadButton();
    });

    const query = tr.querySelector('.xrd-sample-query');
    query.value = row.query || '';
    const suggest = attachSampleTypeahead(row, tr, query, tr.querySelector('.xrd-sample-suggest'));
    const lookup = () => { suggest.close(); xrdLookupSample(row, tr); };
    tr.querySelector('.xrd-sample-lookup').addEventListener('click', lookup);
    query.addEventListener('keydown', (e) => {
        if (suggest.handleKey(e)) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            lookup();
        }
    });
    tr.querySelector('.xrd-sample-apply').addEventListener('click', () => xrdApplyBelow(i));

    renderSampleChosen(row, tr);
    renderRowStatus(row, tr);
    return tr;
}

function rowElement(row) {
    const i = xrdRows.indexOf(row);
    return document.querySelector(`#xrd-table-body tr[data-index="${i}"]`);
}

function renderSampleChosen(row, tr) {
    const el = tr.querySelector('.xrd-sample-chosen');
    if (row.sample) {
        el.textContent = `✓ ${row.sample.sample_name} (${row.sample.unique_id})`;
        el.style.color = 'var(--color-success, green)';
    } else {
        el.textContent = 'No sample selected';
        el.style.color = 'var(--color-warning, orange)';
    }
    const apply = tr.querySelector('.xrd-sample-apply');
    if (apply) apply.disabled = !row.sample || row.done || xrdBusy;
}

function setRowStatus(row, text, kind) {
    row.status = text;
    row.statusKind = kind;
    const tr = rowElement(row);
    if (tr) renderRowStatus(row, tr);
}

function renderRowStatus(row, tr) {
    const cell = tr.querySelector('.xrd-status');
    cell.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = row.status || '';
    if (row.statusKind === 'error') span.style.color = 'var(--color-error, #c62828)';
    if (row.statusKind === 'done') span.style.color = 'var(--color-success, green)';
    cell.appendChild(span);

    // The Hub link sits under the file name so it is visible without scrolling sideways.
    const linkEl = tr.querySelector('.xrd-hub-link');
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
                const res = await api(XRD_API('search-samples'), 'POST', { q });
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
    tr.querySelector('.xrd-sample-choices').classList.add('hidden');
    renderSampleChosen(row, tr);
    updateUploadButton();
}

async function xrdLookupSample(row, tr) {
    const q = tr.querySelector('.xrd-sample-query').value.trim()
        || (row.summary && row.summary.sampleName) || '';
    if (!q) {
        showAlert('error', 'Enter a barcode or a sample name');
        return;
    }
    const choices = tr.querySelector('.xrd-sample-choices');
    choices.classList.add('hidden');
    try {
        const res = await api(XRD_API('search-samples'), 'POST', { q });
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

function xrdApplyBelow(index) {
    const sample = xrdRows[index].sample;
    if (!sample) return;
    let n = 0;
    for (const row of xrdRows.slice(index + 1)) {
        if (!row.sample && !row.done && row.summary) {
            row.sample = sample;
            n++;
        }
    }
    renderXrdTable();
    showAlert('success', `Applied ${sample.sample_name} to ${n} row(s)`);
}

function xrdToggleAll(checked) {
    for (const row of xrdRows) {
        if (row.summary && !row.done) row.include = checked;
    }
    renderXrdTable();
}

function pendingRows() {
    return xrdRows.filter(r => r.include && r.summary && !r.done);
}

function updateUploadButton() {
    const btn = document.getElementById('xrd-upload-btn');
    const summary = document.getElementById('xrd-upload-summary');
    const rows = pendingRows();
    const missing = rows.filter(r => !r.sample).length;
    btn.disabled = xrdBusy || !rows.length || missing > 0;
    if (!xrdRows.length) summary.textContent = '';
    else if (!rows.length) summary.textContent = 'No files selected for upload.';
    else if (missing) summary.textContent = `${missing} of ${rows.length} selected file(s) still need a sample.`;
    else summary.textContent = `${rows.length} file(s) ready to upload.`;
}

// ========== Upload ==========

function xrdUpload() {
    const rows = pendingRows();
    if (!rows.length || rows.some(r => !r.sample)) {
        updateUploadButton();
        return;
    }
    const body = '<p>One dataset will be created per scan, linked to the sample in its row:</p>'
        + '<table class="preview-table"><thead><tr><th>File</th><th>Sample</th></tr></thead><tbody>'
        + rows.map(r => `<tr><td>${escapeHtml(r.relativePath)}${r.imageFile ? `<br><span class="info-text">+ 2D image ${escapeHtml(r.imageFile.name)}</span>` : ''}</td><td>${escapeHtml(r.sample.sample_name)}</td></tr>`).join('')
        + '</tbody></table>';
    showModal('Confirm Upload', body, () => doXrdUpload(rows), `Upload ${rows.length} scan(s)`);
}

async function doXrdUpload(rows) {
    if (!window.CrucibleUpload || !window.RigakuXrd) {
        showAlert('error', 'The upload module did not load. Reload the page and try again.');
        return;
    }
    xrdBusy = true;
    renderXrdTable();
    const releaseGuard = beginUploadTabGuard();
    const progressEl = document.getElementById('upload-progress');
    const progress = renderSingleUploadProgress(progressEl, { label: 'Checking files', detail: 'Computing checksums…' });
    const totalBytes = rows.reduce((sum, r) => sum + r.file.size, 0) || 1;

    try {
        // 1. Checksums, so a re-upload of the same file reuses its dataset.
        let hashed = 0;
        for (const row of rows) {
            setRowStatus(row, 'Checking…', '');
            row.sha256 = await window.RigakuXrd.computeBlobSha256(row.file);
            hashed += row.file.size;
            progress.update({ label: 'Checking files', detail: row.relativePath, percent: (100 * hashed) / totalBytes });
        }

        // 2. Datasets: every sample is validated server-side before anything is created.
        progress.update({ label: 'Creating datasets', detail: `${rows.length} dataset(s)`, percent: 0 });
        let created;
        try {
            created = await api(XRD_API('create-datasets'), 'POST', {
                comment: document.getElementById('xrd-comment').value.trim(),
                items: rows.map((r, k) => ({
                    row: k,
                    filename: r.file.name,
                    relative_path: r.relativePath,
                    image_filename: r.imageFile ? r.imageFile.name : '',
                    sha256: r.sha256,
                    sample_unique_id: r.sample.unique_id,
                    scan_start: r.summary.scanStartUtc || r.summary.scanStart,
                })),
            });
        } catch (e) {
            for (const p of (e.data && e.data.rows) || []) {
                if (rows[p.row]) setRowStatus(rows[p.row], p.error, 'error');
            }
            for (const row of rows) if (row.status === 'Checking…') setRowStatus(row, '', '');
            throw e;
        }

        // 3. Files, straight to storage, with ingestion requested for each one.
        const results = created.results || [];
        const queue = [];
        for (const res of results) {
            const row = rows[res.row];
            if (!row) continue;
            if (!res.ok) {
                row.outcome = 'failed';
                setRowStatus(row, res.error || 'Dataset could not be created', 'error');
                continue;
            }
            row.datasetMfid = res.dataset_mfid;
            row.hubUrl = res.hub_url || hubDatasetUrl(res.dataset_mfid);
            // Only what the dataset does not hold yet is sent (a scan, its image, or both).
            row.toSend = [row.file];
            if (res.file_present) row.toSend = [];
            if (row.imageFile && !res.image_present) row.toSend.push(row.imageFile);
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
            progress.update({ label: `Uploading ${queue.length} file(s)`, detail: row.relativePath, percent: (100 * done) / uploadTotal });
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
                    ingestion: () => ({ requested: true, ingestionClass: xrdIngestor() }),
                    onProgress: (file, p) => {
                        fileSent.set(file, Math.min(file.size, p.uploadedBytes || 0));
                        sent.set(row, [...fileSent.values()].reduce((a, b) => a + b, 0));
                        report(row);
                    },
                });
                const failed = results.filter(r => !r.ok);
                const notIngested = results.filter(r => r.ok && r.ingestionError);
                const label = (r) => (r.file && r.file.name) || r.name || 'file';
                if (failed.length) {
                    row.outcome = 'failed';
                    setRowStatus(row, failed.map(r => `Upload of ${label(r)} failed: ${r.error}`).join('; '), 'error');
                } else if (notIngested.length) {
                    row.done = true;
                    row.outcome = 'uploaded';
                    setRowStatus(row, `Uploaded; ingestion not requested: ${notIngested.map(r => r.ingestionError).join('; ')}`, 'error');
                } else {
                    row.done = true;
                    row.outcome = 'uploaded';
                    sent.set(row, rowBytes(row));
                    setRowStatus(row, row.toSend.length > 1 ? 'Uploaded (scan + 2D image)' : 'Uploaded', 'done');
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(XRD_UPLOAD_WORKERS, queue.length) }, worker));

        const { kind, label, message } = xrdUploadSummary(rows);
        progress.update({ label, detail: message, percent: 100, isDone: true });
        showAlert(kind, message, { durationMs: 10000 });
    } catch (e) {
        showAlert('error', `Upload failed: ${e.message}`);
        if (progressEl) progressEl.innerHTML = '';
    } finally {
        releaseGuard();
        xrdBusy = false;
        renderXrdTable();
    }
}

// Final message that says what actually happened: new uploads, files that were already in
// Crucible (same checksum, so skipped), and failures.
function xrdUploadSummary(rows) {
    const n = (outcome) => rows.filter(r => r.outcome === outcome).length;
    const uploaded = n('uploaded');
    const skipped = n('skipped');
    const failed = rows.length - uploaded - skipped;
    const files = (k) => `${k} file${k === 1 ? '' : 's'}`;

    if (!failed && !skipped) {
        return { kind: 'success', label: 'Upload finished', message: `${files(uploaded)} uploaded.` };
    }
    if (!failed && !uploaded) {
        return {
            kind: 'info', label: 'Nothing new to upload',
            message: skipped === 1
                ? 'This file already existed in Crucible; nothing was uploaded again.'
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

const XRD_LOGBOOK_COLS = ['Date', 'User', 'Sample', 'File', 'Scan Axis', 'Range (°)', 'Optics', 'Operator', 'Comment'];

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
        const res = await api(`${XRD_API('recent-datasets')}?limit=${recentLimit()}`);
        const rows = res.rows || [];
        const tbody = document.getElementById('recent-table-body');
        tbody.innerHTML = rows.length
            ? rows.map((r, i) => `<tr style="background:${i % 2 === 0 ? '#ffffff' : '#f2f2f2'}">`
                + XRD_LOGBOOK_COLS.map(c => `<td>${escapeHtml(String(r[c] ?? ''))}</td>`).join('') + '</tr>').join('')
            : `<tr><td colspan="${XRD_LOGBOOK_COLS.length}">No datasets found.</td></tr>`;
    } catch (e) {
        showAlert('error', `Failed to load recent datasets: ${e.message}`);
    } finally {
        setRecentLoading(false);
    }
}

async function exportRecentDatasets() {
    try {
        const base = (typeof BASE_URL !== 'undefined' ? BASE_URL : '');
        const res = await fetch(`${base}${XRD_API(`recent-datasets/${xrdPageConfig().csv}`)}?limit=${recentLimit()}`);
        if (!res.ok) {
            let msg = 'Export failed';
            try { msg = (await res.json()).error || msg; } catch {}
            throw new Error(msg);
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = xrdPageConfig().csv;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showAlert('success', 'CSV downloaded');
    } catch (e) {
        showAlert('error', e.message);
    }
}
