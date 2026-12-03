// B30 GC-EC upload script: one GC set (folder) plus an optional EC (.mpt) file per upload.

let currentPrimarySample = null;
let currentPreviewPacket = null;
let currentPreviewPrepareData = null;

document.addEventListener('DOMContentLoaded', async () => {
    await loadUserState();
    await populatePrinterSelect('printer-select');
});

// ========== Primary Sample Handling ==========

async function lookupPrimarySample() {
    const val = document.getElementById('sample_barcode').value.trim();
    const status = document.getElementById('sample-status');
    if (!val) {
        status.textContent = 'Enter a barcode or sample name';
        return;
    }
    status.textContent = 'Looking up…';
    try {
        const res = await api('/b30-gc-ec/api/lookup-sample', 'POST', {
            sample_unique_id: val,
            sample_name: val,
        });
        currentPrimarySample = res;
        status.textContent = `✓ Found: ${res.sample_name} (${res.unique_id})`;
        populatePrimarySampleFields(res);
        showPrimarySamplePanel('found');
    } catch (e) {
        if (e.status === 409 && e.data?.candidates) {
            showAmbiguousSampleModal(e.data.candidates, (selected) => {
                currentPrimarySample = selected;
                document.getElementById('sample_barcode').value = selected.unique_id;
                status.textContent = `✓ Selected: ${selected.sample_name} (${selected.unique_id})`;
                populatePrimarySampleFields(selected);
                showPrimarySamplePanel('found');
            });
            status.textContent = 'Multiple candidates found — select from popup.';
            return;
        }
        currentPrimarySample = null;
        status.textContent = 'Sample not found. Fill details below to create.';
        showPrimarySamplePanel('create');
    }
}

function clearPrimarySample() {
    currentPrimarySample = null;
    document.getElementById('sample_barcode').value = '';
    document.getElementById('sample_name').value = '';
    document.getElementById('sample_type').value = '';
    document.getElementById('sample_description').value = '';
    document.getElementById('sample-status').textContent = '';
    showPrimarySamplePanel('hidden');
}

function populatePrimarySampleFields(sample) {
    document.getElementById('sample_name').value = sample.sample_name || '';
    document.getElementById('sample_name_text').textContent = sample.sample_name || '';
    document.getElementById('sample_type').value = sample.sample_type || '';
    document.getElementById('sample_type_text').textContent = sample.sample_type || '';
    document.getElementById('sample_description').value = sample.description || '';
    document.getElementById('sample_description_text').textContent = sample.description || '';
}

function showPrimarySamplePanel(mode) {
    const panel = document.getElementById('sample-detail-panel');
    const header = document.getElementById('sample-panel-header');
    const createRow = document.getElementById('create-btn-row');
    const fieldIds = ['sample_name', 'sample_type', 'sample_description'];

    if (mode === 'hidden') {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');
    if (mode === 'found') {
        header.textContent = 'Sample Details';
        createRow.classList.add('hidden');
        for (const id of fieldIds) {
            document.getElementById(id).classList.add('hidden');
            document.getElementById(id + '_text').classList.remove('hidden');
        }
    } else {
        header.textContent = 'Create New Sample';
        createRow.classList.remove('hidden');
        for (const id of fieldIds) {
            document.getElementById(id).classList.remove('hidden');
            document.getElementById(id + '_text').classList.add('hidden');
        }
    }
}

async function createPrimarySample() {
    const name = document.getElementById('sample_name').value.trim();
    const type = document.getElementById('sample_type').value.trim();
    const desc = document.getElementById('sample_description').value.trim();
    if (!name || !type) {
        showAlert('warning', 'Sample Name and Type are required');
        return;
    }
    try {
        const res = await api('/b30-gc-ec/api/create-sample', 'POST', {
            sample_name: name,
            sample_type: type,
            description: desc,
        });
        currentPrimarySample = res;
        document.getElementById('sample_barcode').value = res.unique_id;
        document.getElementById('sample-status').textContent = `✓ Created: ${res.sample_name} (${res.unique_id})`;
        populatePrimarySampleFields(res);
        showPrimarySamplePanel('found');
        showAlert('success', `Created sample ${res.sample_name}`);
    } catch (e) {
        showAlert('error', `Sample creation failed: ${e.message}`);
    }
}

async function printPrimarySampleBarcode() {
    const printer = document.getElementById('printer-select').value;
    if (!printer) {
        showAlert('warning', 'Please select a printer');
        return;
    }
    const sampleId = currentPrimarySample?.unique_id || document.getElementById('sample_barcode').value.trim();
    const sampleName = currentPrimarySample?.sample_name || '';
    if (!sampleId) {
        showAlert('warning', 'No sample to print');
        return;
    }
    try {
        await api('/b30-gc-ec/api/print-barcode', 'POST', {
            printer_id: printer,
            sample_id: sampleId,
            sample_name: sampleName,
        });
        showAlert('success', `Print job sent to ${printer}`);
    } catch (e) {
        showAlert('error', `Print failed: ${e.message}`);
    }
}

// ========== Required Material Samples Handling ==========

function gcMaterialChanged(kind) {
    const nameEl = document.getElementById(`gc-${kind}-name`);
    if (nameEl) {
        nameEl.textContent = 'Not looked up';
        nameEl.style.color = '#718096';
    }
}

async function gcLookupMaterial(kind) {
    const input = document.getElementById(`gc-${kind}-mfid`);
    const nameEl = document.getElementById(`gc-${kind}-name`);
    const val = input.value.trim();
    if (!val) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please select a project first.');
        return;
    }
    nameEl.textContent = 'Looking up…';
    nameEl.style.color = '#4a5568';
    try {
        const res = await api('/b30-gc-ec/api/lookup-sample', 'POST', {
            sample_unique_id: val,
        });
        input.value = res.unique_id;
        nameEl.textContent = `✓ ${res.sample_name}`;
        nameEl.style.color = '#22543d';
    } catch (e) {
        nameEl.textContent = `Lookup failed: ${e.message}`;
        nameEl.style.color = '#9b2c2c';
    }
}

// ========== GC Set Planning ==========
//
// One upload is one GC set (FID/TCD logs, their control file and the runs'
// chromatograms) plus an optional EC (.mpt) file. A folder can hold several sets;
// they are uploaded one at a time, each with its own samples and EC file.

const GC_INGESTORS = {
    con: 'GCControlFileIngestor',
    log: 'GCLogIngestor',
    asc: 'GCChromatogramIngestor',
    mpt: 'BiologicMptIngestor',
};

let gcPlan = null;
let gcSetIndex = 0;
const gcUploadedSets = new Map(); // datasetName -> confirm results of this page session
let gcSelectedMpt = null;
let gcUploadRunning = false;

// Which sets of the folder are already in Crucible (see /api/set-status).
const gcSetStatus = new Map(); // datasetName -> { status, gc_dsid, parent_dsid, files, ... }
let gcStatusState = 'idle'; // idle | login | checking | done | error
let gcStatusMessage = '';
const gcFileSha = new Map(); // File -> SHA-256 hex
const STATUS_MAX_FILES_PER_REQUEST = 4000;
const STATUS_MAX_SETS_PER_REQUEST = 200;

function gcExt(name) {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function gcSetInputs(set) {
    return [set.fidLog, set.tcdLog, ...set.controlFiles, ...set.ascFiles];
}

async function gcFolderSelected(fileList) {
    const files = Array.from(fileList || []);
    gcPlan = null;
    gcSetIndex = 0;
    gcUploadedSets.clear();
    gcSetStatus.clear();
    gcFileSha.clear();
    gcStatusState = 'idle';
    const planEl = document.getElementById('gc-set-plan');
    if (!files.length) {
        planEl.classList.add('hidden');
        renderMptFolderPicks();
        return;
    }
    planEl.classList.remove('hidden');
    planEl.innerHTML = '<div class="info-text">Reading GC logs and control files…</div>';
    try {
        const inputs = files.map(file => ({
            file,
            name: file.name,
            relativePath: file.webkitRelativePath || file.name,
            text: () => file.text(),
        }));
        gcPlan = await window.InstrumentParsers.planGcSets(inputs);
    } catch (e) {
        planEl.innerHTML = `<div class="alert alert-error">Could not read the folder: ${escapeHtml(e.message)}</div>`;
        return;
    }
    renderGcPlan();
    renderMptFolderPicks();
    await checkSetStatus(gcPlan.sets, { autoSelect: true });
}

async function gcSha256(file) {
    if (!gcFileSha.has(file)) {
        gcFileSha.set(file, await window.InstrumentParsers.computeBlobSha256(file));
    }
    return gcFileSha.get(file);
}

// Asks Crucible which of the given sets are already stored. Read-only. The running check is
// kept in gcStatusInFlight so an upload can wait for it instead of racing it.
let gcStatusInFlight = null;

function checkSetStatus(sets, options = {}) {
    const run = runSetStatusCheck(sets, options);
    gcStatusInFlight = run;
    run.finally(() => { if (gcStatusInFlight === run) gcStatusInFlight = null; });
    return run;
}

async function runSetStatusCheck(sets, { autoSelect = false } = {}) {
    if (!gcPlan || !sets.length) return;
    if (!currentUserState?.selected_project) {
        gcStatusState = 'login';
        renderGcPlan();
        return;
    }
    gcStatusState = 'checking';
    gcStatusMessage = 'Checking against Crucible…';
    renderGcPlan();
    const total = sets.reduce((n, s) => n + gcSetInputs(s).length, 0);
    let hashed = 0;
    try {
        const payloads = [];
        for (const set of sets) {
            const files = [];
            for (const input of gcSetInputs(set)) {
                files.push({ name: input.name, sha256: await gcSha256(input.file) });
                hashed += 1;
                if (hashed % 25 === 0) {
                    gcStatusMessage = `Checking against Crucible: hashed ${hashed} of ${total} files…`;
                    renderGcPlan();
                }
            }
            payloads.push({ name: set.datasetName, fid_log: set.fidLog.name, first_run: set.runs[0] || null, files });
        }
        gcStatusMessage = 'Checking against Crucible…';
        renderGcPlan();
        let batch = [];
        let batchFiles = 0;
        const flush = async () => {
            if (!batch.length) return;
            const res = await api('/b30-gc-ec/api/set-status', 'POST', { sets: batch });
            for (const entry of res.sets || []) gcSetStatus.set(entry.name, entry);
            batch = [];
            batchFiles = 0;
        };
        for (const payload of payloads) {
            if (batch.length && (batch.length >= STATUS_MAX_SETS_PER_REQUEST ||
                batchFiles + payload.files.length > STATUS_MAX_FILES_PER_REQUEST)) {
                await flush();
            }
            batch.push(payload);
            batchFiles += payload.files.length;
        }
        await flush();
        gcStatusState = 'done';
        if (autoSelect) {
            const first = gcPlan.sets.findIndex(s => gcSetStatus.get(s.datasetName)?.status !== 'uploaded');
            if (first >= 0) gcSetIndex = first;
        }
    } catch (e) {
        gcStatusState = 'error';
        gcStatusMessage = `Could not check the sets against Crucible: ${e.message}`;
    }
    renderGcPlan();
}

function gcRecheckStatus() {
    if (gcPlan && !gcUploadRunning) checkSetStatus(gcPlan.sets);
}

function gcCurrentSet() {
    return gcPlan && gcPlan.sets.length ? gcPlan.sets[gcSetIndex] : null;
}

function gcSelectSet(index) {
    if (gcUploadRunning || !gcPlan || index < 0 || index >= gcPlan.sets.length) return;
    gcSetIndex = index;
    renderGcPlan();
}

function gcStatusLabel(set) {
    const entry = gcSetStatus.get(set.datasetName);
    if (!entry) return { text: gcUploadedSets.has(set.datasetName) ? '✓ uploaded' : 'not checked', color: '#718096' };
    if (entry.status === 'uploaded') return { text: '✓ already in Crucible', color: '#22543d' };
    if (entry.status === 'changed') {
        const states = Object.values(entry.files || {}).map(f => f.state);
        const changed = states.filter(s => s === 'changed').length;
        const added = states.filter(s => s === 'new').length;
        return { text: `changed since upload (${changed} changed, ${added} new file(s))`, color: '#975a16' };
    }
    return { text: 'new', color: '#2a4365' };
}

function renderGcPlan() {
    const planEl = document.getElementById('gc-set-plan');
    if (!gcPlan) {
        planEl.classList.add('hidden');
        return;
    }
    const { sets, unmatched } = gcPlan;
    let html = '<div style="background:#f7fafc; padding:12px; border-radius:6px; border:1px solid #e2e8f0;">';
    if (gcStatusState === 'checking') {
        html += `<div class="info-text" style="margin-bottom:6px;">${escapeHtml(gcStatusMessage)}</div>`;
    } else if (gcStatusState === 'login') {
        html += '<div class="info-text" style="margin-bottom:6px;">Log in and select a project to check which sets are already in Crucible. <button class="btn btn-secondary" type="button" style="padding:0 6px; font-size:11px;" onclick="gcRecheckStatus()">Check now</button></div>';
    } else if (gcStatusState === 'error') {
        html += `<div class="alert alert-warning" style="margin-bottom:6px; font-size:12px;">${escapeHtml(gcStatusMessage)} <button class="btn btn-secondary" type="button" style="padding:0 6px; font-size:11px;" onclick="gcRecheckStatus()">Retry</button></div>`;
    }
    if (!sets.length) {
        html += '<div class="alert alert-warning">No FID/TCD log pair found in this folder.</div>';
    } else {
        const set = sets[gcSetIndex];
        const label = gcStatusLabel(set);
        html += `<div style="font-weight:700; color:#1a365d; margin-bottom:6px;">
            Set ${gcSetIndex + 1} of ${sets.length}: ${escapeHtml(set.datasetName)}
            <span style="color:${label.color}; margin-left:6px; font-weight:600;">${escapeHtml(label.text)}</span>
        </div>`;
        const entry = gcSetStatus.get(set.datasetName);
        if (entry?.status === 'changed') {
            html += `<div class="info-text" style="font-size:12px; margin-bottom:6px;">Uploading updates the existing GC dataset
                <a href="${escapeHtml(entry.hub_url)}" target="_blank">${escapeHtml(entry.gc_dsid)}</a>: changed files are replaced, new files added.</div>`;
        } else if (entry?.status === 'uploaded') {
            html += `<div class="info-text" style="font-size:12px; margin-bottom:6px;">Every file of this set is already stored in
                <a href="${escapeHtml(entry.hub_url)}" target="_blank">${escapeHtml(entry.gc_dsid)}</a>.</div>`;
        }
        html += '<table class="preview-table" style="width:100%; font-size:12px;"><tbody>';
        html += `<tr><th style="width:150px;">FID log</th><td><code>${escapeHtml(set.fidLog.name)}</code></td></tr>`;
        html += `<tr><th>TCD log</th><td><code>${escapeHtml(set.tcdLog.name)}</code></td></tr>`;
        const conText = set.controlFiles.length
            ? set.controlFiles.map(c => `<code>${escapeHtml(c.name)}</code>`).join(', ')
            : '<em>none</em>';
        html += `<tr><th>Control file</th><td>${conText}</td></tr>`;
        html += `<tr><th>Chromatograms</th><td>${set.ascFiles.length} of ${set.runs.length} runs (.ASC)</td></tr>`;
        html += '</tbody></table>';
        if (set.warnings.length) {
            html += `<div class="alert alert-warning" style="margin-top:8px; font-size:12px;">
                ${set.warnings.map(w => escapeHtml(w)).join('<br>')}
            </div>`;
        }
        if (set.missingAsc.length) {
            html += `<details style="margin-top:6px; font-size:12px;"><summary>Missing chromatograms (${set.missingAsc.length})</summary>
                <div style="max-height:120px; overflow:auto;">${set.missingAsc.map(n => escapeHtml(n)).join('<br>')}</div></details>`;
        }
        if (sets.length > 1) {
            html += '<div style="margin-top:10px; font-weight:600; font-size:12px;">Sets in this folder (click to select)</div><ol style="margin:4px 0 0 18px; padding:0; font-size:12px;">';
            sets.forEach((s, i) => {
                const l = gcStatusLabel(s);
                const weight = i === gcSetIndex ? 'font-weight:700;' : '';
                const marker = i === gcSetIndex ? ' ← selected' : '';
                html += `<li style="cursor:pointer; ${weight}" onclick="gcSelectSet(${i})">${escapeHtml(s.datasetName)} <span style="color:${l.color};">${escapeHtml(l.text)}</span>${marker}</li>`;
            });
            html += '</ol>';
        }
        const outstanding = gcOutstandingIngestion(set);
        if (outstanding.toRequest) {
            html += `<div class="alert alert-warning" style="margin-top:8px; font-size:12px;">${outstanding.toRequest} stored file(s) of this set have not been requested for ingestion
                (an earlier run was interrupted).
                <button class="btn btn-secondary" type="button" style="padding:0 8px; font-size:11px; margin-left:6px;" onclick="gcResumeIngestion()">Resume ingestion</button></div>`;
        }
        if (outstanding.running) {
            html += `<div class="info-text" style="margin-top:6px; font-size:12px;">${outstanding.running} file(s) are still being ingested on the server. Use "Re-check against Crucible" to refresh.</div>`;
        }
        if (gcStatusState === 'done') {
            html += '<div style="margin-top:6px;"><button class="btn btn-secondary" type="button" style="padding:0 8px; font-size:11px;" onclick="gcRecheckStatus()">Re-check against Crucible</button></div>';
        }
    }
    if (unmatched.length) {
        html += `<details style="margin-top:8px; font-size:12px;"><summary>${unmatched.length} file(s) not in any set (skipped)</summary>
            <div style="max-height:140px; overflow:auto;">${unmatched.map(u =>
                `<code>${escapeHtml(u.input.relativePath || u.input.name)}</code>: ${escapeHtml(u.reason)}`).join('<br>')}</div></details>`;
    }
    html += '</div>';
    planEl.innerHTML = html;
}

function renderMptFolderPicks() {
    const el = document.getElementById('gc-mpt-folder-picks');
    const mpts = gcPlan ? gcPlan.mptFiles : [];
    if (!mpts.length) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('hidden');
    el.innerHTML = '<span class="help-text" style="margin-right:6px;">Found in the GC folder:</span>' +
        mpts.map((m, i) => `<button class="btn btn-secondary" type="button" style="padding:2px 8px; font-size:12px; margin:2px;" onclick="gcPickFolderMpt(${i})">${escapeHtml(m.name)}</button>`).join('');
}

function gcPickFolderMpt(index) {
    const pick = gcPlan?.mptFiles[index];
    if (!pick) return;
    document.getElementById('gc-mpt-file').value = '';
    setSelectedMpt(pick.file);
}

function gcMptSelected(fileList) {
    setSelectedMpt((fileList && fileList[0]) || null);
}

function setSelectedMpt(file) {
    gcSelectedMpt = file;
    const status = document.getElementById('gc-mpt-status');
    status.innerHTML = file
        ? `EC file: <code>${escapeHtml(file.name)}</code> <button class="btn btn-secondary" type="button" style="padding:0 6px; font-size:11px;" onclick="clearSelectedMpt()">Clear</button>`
        : 'No EC file selected';
}

function clearSelectedMpt() {
    document.getElementById('gc-mpt-file').value = '';
    setSelectedMpt(null);
}

// ========== Preview & Upload Flow ==========

function readMaterialInputs() {
    return {
        anodeMfid: document.getElementById('gc-anode-mfid').value.trim(),
        cathodeMfid: document.getElementById('gc-cathode-mfid').value.trim(),
        electrolyteMfid: document.getElementById('gc-electrolyte-mfid').value.trim(),
    };
}

// Crucible sample links carry no role, and two electrodes share a sample_type, so the role of
// each linked sample in this experiment is recorded as sample_roles (role -> sample MFID).
// anode_material, cathode_material and electrolyte stay the EC-Lab header text from the .mpt.
const SAMPLE_ROLE_SOURCES = [['anode_material', 'anode'], ['cathode_material', 'cathode'], ['electrolyte', 'electrolyte']];

function setSampleRoles(packet, prepareRes) {
    const resolved = prepareRes.resolved_materials || {};
    const roles = {};
    for (const [key, role] of SAMPLE_ROLE_SOURCES) {
        if (resolved[key]?.sample_mfid) roles[role] = resolved[key].sample_mfid;
    }
    if (currentPrimarySample?.unique_id) roles.primary = currentPrimarySample.unique_id;
    if (Object.keys(roles).length) packet.scientific_metadata.sample_roles = roles;
    else delete packet.scientific_metadata.sample_roles;
}

function applyUserInputs(packet, prepareRes, comments, keywords) {
    setSampleRoles(packet, prepareRes);
    if (comments) packet.scientific_metadata.comments = comments;
    if (keywords.length) {
        packet.keywords = Array.from(new Set([...(packet.keywords || []), ...keywords]));
    }
}

async function startPreviewAndUpload() {
    if (gcUploadRunning) return;
    if (!currentUserState || !currentUserState.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const set = gcCurrentSet();
    if (!set) {
        showAlert('warning', 'Select a GC data folder with at least one FID/TCD log pair.');
        return;
    }
    // Whether this set already has a GC dataset decides create vs update, so never preview
    // before the check against Crucible has answered for it.
    if (gcStatusInFlight) await gcStatusInFlight;
    if (!gcSetStatus.has(set.datasetName)) await checkSetStatus([set]);
    const status = gcSetStatus.get(set.datasetName);
    if (!status) {
        showAlert('error', 'Could not check this set against Crucible, so it is not uploaded. Use "Retry" in the set card.');
        return;
    }
    if (status?.status === 'uploaded' &&
        !confirm(`Every file of set ${set.datasetName} is already in Crucible. Update its metadata and sample links anyway?`)) {
        return;
    }
    if (!status && gcUploadedSets.has(set.datasetName) &&
        !confirm(`Set ${set.datasetName} was already uploaded in this session. Upload it again?`)) {
        return;
    }
    // Samples are optional; whichever are given are linked to every dataset of the upload.
    const { anodeMfid, cathodeMfid, electrolyteMfid } = readMaterialInputs();

    const comments = document.getElementById('gc-comments').value.trim();
    const keywords = document.getElementById('gc-keywords').value.split(',').map(s => s.trim()).filter(Boolean);
    const mpt = gcSelectedMpt;
    showAlert('info', 'Reading files and generating preview…');

    try {
        const parsers = window.InstrumentParsers;
        const gcSha = await parsers.computeBlobSha256(set.fidLog.file);
        const ecSha = mpt ? await parsers.computeBlobSha256(mpt) : null;

        const gcParse = await parsers.parseFilesForPreview([set.fidLog.file, set.tcdLog.file], GC_INGESTORS.log);
        const gcPacket = gcParse.packet;
        // Each log proposes its own stem ("<set>_FID" / "<set>_TCD") as the dataset name; the
        // set name replaces both, so that difference is not a real collision.
        gcParse.collisions = (gcParse.collisions || []).filter(c => c.field !== 'dataset_name');
        gcPacket.dataset_fields.dataset_name = set.datasetName;
        gcPacket.dataset_fields.data_format = null;
        // The browser's log summary goes under its own key: values already on the record
        // win when ingestion merges, so the ingestor must be the only writer of FID/TCD.
        const logPreview = {};
        for (const detector of gcPacket.keywords || []) {
            if (gcPacket.scientific_metadata[detector] && typeof gcPacket.scientific_metadata[detector] === 'object') {
                logPreview[detector] = gcPacket.scientific_metadata[detector];
                delete gcPacket.scientific_metadata[detector];
            }
        }
        if (Object.keys(logPreview).length) gcPacket.scientific_metadata.log_preview = logPreview;
        gcPacket.scientific_metadata.gc_set = {
            fid_log: set.fidLog.name,
            tcd_log: set.tcdLog.name,
            // Identifies the (append-only) log across uploads; dataset names can repeat.
            first_run: set.runs[0] || null,
            control_files: set.controlFiles.map(c => c.name),
            chromatogram_count: set.ascFiles.length,
            run_count: set.runs.length,
            missing_chromatograms: set.missingAsc,
        };

        let ecParse = null;
        if (mpt) {
            ecParse = await parsers.parseFilesForPreview([mpt], GC_INGESTORS.mpt);
        }

        const prepareRes = await api('/b30-gc-ec/api/prepare-preview', 'POST', {
            // A set found by the status check updates its existing GC dataset.
            gc_dsid: status?.gc_dsid || null,
            // Lets the backend find the set's GC dataset itself if the page's status is stale.
            set_name: set.datasetName,
            first_run: set.runs[0] || null,
            // The run's first injection picks the calibration that was in force.
            gc_timestamp: gcPacket.dataset_fields.timestamp || null,
            gc_sha256: gcSha,
            ec_sha256: ecSha,
            ec_filename: mpt ? mpt.name : null,
            anode_sample_mfid: anodeMfid,
            cathode_sample_mfid: cathodeMfid,
            electrolyte_sample_mfid: electrolyteMfid,
        });

        applyUserInputs(gcPacket, prepareRes, comments, keywords);
        if (ecParse) applyUserInputs(ecParse.packet, prepareRes, comments, keywords);

        renderPreviewModal({
            set,
            mpt,
            gc: { ...gcParse, prep: prepareRes.gc },
            ec: ecParse ? { ...ecParse, prep: prepareRes.ec } : null,
            prepareRes,
            materials: { anodeMfid, cathodeMfid, electrolyteMfid },
        });
    } catch (e) {
        showAlert('error', `Preview generation failed: ${e.message}`);
    }
}

// Set from the linked samples, not edited in the preview.
function isMaterialKey(key) {
    return key.startsWith('sample_roles');
}

function renderPacketSection(prefix, title, part) {
    const { packet, collisions, per_file, skipped, prep } = part;
    const datasetDescriptors = window.InstrumentParsers.buildDatasetFormDescriptor(packet.dataset_fields);
    const metadataDescriptors = window.InstrumentParsers.buildFormDescriptor(packet.scientific_metadata);
    part.datasetDescriptors = datasetDescriptors;
    part.metadataDescriptors = metadataDescriptors;

    let html = `<h3 style="margin:16px 0 6px; color:#1a365d;">${escapeHtml(title)}</h3>`;
    html += '<div style="margin-bottom:10px;">';
    html += prep && prep.reused_dataset
        ? `<span style="background:#feebc8; color:#744210; border:1px solid #ecc94b; padding:3px 8px; border-radius:4px; font-weight:600;">Will update existing dataset: ${escapeHtml(prep.dsid)}</span>`
        : '<span style="background:#bee3f8; color:#2a4365; border:1px solid #90cdf4; padding:3px 8px; border-radius:4px; font-weight:600;">New dataset will be created on confirm</span>';
    html += '</div>';

    if (per_file && per_file.length) {
        html += '<div style="margin-bottom:10px; background:#edf2f7; padding:6px 10px; border-radius:4px;">';
        html += '<strong>Previewed from:</strong> ' + per_file.map(pf => `<code>${escapeHtml(pf.file)}</code>`).join(', ');
        html += '</div>';
    }
    if (skipped && skipped.length) {
        html += `<div class="alert alert-warning" style="margin-bottom:10px;"><strong>Warning:</strong> could not preview ${escapeHtml(skipped.join(', '))}</div>`;
    }
    if (collisions && collisions.length) {
        html += '<div style="margin-bottom:10px; border:1px solid #fed7d7; background:#fff5f5; padding:8px; border-radius:4px;">';
        html += '<strong style="color:#9b2c2c;">Metadata Collisions:</strong><table class="preview-table" style="width:100%; margin-top:4px;">';
        html += '<thead><tr><th>Field</th><th>Kept</th><th>Discarded</th><th>File</th></tr></thead><tbody>';
        collisions.forEach(c => {
            html += `<tr><td><code>${escapeHtml(c.field)}</code></td><td>${escapeHtml(String(c.kept))}</td><td>${escapeHtml(String(c.discarded))}</td><td>${escapeHtml(c.file || '')}</td></tr>`;
        });
        html += '</tbody></table></div>';
    }

    html += '<h4 style="margin:10px 0 6px; color:#1a365d; border-bottom:1px solid #e2e8f0; padding-bottom:4px;">Dataset Fields</h4>';
    html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;">';
    datasetDescriptors.forEach(desc => {
        html += `<div>
            <label style="font-weight:600; display:block; margin-bottom:2px;">${escapeHtml(desc.label)}</label>
            <input type="text" id="${prefix}_df_${escapeHtml(desc.key)}" value="${escapeHtml(String(desc.value ?? ''))}" style="width:100%; padding:5px; border:1px solid #cbd5e0; border-radius:4px;">
            <span style="font-size:11px; color:#718096;">${escapeHtml(desc.description)}</span>
        </div>`;
    });
    html += '</div>';

    html += '<h4 style="margin:10px 0 6px; color:#1a365d; border-bottom:1px solid #e2e8f0; padding-bottom:4px;">Scientific Metadata</h4>';
    const groups = {};
    metadataDescriptors.forEach(desc => {
        const groupName = desc.group_labels.length ? desc.group_labels[0] : 'General';
        (groups[groupName] = groups[groupName] || []).push(desc);
    });
    for (const [groupName, descs] of Object.entries(groups)) {
        html += `<details style="margin-bottom:8px; border:1px solid #e2e8f0; border-radius:4px; padding:6px 10px; background:#fff;">
            <summary style="font-weight:700; cursor:pointer; color:#2d3748;">${escapeHtml(groupName)} (${descs.length} fields)</summary>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:8px;">`;
        descs.forEach(desc => {
            const val = desc.value ?? '';
            const missingBadge = desc.missing
                ? '<span style="background:#feebc8; color:#7b341e; font-size:11px; padding:1px 5px; border-radius:3px; margin-left:4px;">Missing</span>'
                : '';
            const readonly = !desc.editable || isMaterialKey(desc.key);
            const inputVal = (desc.type === 'array' || typeof val === 'object') ? JSON.stringify(val) : String(val);
            const style = readonly
                ? 'width:100%; padding:4px 6px; border:1px solid #cbd5e0; border-radius:4px; font-size:12px; background:#edf2f7; cursor:not-allowed;'
                : 'width:100%; padding:4px 6px; border:1px solid #cbd5e0; border-radius:4px; font-size:12px;';
            html += `<div>
                <label style="font-weight:600; display:block; font-size:12px; margin-bottom:2px;">${escapeHtml(desc.label)} ${missingBadge}</label>
                <input type="text" id="${prefix}_sm_${escapeHtml(desc.key)}" value="${escapeHtml(inputVal)}" data-type="${escapeHtml(desc.type || 'string')}" ${readonly ? 'readonly ' : ''}style="${style}">
            </div>`;
        });
        html += '</div></details>';
    }
    return html;
}

function renderPreviewModal(opts) {
    const { set, mpt, gc, ec, prepareRes, materials } = opts;
    let html = '<div class="preview-container" style="font-size:13px;">';

    html += '<div style="background:#f7fafc; padding:10px; border-radius:4px; border:1px solid #e2e8f0;">';
    html += `<strong>GC set:</strong> ${escapeHtml(set.datasetName)} — ${escapeHtml(set.fidLog.name)}, ${escapeHtml(set.tcdLog.name)}, `;
    html += `${set.controlFiles.length} control file(s), ${set.ascFiles.length} chromatogram(s)<br>`;
    html += mpt ? `<strong>EC file:</strong> ${escapeHtml(mpt.name)}` : '<strong>EC file:</strong> none';
    html += '<br><strong>Datasets:</strong> a GC-EC parent with the GC dataset' + (mpt ? ' and the EC dataset' : '') + ' as children';
    const cal = prepareRes.calibration;
    html += '<br><strong>GC calibration:</strong> ' + (cal
        ? `<a href="${escapeHtml(cal.hub_url)}" target="_blank">${escapeHtml(cal.dataset_name || cal.dataset_mfid)}</a> (${escapeHtml(cal.timestamp || '')}), the latest before this run`
        : '<em>none found from before this run</em>');
    html += '<br><strong>Linked samples (all datasets):</strong> ';
    const r = prepareRes.resolved_materials || {};
    const linked = [];
    for (const [key, label] of [['anode_material', 'Anode'], ['cathode_material', 'Cathode'], ['electrolyte', 'Electrolyte']]) {
        if (r[key]) linked.push(`${label} ${escapeHtml(r[key].sample_name)} (<code>${escapeHtml(r[key].sample_mfid)}</code>)`);
    }
    const primary = currentPrimarySample?.sample_name;
    if (primary) linked.push(`Primary ${escapeHtml(primary)}`);
    html += linked.length ? linked.join(', ') : '<em>none</em>';
    if (set.warnings.length) {
        html += `<div class="alert alert-warning" style="margin-top:8px;">${set.warnings.map(w => escapeHtml(w)).join('<br>')}</div>`;
    }
    html += '</div>';

    html += renderPacketSection('gc', 'GC dataset', gc);
    if (ec) html += renderPacketSection('ec', 'EC dataset', ec);
    html += '</div>';

    const modalEl = document.querySelector('.modal');
    if (modalEl) {
        if (!window._b30GcEcPrevModalStyle) {
            window._b30GcEcPrevModalStyle = {
                maxWidth: modalEl.style.maxWidth || '',
                width: modalEl.style.width || '',
                maxHeight: modalEl.style.maxHeight || '',
            };
        }
        modalEl.style.maxWidth = '900px';
        modalEl.style.width = '95%';
        modalEl.style.maxHeight = '90vh';
    }
    if (typeof window.closeModal === 'function' && !window._b30GcEcModalHooked) {
        const origCloseModal = window.closeModal;
        window.closeModal = function() {
            restoreModalStyle();
            return origCloseModal.apply(this, arguments);
        };
        window._b30GcEcModalHooked = true;
    }

    showModal('Preview & Confirm Upload', html, async () => {
        restoreModalStyle();
        collectPacketEdits('gc', gc);
        if (ec) collectPacketEdits('ec', ec);
        await executeConfirmAndUpload(opts);
    }, 'Confirm & Upload');
}

function restoreModalStyle() {
    const modalEl = document.querySelector('.modal');
    if (modalEl && window._b30GcEcPrevModalStyle) {
        modalEl.style.maxWidth = window._b30GcEcPrevModalStyle.maxWidth;
        modalEl.style.width = window._b30GcEcPrevModalStyle.width;
        modalEl.style.maxHeight = window._b30GcEcPrevModalStyle.maxHeight;
        window._b30GcEcPrevModalStyle = null;
    }
}

// Reads the modal's edits back into the packet. Runs before the modal body is replaced.
function collectPacketEdits(prefix, part) {
    const { packet, datasetDescriptors, metadataDescriptors } = part;
    const datasetEdits = {};
    datasetDescriptors.forEach(desc => {
        const input = document.getElementById(`${prefix}_df_${desc.key}`);
        if (input) datasetEdits[desc.key] = input.value;
    });
    const metadataEdits = {};
    metadataDescriptors.forEach(desc => {
        const input = document.getElementById(`${prefix}_sm_${desc.key}`);
        if (!input || !desc.editable || isMaterialKey(desc.key)) return;
        let val = input.value;
        if (desc.type === 'number' || desc.type === 'integer') {
            const num = Number(val);
            if (!isNaN(num) && val.trim() !== '') val = num;
        } else if (desc.type === 'boolean') {
            val = (val.toLowerCase() === 'true');
        } else if (desc.type === 'array') {
            try { val = JSON.parse(val); } catch (_) {}
        }
        metadataEdits[desc.key] = val;
    });
    window.InstrumentParsers.applyDatasetFieldEdits(packet, datasetEdits);
    window.InstrumentParsers.applyMetadataEdits(packet, metadataEdits);
}

function finalizePacket(part, prepareRes) {
    const { packet, per_file } = part;
    packet.scientific_metadata.parse_provenance = {
        parsed_locally: true,
        parsed_at: new Date().toISOString(),
        reviewed_by: currentUserState.orcid || currentUserState.username || 'unknown',
        files: per_file,
    };
    setSampleRoles(packet, prepareRes);
    return {
        dsid: part.prep?.dsid || null,
        dataset_fields: packet.dataset_fields,
        scientific_metadata: packet.scientific_metadata,
        keywords: packet.keywords,
    };
}

// ========== Ingestion queue ==========
//
// The log ingestor reads the parsed control file from the dataset, so the control file is
// requested first and waited on. Then, when crucible-api merges nested metadata (4.3.0+, the
// server sets GC_PARALLEL_INGESTION), every log and chromatogram is requested in one burst and
// the page is done: the jobs run server-side and the tab can be closed. Requests go out
// GC_REQUEST_POOL at a time so a long run doesn't flood the API. On older APIs parallel
// ingestions of one dataset overwrite each other's entries, so they run one at a time, each
// waited on, and the tab must stay open.
//
// What still needs ingesting is worked out from Crucible's ingestion requests (via
// /api/set-status), so an interrupted run (timeout, closed tab) resumes where it stopped.
const GC_REQUEST_POOL = 6;
const INGESTION_POLL_INTERVAL_MS = 2500;
const INGESTION_WAIT_TIMEOUT_MS = 3 * 60 * 1000;
const INGESTION_PENDING = new Set(['requested', 'started']);

async function listIngestionRequests(datasetMfid) {
    const res = await api(`/b30-gc-ec/api/ingestion-status?dataset_mfid=${encodeURIComponent(datasetMfid)}`);
    return res.requests || [];
}

// Waits until the matching request of the file is finished, or the timeout passes.
async function waitForRequest(datasetMfid, fileMfid, matches) {
    const deadline = Date.now() + INGESTION_WAIT_TIMEOUT_MS;
    while (true) {
        await new Promise(resolve => setTimeout(resolve, INGESTION_POLL_INTERVAL_MS));
        let mine = null;
        try {
            mine = (await listIngestionRequests(datasetMfid)).find(r => r.file_mfid === fileMfid && matches(r));
        } catch (e) {
            mine = null;
        }
        if (mine && !INGESTION_PENDING.has(mine.status || 'requested')) return { status: mine.status };
        if (Date.now() >= deadline) return { status: null, timedOut: true };
    }
}

// Requests ingestion of one file and waits for that request. It is told apart from older
// requests of the same file (a replaced file keeps its MFID) by its id.
async function ingestAndWait(datasetMfid, fileMfid, ingestionClass) {
    let before;
    try {
        before = new Set((await listIngestionRequests(datasetMfid))
            .filter(r => r.file_mfid === fileMfid).map(r => r.request_id));
    } catch (e) {
        before = new Set();
    }
    const response = await window.CrucibleUpload.requestIngestion({ datasetMfid, fileMfid, ingestionClass });
    const requestId = response && typeof response === 'object' ? (response.id ?? response.request_id ?? null) : null;
    return waitForRequest(datasetMfid, fileMfid,
        r => (requestId != null ? r.request_id === requestId : !before.has(r.request_id)));
}

// From the set's file states, which files to wait on, which to request, and which are done.
// A file is done when its newest request covered its current content and finished. Logs are
// re-ingested when the control file was ingested after them (its columns may have changed).
function planIngestion(set, fileStates) {
    const entries = gcSetInputs(set).map(input => ({
        name: input.name,
        ext: gcExt(input.name),
        ...(fileStates[input.name] || {}),
    })).filter(e => e.file_mfid && GC_INGESTORS[e.ext]);
    const current = e => e.ingestion && e.ingestion.current;
    const pending = e => current(e) && INGESTION_PENDING.has(e.ingestion.status);
    const finished = e => current(e) && !INGESTION_PENDING.has(e.ingestion.status);

    const cons = entries.filter(e => e.ext === 'con');
    const conRequested = cons.some(e => !finished(e) && !pending(e));
    const conTime = cons.filter(e => current(e)).map(e => e.ingestion.time_created || '').sort().pop() || '';

    const plan = { items: [], ended: [], doneCount: 0 };
    for (const e of entries) {
        const item = { name: e.name, fileMfid: e.file_mfid, ingestionClass: GC_INGESTORS[e.ext], first: e.ext === 'con' };
        const staleLog = e.ext === 'log' && finished(e) &&
            (conRequested || (conTime && (e.ingestion.time_created || '') < conTime));
        if (pending(e)) {
            plan.items.push({ ...item, waitForRequestId: e.ingestion.request_id });
        } else if (!finished(e) || staleLog) {
            plan.items.push(item);
        } else {
            plan.doneCount += 1;
            if (e.ingestion.status !== 'complete') plan.ended.push(`${e.name}: ${e.ingestion.status}`);
        }
    }
    return plan;
}

// Waits on the control file, then requests the rest without waiting. If the control file is
// still running at the timeout nothing more is requested ("Resume ingestion" continues).
async function runIngestionQueue(datasetMfid, items, onProgress) {
    const outcome = { complete: [], failed: [], queued: [], notRequested: [], timedOut: null };
    for (const item of items.filter(i => i.first)) {
        if (outcome.timedOut) { outcome.notRequested.push(item.name); continue; }
        onProgress?.({ phase: 'control', item });
        try {
            const result = item.waitForRequestId != null
                ? await waitForRequest(datasetMfid, item.fileMfid, r => r.request_id === item.waitForRequestId)
                : await ingestAndWait(datasetMfid, item.fileMfid, item.ingestionClass);
            if (result.timedOut) outcome.timedOut = item.name;
            else if (result.status === 'complete') outcome.complete.push(item.name);
            else outcome.failed.push(`${item.name}: ${result.status}`);
        } catch (e) {
            outcome.failed.push(`${item.name}: ${e.message}`);
        }
    }
    const rest = items.filter(i => !i.first);
    if (outcome.timedOut) {
        outcome.notRequested.push(...rest.map(i => i.name));
        return outcome;
    }
    const parallel = typeof GC_PARALLEL_INGESTION !== 'undefined' && GC_PARALLEL_INGESTION === true;
    if (!parallel) {
        for (const item of rest) {
            if (outcome.timedOut) { outcome.notRequested.push(item.name); continue; }
            onProgress?.({ phase: 'sequential', item, index: rest.indexOf(item), total: rest.length });
            try {
                const result = item.waitForRequestId != null
                    ? await waitForRequest(datasetMfid, item.fileMfid, r => r.request_id === item.waitForRequestId)
                    : await ingestAndWait(datasetMfid, item.fileMfid, item.ingestionClass);
                if (result.timedOut) outcome.timedOut = item.name;
                else if (result.status === 'complete') outcome.complete.push(item.name);
                else outcome.failed.push(`${item.name}: ${result.status}`);
            } catch (e) {
                outcome.failed.push(`${item.name}: ${e.message}`);
            }
        }
        return outcome;
    }
    // Already running server-side: nothing to request again.
    outcome.queued.push(...rest.filter(i => i.waitForRequestId != null).map(i => i.name));
    const toRequest = rest.filter(i => i.waitForRequestId == null);
    let next = 0;
    let sent = 0;
    const worker = async () => {
        while (next < toRequest.length) {
            const item = toRequest[next++];
            try {
                await window.CrucibleUpload.requestIngestion({
                    datasetMfid, fileMfid: item.fileMfid, ingestionClass: item.ingestionClass,
                });
                outcome.queued.push(item.name);
            } catch (e) {
                outcome.failed.push(`${item.name} (request): ${e.message}`);
            }
            sent += 1;
            onProgress?.({ phase: 'burst', sent, total: toRequest.length });
        }
    };
    await Promise.all(Array.from({ length: Math.min(GC_REQUEST_POOL, toRequest.length) }, worker));
    return outcome;
}

// Brings the set's GC dataset up to date: reads the current state from Crucible, waits on the
// control file, then queues the rest. Used after an upload and by "Resume ingestion".
async function runSetIngestion(set, gcMfid, progressCtrl) {
    const statusRes = await api('/b30-gc-ec/api/set-status', 'POST', { sets: [await setStatusPayload(set, gcMfid)] });
    const entry = statusRes.sets?.[0];
    if (entry) gcSetStatus.set(set.datasetName, entry);
    const plan = planIngestion(set, entry?.files || {});
    const notes = [];
    if (plan.ended.length) notes.push(`Earlier ingestion did not complete for: ${plan.ended.join('; ')}.`);
    if (!plan.items.length) return { notes, outcome: null, plan };
    const outcome = await runIngestionQueue(gcMfid, plan.items, (event) => {
        if (event.phase === 'control') {
            progressCtrl?.update({
                label: 'Ingesting the control file',
                detail: `${event.item.name}: the logs need it first. Keep this tab open for a moment.`,
                percent: 0,
            });
        } else if (event.phase === 'sequential') {
            progressCtrl?.update({
                label: `Ingesting ${event.index + 1} of ${event.total}`,
                detail: `${event.item.name}: keep this tab open until ingestion finishes`,
                percent: Math.floor((100 * event.index) / event.total),
            });
        } else {
            progressCtrl?.update({
                label: `Queuing ingestion ${event.sent} of ${event.total}`,
                detail: 'Requests are queued on the server.',
                percent: Math.floor((100 * event.sent) / event.total),
            });
        }
    });
    if (outcome.failed.length) notes.push(`Ingestion did not complete for: ${outcome.failed.join('; ')}.`);
    if (outcome.timedOut) {
        notes.push(`Ingestion of ${outcome.timedOut} was still running after ${INGESTION_WAIT_TIMEOUT_MS / 60000} minutes, so ${outcome.notRequested.length} file(s) were not requested yet. Press "Resume ingestion" later to continue.`);
    } else if (outcome.queued.length) {
        notes.push(`${outcome.queued.length} log/chromatogram ingestion(s) are queued on the server; you can close this tab. Their results appear on the GC dataset as they finish.`);
    }
    return { notes, outcome, plan };
}

// Stored files of the set that still need an ingestion request, and ones whose request is
// still running on the server.
function gcOutstandingIngestion(set) {
    const entry = gcSetStatus.get(set.datasetName);
    if (!entry?.gc_dsid) return { toRequest: 0, running: 0 };
    const items = planIngestion(set, entry.files || {}).items;
    const running = items.filter(i => i.waitForRequestId != null).length;
    return { toRequest: items.length - running, running };
}

async function gcResumeIngestion() {
    const set = gcCurrentSet();
    const entry = set && gcSetStatus.get(set.datasetName);
    if (!set || !entry?.gc_dsid || gcUploadRunning) return;
    const progressSection = document.getElementById('section-progress');
    const progressEl = document.getElementById('gc-upload-progress');
    const resultEl = document.getElementById('gc-upload-result');
    progressSection.classList.remove('hidden');
    resultEl.innerHTML = '';
    const progressCtrl = renderSingleUploadProgress(progressEl, {
        label: 'Resuming ingestion',
        detail: 'Reading the ingestion state from Crucible...',
    });
    gcUploadRunning = true;
    const releaseGuard = beginUploadTabGuard();
    try {
        const { notes, outcome } = await runSetIngestion(set, entry.gc_dsid, progressCtrl);
        progressCtrl.hideNotice();
        const ok = !outcome || (!outcome.timedOut && !outcome.failed.length);
        progressCtrl.update({ label: ok ? 'Ingestion requested' : 'Ingestion incomplete', detail: set.datasetName, percent: 100, isDone: ok });
        const summary = outcome ? `${outcome.complete.length} file(s) ingested.` : 'Nothing left to ingest.';
        resultEl.innerHTML = `<div class="alert ${ok ? 'alert-success' : 'alert-warning'}" style="margin-top:10px;">
            <strong>Set ${escapeHtml(set.datasetName)}:</strong> ${escapeHtml(summary)}
            ${notes.length ? `<div style="margin-top:6px; font-size:12px;">${notes.map(n => escapeHtml(n)).join('<br>')}</div>` : ''}</div>`;
    } catch (e) {
        progressCtrl.hideNotice();
        progressEl.innerHTML = `<div class="alert alert-error">Resuming ingestion failed: ${escapeHtml(e.message)}</div>`;
    } finally {
        gcUploadRunning = false;
        releaseGuard();
        await checkSetStatus([set]);
    }
}

// ========== Upload ==========

async function setStatusPayload(set, gcDsid) {
    const files = [];
    for (const input of gcSetInputs(set)) {
        files.push({ name: input.name, sha256: await gcSha256(input.file) });
    }
    return { name: set.datasetName, fid_log: set.fidLog.name, first_run: set.runs[0] || null, gc_dsid: gcDsid || null, files };
}

async function executeConfirmAndUpload(opts) {
    const { set, mpt, gc, ec, prepareRes, materials } = opts;
    const primarySampleId = currentPrimarySample?.unique_id || document.getElementById('sample_barcode').value.trim() || null;

    const progressSection = document.getElementById('section-progress');
    const progressEl = document.getElementById('gc-upload-progress');
    const resultEl = document.getElementById('gc-upload-result');
    progressSection.classList.remove('hidden');
    try {
        progressSection.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    } catch {
        // Ignore scroll errors
    }
    resultEl.innerHTML = '';
    const progressCtrl = renderSingleUploadProgress(progressEl, {
        label: 'Preparing Datasets',
        detail: 'Creating/updating the GC-EC parent, GC and EC dataset records in Crucible...',
    });

    gcUploadRunning = true;
    const releaseGuard = beginUploadTabGuard();
    const notes = [];
    const failures = [];
    try {
        const confirmRes = await api('/b30-gc-ec/api/confirm-upload', 'POST', {
            gc: finalizePacket(gc, prepareRes),
            ec: ec ? finalizePacket(ec, prepareRes) : null,
            sample_unique_id: primarySampleId,
            anode_sample_mfid: materials.anodeMfid,
            cathode_sample_mfid: materials.cathodeMfid,
            electrolyte_sample_mfid: materials.electrolyteMfid,
        });
        const gcMfid = confirmRes.gc.dataset_mfid;
        const ecMfid = confirmRes.ec?.dataset_mfid || null;

        // What the GC dataset holds right now decides, per file, skip / replace / upload.
        progressCtrl.update({ label: 'Comparing with Crucible', detail: 'Checking which files are already stored...' });
        const statusRes = await api('/b30-gc-ec/api/set-status', 'POST', { sets: [await setStatusPayload(set, gcMfid)] });
        const fileStates = (statusRes.sets?.[0]?.files) || {};
        const stateOf = (file) => fileStates[file.name] || { state: 'new' };
        const allGc = gcSetInputs(set).map(i => i.file);
        const gcToSend = allGc.filter(f => stateOf(f).state !== 'stored');
        const replaced = gcToSend.filter(f => stateOf(f).state === 'changed');
        const conToSend = gcToSend.filter(f => gcExt(f.name) === 'con');
        const otherToSend = gcToSend.filter(f => gcExt(f.name) !== 'con');
        // prepare-preview found the EC file's state in a reused EC dataset: skip it when stored,
        // replace it when its content changed; otherwise fall back to the stored file names.
        const ecFile = prepareRes.ec?.file || null;
        const ecExisting = new Set(confirmRes.ec?.existing_filenames || []);
        const mptStored = ecFile ? ecFile.state === 'stored' : (mpt && ecExisting.has(mpt.name));
        const mptToUpload = mpt && ecMfid && !mptStored ? [mpt] : [];
        const mptReplace = ecFile && ecFile.state === 'changed' && ecFile.file_mfid && ecFile.etag
            ? { fileMfid: ecFile.file_mfid, etag: ecFile.etag } : undefined;
        const skipped = allGc.length - gcToSend.length;
        if (skipped) notes.push(`${skipped} GC file(s) were already stored unchanged and were skipped.`);
        if (replaced.length) notes.push(`${replaced.length} changed file(s) replaced: ${replaced.map(f => f.name).join(', ')}.`);

        const allFiles = [...conToSend, ...otherToSend, ...mptToUpload];
        const totalBytes = allFiles.reduce((sum, f) => sum + f.size, 0);
        const uploadedBytes = new Map();
        const onProgress = (file, p) => {
            uploadedBytes.set(file, Math.min(file.size, p.uploadedBytes));
            let done = 0;
            for (const bytes of uploadedBytes.values()) done += bytes;
            const pct = totalBytes ? Math.min(100, Math.floor((100 * done) / totalBytes)) : 100;
            progressCtrl.update({
                label: `Uploading ${allFiles.length} file(s)`,
                detail: `Uploading ${file.name} (${pct}%)`,
                percent: pct,
            });
        };
        const collect = (results) => {
            for (const r of results) {
                if (!r.ok) failures.push(`${r.file.name}: ${r.error}`);
                else if (r.ingestionError) failures.push(`${r.file.name} (ingestion request): ${r.ingestionError}`);
            }
            return results.filter(r => r.ok);
        };
        const upload = window.CrucibleUpload;
        const replaceFor = (file) => {
            const entry = stateOf(file);
            return entry.state === 'changed' && entry.file_mfid && entry.etag
                ? { fileMfid: entry.file_mfid, etag: entry.etag }
                : undefined;
        };

        // 1. All GC files, without ingestion; the queue below requests it in order.
        const gcResults = collect(await upload.uploadFiles({
            datasetMfid: gcMfid, files: [...conToSend, ...otherToSend], replaceFor, onProgress,
        }));
        // 2. The EC file is in its own dataset, so its ingestion can start right away.
        if (mptToUpload.length) {
            collect(await upload.uploadFiles({
                datasetMfid: ecMfid,
                files: mptToUpload,
                replaceFor: () => mptReplace,
                ingestion: () => ({ requested: true, ingestionClass: GC_INGESTORS.mpt }),
                onProgress,
            }));
        }

        // 3. Ingestion, in order, from Crucible's current state of the dataset.
        progressCtrl.update({ label: 'Starting ingestion', detail: 'Reading the ingestion state from Crucible...' });
        const ingestion = await runSetIngestion(set, gcMfid, progressCtrl);
        notes.push(...ingestion.notes);

        progressCtrl.hideNotice();
        const link = (label, result) => `<a href="${escapeHtml(result.hub_url)}" target="_blank" style="font-weight:700; color:#1a365d; text-decoration:underline;">${label} ${escapeHtml(result.dataset_mfid)} &rarr;</a>`;
        const links = [link('GC-EC parent dataset', confirmRes.parent), link('GC dataset', confirmRes.gc)];
        if (ecMfid) links.push(link('EC dataset', confirmRes.ec));
        if (confirmRes.calibration && !confirmRes.calibration_warning) links.push(link('Linked GC calibration', confirmRes.calibration));
        if (confirmRes.calibration_warning) notes.push(confirmRes.calibration_warning);
        const notesHtml = notes.length ? `<div style="margin-top:6px; font-size:12px;">${notes.map(n => escapeHtml(n)).join('<br>')}</div>` : '';
        if (failures.length) {
            progressCtrl.update({ label: 'Upload finished with errors', detail: `${failures.length} problem(s)`, percent: 100 });
            resultEl.innerHTML = `<div class="alert alert-error" style="margin-top:10px;">
                <strong>Set ${escapeHtml(set.datasetName)}: ${failures.length} problem(s).</strong> Run the upload again to retry; stored files are skipped.<br>
                ${failures.map(f => escapeHtml(f)).join('<br>')}<br>${links.join('<br>')}${notesHtml}</div>`;
            showAlert('error', `Upload of set ${set.datasetName} finished with errors`);
            return;
        }
        progressCtrl.update({ label: 'Upload Complete', detail: `Set ${set.datasetName} uploaded`, percent: 100, isDone: true });
        resultEl.innerHTML = `<div class="alert alert-success" style="margin-top:10px;">
            <strong>Set ${escapeHtml(set.datasetName)} uploaded.</strong><br>${links.join('<br>')}${notesHtml}</div>`;
        showAlert('success', `Upload complete for set ${set.datasetName}`, { linkUrl: confirmRes.parent.hub_url || hubDatasetUrl(confirmRes.parent.dataset_mfid) });
        gcUploadedSets.set(set.datasetName, confirmRes);
        gcUploadRunning = false;
        await checkSetStatus([set]);
        offerNextSet();
    } catch (e) {
        progressCtrl.hideNotice();
        progressEl.innerHTML = `<div class="alert alert-error">Upload failed: ${escapeHtml(e.message)}</div>`;
        showAlert('error', `Upload failed: ${e.message}`);
    } finally {
        gcUploadRunning = false;
        releaseGuard();
    }
}

// After a set is uploaded, offers the next pending set. Each set is its own experiment,
// so its samples and EC file are cleared and must be entered again.
function offerNextSet() {
    if (!gcPlan) return;
    const next = gcPlan.sets.findIndex((s, i) => i !== gcSetIndex && !gcUploadedSets.has(s.datasetName));
    if (next < 0) return;
    const remaining = gcPlan.sets.filter(s => !gcUploadedSets.has(s.datasetName)).length;
    const nextName = gcPlan.sets[next].datasetName;
    showModal(
        'Continue with the next GC set?',
        `<p>${remaining} set(s) in this folder are not uploaded yet. Continue with <strong>${escapeHtml(nextName)}</strong>?</p>
         <p class="help-text">The samples and the EC file are cleared for the next set. Keywords and comments are kept.</p>`,
        () => {
            gcSetIndex = next;
            resetPerSetInputs();
            renderGcPlan();
            document.getElementById('section-sample')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            showAlert('info', `Set ${nextName} selected. Enter its samples and EC file, then upload.`);
        },
        'Continue',
    );
}

function resetPerSetInputs() {
    clearPrimarySample();
    for (const kind of ['anode', 'cathode', 'electrolyte']) {
        document.getElementById(`gc-${kind}-mfid`).value = '';
        gcMaterialChanged(kind);
    }
    clearSelectedMpt();
}

// ========== Logbook Functions ==========

async function loadRecentDatasets() {
    const tbody = document.getElementById('recent-table-body');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="7">Loading datasets…</td></tr>';
    try {
        const rows = await fetchLogbookRows('/b30-gc-ec');
        const cols = ['Date', 'User', 'Dataset Name', 'Measurement', 'Data Type', 'Dataset ID', 'Comment'];
        renderLogbookTable(rows, 'recent-table-body', cols);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="7">Failed to load datasets: ${escapeHtml(e.message)}</td></tr>`;
    }
}

function exportCsv() {
    downloadLogbookCsv('/b30-gc-ec', 'b30_gc_ec_recent_datasets.csv');
}
