// B30 GC-EC upload script: an optional GC set (folder), optional EC (.mpt) files and an optional mass flow file per upload.

document.addEventListener('DOMContentLoaded', async () => {
    initEcSampleForms();
    initDefaultDatasetForm();
    await loadUserState();
    loadIngredientTypes();
});

async function gcEcSetProject() {
    await setProject();
    ecSampleProjectChanged();
}

registerLogoutReset(() => {
    resetEcSampleForms();
    resetSampleSlots();
    resetCreatedDefaultDataset();
});

// ========== Sample slots (all optional) ==========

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

function sampleSlotRoles() {
    return Array.from(document.querySelectorAll('.gc-sample-slot')).map(input => input.dataset.role);
}

function fillSampleSlot(role, sample) {
    const input = document.getElementById(`gc-${role}-mfid`);
    if (!input) return;
    input.value = sample.unique_id;
    const nameEl = document.getElementById(`gc-${role}-name`);
    nameEl.textContent = `✓ ${sample.sample_name}`;
    nameEl.style.color = '#22543d';
}

function resetSampleSlots() {
    for (const role of sampleSlotRoles()) {
        document.getElementById(`gc-${role}-mfid`).value = '';
        gcMaterialChanged(role);
    }
    gcDefaultParametersChanged();
    document.getElementById('gc-default-parameters-mfid').value = '';
}

// A sample created in one of the sample tabs fills its slot; an electrolyte can be either one.
window.onEcSampleCreated = (typeKey, sample) => {
    if (typeKey !== 'electrolyte') {
        fillSampleSlot(typeKey, sample);
        showAlert('info', `${sample.sample_name} is set as the ${typeKey.replace('_', ' ')} on the Entry tab.`);
        return;
    }
    showModal(
        'Use the new electrolyte?',
        `<p>Use <strong>${escapeHtml(sample.sample_name)}</strong> in this upload as:</p>`,
        () => fillSampleSlot('anolyte', sample),
        'Anolyte',
        { label: 'Catholyte', onClick: () => fillSampleSlot('catholyte', sample) },
    );
};

// ========== Default parameters ==========

let gcDefaultParameters = null; // { dataset_mfid, dataset_name, parameters, massFlowRoles } once loaded

function gcDefaultParametersChanged() {
    gcDefaultParameters = null;
    const status = document.getElementById('gc-default-parameters-status');
    if (status) status.textContent = '';
}

async function gcLoadDefaultParameters() {
    const input = document.getElementById('gc-default-parameters-mfid');
    const status = document.getElementById('gc-default-parameters-status');
    const mfid = input.value.trim();
    if (!mfid) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please select a project first.');
        return;
    }
    status.textContent = 'Loading…';
    try {
        const res = await api('/b30-gc-ec/api/default-dataset', 'POST', { dataset_mfid: mfid });
        gcDefaultParameters = {
            dataset_mfid: res.dataset_mfid, dataset_name: res.dataset_name, parameters: res.parameters || {},
            massFlowRoles: (res.values || {}).mass_flow || {},
        };
        const filled = [];
        for (const [role, sampleMfid] of Object.entries(res.slots || {})) {
            const slot = document.getElementById(`gc-${role}-mfid`);
            if (!slot || slot.value.trim()) continue;
            slot.value = sampleMfid;
            filled.push(role.replace('_', ' '));
            gcLookupMaterial(role);
        }
        // The stream always has a value, so the dataset's replaces it; the GC only fills an empty choice.
        const gcChoice = (res.values || {}).GC || {};
        if (gcChoice.stream && setSelectValue('gc-stream', gcChoice.stream)) filled.push('GC stream');
        if (gcChoice.instrument && !document.getElementById('gc-instrument').value
            && setSelectValue('gc-instrument', gcChoice.instrument)) {
            filled.push('GC instrument');
            gcCheckInstrumentPort();
        }
        if (applyDefaultMassFlowRoles()) filled.push('mass flow purposes');
        status.textContent = `✓ ${res.dataset_name}` + (filled.length ? ` (filled: ${filled.join(', ')})` : '');
    } catch (e) {
        status.textContent = `Load failed: ${e.message}`;
    }
}

// Selects the option with this value, if the select has one; returns whether it did.
function setSelectValue(id, value) {
    const select = document.getElementById(id);
    if (!select || !Array.from(select.options).some(o => o.value === value)) return false;
    select.value = value;
    return true;
}

// ========== Default Dataset tab ==========

// A barcode scanner ends each scan with Enter, which would submit the form half filled. Enter in a
// field only runs that field's own handler (the MFID lookup); the button creates the dataset.
function initDefaultDatasetForm() {
    document.getElementById('default-dataset-form').addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault();
    });
    ddUpdateVisibility();
    populatePrinterSelect('dd-printer');
}

// Shows each field that "requires" a value of a select in its section (the reference electrode and iR
// compensation need a three-electrode setup) only while that value is selected.
function ddUpdateVisibility() {
    for (const wrapper of document.querySelectorAll('#default-dataset-form [data-requires-field]')) {
        const control = document.querySelector(
            `#default-dataset-form .dd-field[data-section="${wrapper.dataset.requiresSection}"][data-key="${wrapper.dataset.requiresField}"]`);
        wrapper.classList.toggle('hidden', !control || control.value !== wrapper.dataset.requiresValue);
    }
}

// A purpose is served by one device: choosing it on one row frees it on the others. Any number of
// devices can have no purpose.
function ddPurposeChanged(changed) {
    if (!changed.value) return;
    for (const select of document.querySelectorAll('#default-dataset-form .dd-purpose')) {
        if (select !== changed && select.value === changed.value) select.value = '';
    }
}

// Lists the devices of a loaded dataset (purpose -> device) in the device rows, in purpose order.
function ddShowMassFlowRoles(roles) {
    const rows = Array.from(document.querySelectorAll('#default-dataset-form .dd-device'));
    for (const [role] of MASS_FLOW_PURPOSES) {
        if (!roles[role] || !rows.length) continue;
        const row = rows.shift();
        row.value = roles[role];
        row.closest('.input-row').querySelector('.dd-purpose').value = role;
    }
}

function ddSampleChanged(fieldId) {
    const nameEl = document.getElementById(`${fieldId}-name`);
    nameEl.textContent = 'Not looked up';
    nameEl.style.color = '#718096';
}

async function ddLookupSample(fieldId) {
    const input = document.getElementById(fieldId);
    const nameEl = document.getElementById(`${fieldId}-name`);
    const value = input.value.trim();
    if (!value) return;
    nameEl.textContent = 'Looking up…';
    try {
        const res = await api('/b30-gc-ec/api/lookup-sample', 'POST', { sample_unique_id: value });
        input.value = res.unique_id;
        nameEl.textContent = `✓ ${res.sample_name}`;
        nameEl.style.color = '#22543d';
    } catch (e) {
        nameEl.textContent = `Lookup failed: ${e.message}`;
        nameEl.style.color = '#9b2c2c';
    }
}

// The default-parameters dataset created last, for the Print Created Barcode button.
let ddCreated = null;
// The existing dataset loaded into the form (Overwrite saves back to it); { mfid, name } or null.
let ddLoaded = null;

function ddField(section, key) {
    return document.querySelector(`#default-dataset-form .dd-field[data-section="${section}"][data-key="${key}"]`);
}

function ddResetForm() {
    document.getElementById('default-dataset-form').reset();
    ddUpdateVisibility();
    document.querySelectorAll('#default-dataset-form [id$="-name"].field-text').forEach(el => { el.textContent = 'Not looked up'; });
}

function ddShowLoaded(loaded) {
    ddLoaded = loaded;
    document.getElementById('dd-loaded').textContent = loaded ? `Editing ${loaded.name} (${loaded.mfid})` : '';
    document.getElementById('dd-clear').style.display = loaded ? '' : 'none';
    const overwrite = document.getElementById('dd-overwrite');
    overwrite.style.display = loaded ? '' : 'none';
    overwrite.textContent = loaded ? `Overwrite ${loaded.name}` : 'Overwrite Loaded Dataset';
    document.getElementById('dd-create').textContent = loaded ? 'Save as New Dataset' : 'Create Default Parameters Dataset';
}

// Scan an existing default-parameters dataset into the form to edit it.
async function ddLoadDataset() {
    const input = document.getElementById('dd-load-mfid');
    const mfid = input.value.trim();
    if (!mfid) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const status = document.getElementById('dd-loaded');
    status.textContent = 'Loading…';
    try {
        const res = await api('/b30-gc-ec/api/default-dataset', 'POST', { dataset_mfid: mfid });
        ddResetForm();
        document.getElementById('dd-dataset-name').value = res.dataset_name;
        for (const [section, fields] of Object.entries(res.values || {})) {
            for (const [key, value] of Object.entries(fields)) {
                const control = ddField(section, key);
                if (control) control.value = value;
            }
        }
        ddShowMassFlowRoles((res.values || {}).mass_flow || {});
        ddUpdateVisibility();
        for (const control of document.querySelectorAll('#default-dataset-form input.dd-field[oninput^="ddSampleChanged"]')) {
            if (control.value) ddLookupSample(control.id);
        }
        input.value = '';
        resetCreatedDefaultDataset();
        ddShowLoaded({ mfid: res.dataset_mfid, name: res.dataset_name });
    } catch (e) {
        status.textContent = `Load failed: ${e.message}`;
    }
}

function ddClearLoaded() {
    ddShowLoaded(null);
    ddResetForm();
}

function ddFormMetadata() {
    const metadata = {};
    for (const field of document.querySelectorAll('#default-dataset-form .dd-field')) {
        const value = field.value.trim();
        if (!value || field.closest('[data-requires-field]')?.classList.contains('hidden')) continue;
        const section = field.dataset.section;
        const target = section ? (metadata[section] = metadata[section] || {}) : metadata;
        target[field.dataset.key] = value;
    }
    for (const row of document.querySelectorAll('#default-dataset-form .dd-device')) {
        const device = row.value.trim();
        const purpose = row.closest('.input-row').querySelector('.dd-purpose').value;
        if (device && purpose) metadata.mass_flow = { ...metadata.mass_flow, [purpose]: device };
    }
    return metadata;
}

function resetCreatedDefaultDataset() {
    ddCreated = null;
    document.getElementById('dd-created').classList.add('hidden');
    document.getElementById('dd-print').disabled = true;
}

function printDefaultDataset() {
    return ecPrint('dd-printer', 'dd-print', ddCreated);
}

async function createDefaultDataset(event) {
    event.preventDefault();
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    await saveDefaultDataset('/b30-gc-ec/api/default-datasets', 'POST', 'Created');
}

// The loaded dataset is replaced, so the user confirms it first.
async function overwriteDefaultDataset() {
    if (!ddLoaded) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    if (!confirm(`Overwrite ${ddLoaded.name} (${ddLoaded.mfid}) with the values in the form?\n\n`
        + 'Fields left empty are removed from it. Samples you removed from the form stay linked to it, as unlinking needs an admin. '
        + 'To have all sample-dataset links match the form, or to keep the original as it is, cancel and use "Save as New Dataset".')) return;
    await saveDefaultDataset(`/b30-gc-ec/api/default-datasets/${encodeURIComponent(ddLoaded.mfid)}`, 'PUT', 'Updated');
}

async function saveDefaultDataset(url, method, verb) {
    const buttons = document.querySelectorAll('#dd-create, #dd-overwrite');
    buttons.forEach(b => { b.disabled = true; });
    try {
        const res = await api(url, method, {
            dataset_name: document.getElementById('dd-dataset-name').value.trim(),
            scientific_metadata: ddFormMetadata(),
        });
        document.getElementById('dd-created-name').textContent = res.dataset_name;
        document.getElementById('dd-created-id').innerHTML = `Dataset MFID: ${escapeHtml(res.dataset_mfid)} · `
            + `<a href="${escapeHtml(res.hub_url)}" target="_blank">View in Crucible Hub &rarr;</a>`;
        document.getElementById('dd-created').classList.remove('hidden');
        ddCreated = { mfid: res.dataset_mfid, name: res.dataset_name };
        document.getElementById('dd-print').disabled = false;
        ddShowLoaded(null);
        ddResetForm();
        showAlert('success', `${verb} default parameters dataset ${res.dataset_name} (${res.dataset_mfid})`);
        if (res.still_linked_samples?.length) {
            showAlert('warning', `These samples are no longer named but are still linked to the dataset, as unlinking needs an admin: ${res.still_linked_samples.join(', ')}. `
                + 'To have the sample links match the form exactly, save it as a new dataset instead.');
        }
    } catch (e) {
        showAlert('error', e.message);
    } finally {
        buttons.forEach(b => { b.disabled = false; });
    }
}

// ========== GC Set Planning ==========
//
// One upload is one GC set (FID/TCD logs, their control file and the runs'
// chromatograms), optionally with EC (.mpt) files; EC files can also be uploaded without a
// set. A folder can hold several sets; they are uploaded one at a time, each with its own
// samples and EC files.

const GC_INGESTORS = {
    con: 'GCControlFileIngestor',
    log: 'GCLogIngestor',
    asc: 'GCChromatogramIngestor',
    mpt: 'BiologicMptIngestor',
    // The mass flow .txt has no ingestor yet, so it is uploaded without an ingestion request.
    // Set the class name once crucible-ingestion has one; the upload then requests it.
    massflow: '',
};

// Flag on each EC dataset: the run is to be paired with the GC data (the server's GC_COUPLED_KEY).
const GC_COUPLED_KEY = 'gc_coupled';
const GC_COUPLED_KEYWORD = 'gc-coupled';

let gcPlan = null;
let gcSetIndex = 0;
const gcUploadedSets = new Map(); // datasetName -> confirm results of this page session
let gcEcFiles = []; // { file, parse, coupled } per EC file chosen
let gcMassFlow = null; // { file, packet } once a mass flow file is read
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
    gcCheckInstrumentPort();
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
    gcCheckInstrumentPort();
    await checkSetStatus(gcPlan.sets, { autoSelect: true });
}

// Warns when the channel 1 port of the current set's control file is not the one Crucible
// records for the selected GC instrument. Never changes the selection.
let gcPortCheckToken = 0;

async function gcCheckInstrumentPort() {
    const token = ++gcPortCheckToken;
    const warning = document.getElementById('gc-instrument-warning');
    warning.classList.add('hidden');
    const instrument = document.getElementById('gc-instrument').value;
    const set = gcCurrentSet();
    if (!instrument || !set || !set.controlFiles.length) return;
    try {
        let port = '';
        for (const control of set.controlFiles) {
            port = window.InstrumentParsers.parseGcControlPort(await control.text());
            if (port) break;
        }
        if (!port) return;
        const res = await api('/b30-gc-ec/api/check-gc-instrument', 'POST', { gc_instrument: instrument, port });
        if (token !== gcPortCheckToken || res.status !== 'mismatch') return;
        const others = res.suggested.length ? ` That port belongs to ${res.suggested.join(', ')}.` : '';
        warning.textContent = `The control file uses port ${res.port}, but ${res.instrument_name} is recorded with port ${res.expected_port}.${others} Check that the right GC is selected.`;
        warning.classList.remove('hidden');
    } catch (e) {
        // The check is advisory; a failed lookup is not worth interrupting the upload for.
    }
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
    gcCheckInstrumentPort();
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
    if (pick) addEcFiles([pick.file]);
}

function gcMptSelected(fileList) {
    const files = Array.from(fileList || []);
    document.getElementById('gc-mpt-file').value = '';
    addEcFiles(files);
}

function ecTechniqueOf(entry) {
    return entry.parse.packet.dataset_fields.measurement || entry.parse.packet.scientific_metadata.technique || null;
}

async function addEcFiles(files) {
    const status = document.getElementById('gc-mpt-status');
    const problems = [];
    for (const file of files) {
        if (gcEcFiles.some(e => e.file.name === file.name && e.file.size === file.size)) continue;
        status.textContent = `Reading ${file.name}…`;
        try {
            const parse = await window.InstrumentParsers.parseFilesForPreview([file], GC_INGESTORS.mpt);
            if (parse.skipped.length) {
                problems.push(`${file.name} is not a readable EC-Lab .mpt file.`);
                continue;
            }
            const entry = { file, parse, coupled: false };
            // Chronopotentiometry and chronoamperometry runs start marked; the user can flip each file.
            entry.coupled = window.InstrumentParsers.ecTechniqueCouplesWithGc(ecTechniqueOf(entry));
            gcEcFiles.push(entry);
        } catch (e) {
            problems.push(`Could not read ${file.name}: ${e.message}`);
        }
    }
    renderEcFiles(problems);
}

function removeEcFile(index) {
    gcEcFiles.splice(index, 1);
    renderEcFiles();
}

function clearEcFiles() {
    gcEcFiles = [];
    document.getElementById('gc-mpt-file').value = '';
    renderEcFiles();
}

function setEcCoupled(index, coupled) {
    if (gcEcFiles[index]) gcEcFiles[index].coupled = coupled;
}

function renderEcFiles(problems = []) {
    const el = document.getElementById('gc-mpt-status');
    let html = problems.map(p => `<div class="alert alert-warning" style="font-size:12px; margin-bottom:4px;">${escapeHtml(p)}</div>`).join('');
    if (!gcEcFiles.length) {
        el.innerHTML = html + 'No EC files selected';
        return;
    }
    html += '<table class="preview-table" style="width:100%; font-size:12px;"><thead><tr><th>EC file</th><th>Technique</th><th>Couples with GC</th><th></th></tr></thead><tbody>';
    gcEcFiles.forEach((entry, i) => {
        html += `<tr>
            <td><code>${escapeHtml(entry.file.name)}</code></td>
            <td>${escapeHtml(ecTechniqueOf(entry) || 'unknown')}</td>
            <td style="text-align:center;"><input type="checkbox" ${entry.coupled ? 'checked' : ''} onchange="setEcCoupled(${i}, this.checked)"></td>
            <td><button class="btn btn-secondary" type="button" style="padding:0 6px; font-size:11px;" onclick="removeEcFile(${i})">Remove</button></td>
        </tr>`;
    });
    html += '</tbody></table>';
    el.innerHTML = html;
}

// ========== Mass flow file ==========

function clearSelectedMassFlow() {
    document.getElementById('gc-mf-file').value = '';
    gcMassFlow = null;
    document.getElementById('gc-mf-status').textContent = 'No mass flow file selected';
    const mapping = document.getElementById('gc-mf-mapping');
    mapping.classList.add('hidden');
    mapping.innerHTML = '';
}

async function gcMassFlowSelected(fileList) {
    const file = fileList && fileList[0];
    if (!file) {
        clearSelectedMassFlow();
        return;
    }
    const status = document.getElementById('gc-mf-status');
    status.textContent = `Reading ${file.name}…`;
    try {
        const packet = window.InstrumentParsers.parseMassFlowText(await file.text(), file.name, file.size);
        if (!packet) {
            clearSelectedMassFlow();
            status.textContent = `${file.name} is not a mass flow log (no "Mass Flow [SCCM]_<n>" column).`;
            return;
        }
        gcMassFlow = { file, packet };
    } catch (e) {
        clearSelectedMassFlow();
        status.textContent = `Could not read ${file.name}: ${e.message}`;
        return;
    }
    status.innerHTML = `Mass flow file: <code>${escapeHtml(file.name)}</code> <button class="btn btn-secondary" type="button" style="padding:0 6px; font-size:11px;" onclick="clearSelectedMassFlow()">Clear</button>`;
    renderMassFlowMapping();
}

function massFlowControllers() {
    return gcMassFlow?.packet.scientific_metadata.mass_flow_preview?.controllers || {};
}

// One row per mass flow device (controller or meter) found in the file, with an optional purpose.
function renderMassFlowMapping() {
    const el = document.getElementById('gc-mf-mapping');
    const num = (value, unit) => (value === null || value === undefined ? 'n/a' : `${value} ${unit}`);
    const options = '<option value="">No purpose</option>' +
        MASS_FLOW_PURPOSES.map(([role, label]) => `<option value="${role}">${label}</option>`).join('');
    const rows = Object.entries(massFlowControllers()).map(([id, c]) => `
        <tr>
            <td>Mass flow device ${escapeHtml(id)}</td>
            <td>${escapeHtml(c.gas || 'n/a')}</td>
            <td>${escapeHtml(num(c.mean_flow_sccm, 'sccm'))}</td>
            <td>${escapeHtml(num(c.mean_setpoint_sccm, 'sccm'))}</td>
            <td><select class="gc-mf-role" data-controller="${escapeHtml(id)}" onchange="massFlowRoleChanged(this)">${options}</select></td>
        </tr>`).join('');
    el.innerHTML = `<table class="preview-table" style="width:100%;">
        <thead><tr><th>Mass flow device</th><th>Gas</th><th>Mean flow</th><th>Mean setpoint</th><th>Purpose (optional)</th></tr></thead>
        <tbody>${rows}</tbody></table>`;
    el.classList.remove('hidden');
    applyDefaultMassFlowRoles();
}

// Gives the devices of the mass flow file the purposes the loaded default parameters name, like the
// sample slots only where neither the device nor the purpose is chosen yet. Returns how many it set.
function applyDefaultMassFlowRoles() {
    const selects = Array.from(document.querySelectorAll('.gc-mf-role'));
    let applied = 0;
    const devices = gcDefaultParameters?.massFlowRoles || {};
    for (const [role] of MASS_FLOW_PURPOSES) {
        const device = devices[role];
        if (!device) continue;
        const select = selects.find(s => s.dataset.controller === device);
        if (!select || select.value || selects.some(s => s.value === role)) continue;
        select.value = role;
        applied++;
    }
    return applied;
}

// A purpose is served by one device: choosing it on one row frees it on the others.
function massFlowRoleChanged(changed) {
    if (!changed.value) return;
    for (const select of document.querySelectorAll('.gc-mf-role')) {
        if (select !== changed && select.value === changed.value) select.value = '';
    }
}

// role -> device id for the assigned devices.
function readMassFlowRoles() {
    const roles = {};
    for (const select of document.querySelectorAll('.gc-mf-role')) {
        if (select.value) roles[select.value] = select.dataset.controller;
    }
    return roles;
}

// ========== Preview & Upload Flow ==========

// role -> sample MFID for every filled slot.
function readMaterialInputs() {
    const slots = {};
    for (const role of sampleSlotRoles()) {
        const value = document.getElementById(`gc-${role}-mfid`).value.trim();
        if (value) slots[role] = value;
    }
    return slots;
}

// Crucible sample links carry no role, and two electrodes share a sample_type, so the role of
// each linked sample in this experiment is recorded as sample_roles (role -> sample MFID).
// These set-level values are saved once, on the GC-EC parent (parent_metadata), not on each child.
function buildParentMetadata(prepareRes, comments) {
    const resolved = prepareRes.resolved_materials || {};
    const roles = {};
    for (const [role, sample] of Object.entries(resolved)) {
        if (sample?.sample_mfid) roles[role] = sample.sample_mfid;
    }
    const meta = {};
    if (Object.keys(roles).length) meta.sample_roles = roles;
    if (gcDefaultParameters) meta.default_parameters_dataset_mfid = gcDefaultParameters.dataset_mfid;
    if (comments) meta.comments = comments;
    return meta;
}

function applyUserInputs(packet, keywords) {
    if (keywords.length) {
        packet.keywords = Array.from(new Set([...(packet.keywords || []), ...keywords]));
    }
}

// Shapes the parsed FID/TCD logs into the GC dataset packet of the set.
function prepareGcPacket(gcParse, set) {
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
        // Identifies the (append-only) log across uploads; dataset names can repeat.
        first_run: set.runs[0] || null,
        control_files: set.controlFiles.map(c => c.name),
        chromatogram_count: set.ascFiles.length,
        run_count: set.runs.length,
        missing_chromatograms: set.missingAsc,
    };
}

async function startPreviewAndUpload() {
    if (gcUploadRunning) return;
    if (!currentUserState || !currentUserState.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    // GC files are optional: an upload needs a GC set, EC files, or both.
    const set = gcCurrentSet();
    const ecEntries = gcEcFiles.slice();
    if (!set && !ecEntries.length) {
        showAlert('warning', 'Select a GC data folder with at least one FID/TCD log pair, or at least one EC file.');
        return;
    }
    let status = null;
    if (set) {
        // Whether this set already has a GC dataset decides create vs update, so never preview
        // before the check against Crucible has answered for it.
        if (gcStatusInFlight) await gcStatusInFlight;
        if (!gcSetStatus.has(set.datasetName)) await checkSetStatus([set]);
        status = gcSetStatus.get(set.datasetName);
        if (!status) {
            showAlert('error', 'Could not check this set against Crucible, so it is not uploaded. Use "Retry" in the set card.');
            return;
        }
        if (status.status === 'uploaded' &&
            !confirm(`Every file of set ${set.datasetName} is already in Crucible. Update its metadata and sample links anyway?`)) {
            return;
        }
    }
    // The calibration, and the instrument the GC dataset is filed under, depend on the GC used.
    const gcInstrumentSelect = document.getElementById('gc-instrument');
    const gcInstrument = gcInstrumentSelect.value
        ? { id: gcInstrumentSelect.value, name: gcInstrumentSelect.selectedOptions[0].textContent.trim() }
        : null;
    if (set && !gcInstrument) {
        showAlert('warning', 'Select the GC instrument that measured this set.');
        gcInstrumentSelect.focus();
        return;
    }
    const gcStream = document.getElementById('gc-stream').value;
    // Samples are optional; whichever are given are linked to every dataset of the upload.
    const slots = readMaterialInputs();

    const comments = document.getElementById('gc-comments').value.trim();
    const keywords = document.getElementById('gc-keywords').value.split(',').map(s => s.trim()).filter(Boolean);
    const massFlow = gcMassFlow;
    showAlert('info', 'Reading files and generating preview…');

    try {
        const parsers = window.InstrumentParsers;
        const gcSha = set ? await parsers.computeBlobSha256(set.fidLog.file) : null;
        const ecShas = [];
        for (const entry of ecEntries) ecShas.push(await parsers.computeBlobSha256(entry.file));
        const mfSha = massFlow ? await parsers.computeBlobSha256(massFlow.file) : null;

        const gcParse = set ? await parsers.parseFilesForPreview([set.fidLog.file, set.tcdLog.file], GC_INGESTORS.log) : null;
        const gcPacket = gcParse ? gcParse.packet : null;
        if (gcPacket) prepareGcPacket(gcParse, set);

        // The EC files were parsed when chosen. The "Couples with GC" choice is recorded on each
        // dataset (gc_coupled) with a keyword, so analysis can find the runs to pair itself.
        const ecParses = ecEntries.map(entry => {
            const parse = structuredClone(entry.parse);
            parse.packet.scientific_metadata[GC_COUPLED_KEY] = entry.coupled;
            if (entry.coupled) parse.packet.keywords = [...(parse.packet.keywords || []), GC_COUPLED_KEYWORD];
            return parse;
        });

        let mfPacket = null;
        if (massFlow) {
            mfPacket = structuredClone(massFlow.packet);
            const roles = readMassFlowRoles();
            if (Object.keys(roles).length) mfPacket.scientific_metadata[parsers.MASS_FLOW_ROLES_KEY] = roles;
        }

        const flow = set ? gcOutletFlowRate(gcStream) : null;
        const prepareRes = await api('/b30-gc-ec/api/prepare-preview', 'POST', {
            // A set found by the status check updates its existing GC dataset.
            gc_dsid: status?.gc_dsid || null,
            // Lets the backend find the set's GC dataset itself if the page's status is stale.
            set_name: set ? set.datasetName : null,
            first_run: set ? set.runs[0] || null : null,
            // The run's first injection picks the calibration that was in force.
            gc_timestamp: gcPacket ? gcPacket.dataset_fields.timestamp || null : null,
            flow_rate_sccm: flow ? flow.rate : null,
            gc_sha256: gcSha,
            gc_instrument: set ? gcInstrument.id : null,
            ecs: ecEntries.map((entry, i) => ({ sha256: ecShas[i], filename: entry.file.name })),
            mf_sha256: mfSha,
            mf_filename: massFlow ? massFlow.file.name : null,
            ...Object.fromEntries(Object.entries(slots).map(([role, mfid]) => [`${role}_sample_mfid`, mfid])),
        });

        prepareRes.flow_rate_source = flow ? flow.source : null;
        // A calibration done after this run's first injection is only used if the user chooses it.
        // Without an outlet flow rate the preview lets the user choose among all calibrations instead.
        let useNewestCalibration = false;
        const newer = set && !prepareRes.calibration_choices?.length ? prepareRes.newer_calibration : null;
        if (newer) {
            const current = prepareRes.calibration;
            const name = cal => `${cal.dataset_name || cal.dataset_mfid} (${cal.timestamp || 'no timestamp'}`
                + (flow ? `, ${calibrationFlowRate(cal)})` : ')');
            useNewestCalibration = confirm(
                `A newer calibration of ${gcInstrument.name} than this run's first injection was found: ${name(newer)}.\n\n`
                + `Use it instead of ${current ? name(current) : 'no calibration'}?\n\n`
                + 'OK = use the newest calibration, Cancel = keep the one from before the run.');
            if (useNewestCalibration) prepareRes.calibration = newer;
        }

        if (gcPacket) applyUserInputs(gcPacket, keywords);
        for (const parse of ecParses) applyUserInputs(parse.packet, keywords);
        if (mfPacket) applyUserInputs(mfPacket, keywords);
        const parentMeta = buildParentMetadata(prepareRes, comments);

        renderPreviewModal({
            set,
            ecEntries,
            gc: gcParse ? { ...gcParse, prep: prepareRes.gc } : null,
            ecs: ecParses.map((parse, i) => ({ ...parse, prep: prepareRes.ecs[i] })),
            mf: mfPacket ? {
                packet: mfPacket,
                collisions: [],
                per_file: [{ file: massFlow.file.name, ingestion_class: GC_INGESTORS.massflow }],
                skipped: [],
                prep: prepareRes.mf,
            } : null,
            massFlow,
            prepareRes,
            slots,
            gcInstrument: set ? gcInstrument : null,
            gcStream,
            useNewestCalibration,
            parentMeta,
        });
    } catch (e) {
        showAlert('error', `Preview generation failed: ${e.message}`);
    }
}

// The outlet flow rate (sccm) of the stream the GC analyzes, as { rate, source }, or null when none
// is known. The mean flow of the device given the stream's outlet purpose in the mass flow file
// comes first; the outlet flow rate of the loaded default parameters ("n/a" or empty: none) is the
// fallback. The calibration made at the closest flow rate is used when it is known.
function gcOutletFlowRate(stream) {
    const device = readMassFlowRoles()[`${stream}_outlet`];
    const measured = device ? massFlowControllers()[device]?.mean_flow_sccm : null;
    if (Number.isFinite(measured) && measured > 0) return { rate: measured, source: 'mass flow file' };
    const value = ((gcDefaultParameters?.parameters || {})[stream] || {}).outlet_gas_flow_rate_sccm;
    const rate = Number(value);
    return value && Number.isFinite(rate) && rate > 0 ? { rate, source: 'default parameters' } : null;
}

function calibrationFlowRate(cal) {
    return cal.flow_rate_sccm === null || cal.flow_rate_sccm === undefined
        ? 'no flow rate recorded' : `made at ${cal.flow_rate_sccm} sccm`;
}

// Set from the linked samples and the page's choices, not edited in the preview.
function isMaterialKey(key) {
    return key.startsWith('sample_roles') || key.startsWith('mass_flow_roles') || key === GC_COUPLED_KEY;
}

// Nested metadata is grouped by its full path (e.g. log_preview > FID); the mass flow
// controllers read as devices.
function metadataGroupTitle(labels) {
    if (!labels.length) return 'General';
    if (labels[1] === 'controllers' && labels[2]) return `Mass flow device ${labels[2]}`;
    return labels.join(' \u203a ');
}

// What the GC-EC parent dataset carries once for the whole upload.
function renderParentSection(parentMeta) {
    const roles = Object.entries(parentMeta.sample_roles || {}).map(([role, mfid]) =>
        `${escapeHtml(role.replace('_', ' '))}: <code>${escapeHtml(mfid)}</code>`);
    let html = '<h3 style="margin:16px 0 6px; color:#1a365d;">GC-EC parent dataset</h3>';
    html += '<p class="help-text" style="margin-bottom:6px;">Saved once on the parent, not repeated on the GC, EC and mass flow datasets.</p>';
    html += '<div style="background:#f7fafc; padding:8px 10px; border-radius:4px; border:1px solid #e2e8f0;">';
    html += `<strong>Sample roles:</strong> ${roles.length ? roles.join(', ') : '<em>none</em>'}`;
    html += `<br><strong>Default parameters dataset:</strong> ${parentMeta.default_parameters_dataset_mfid ? `<code>${escapeHtml(parentMeta.default_parameters_dataset_mfid)}</code>` : '<em>none</em>'}`;
    html += `<br><strong>Comments:</strong> ${parentMeta.comments ? escapeHtml(parentMeta.comments) : '<em>none</em>'}`;
    html += '</div>';
    return html;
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
    html += '<div style="display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:10px; margin-bottom:12px;">';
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
        const groupName = metadataGroupTitle(desc.group_labels);
        (groups[groupName] = groups[groupName] || []).push(desc);
    });
    for (const [groupName, descs] of Object.entries(groups)) {
        html += `<details style="margin-bottom:8px; border:1px solid #e2e8f0; border-radius:4px; padding:6px 10px; background:#fff;">
            <summary style="font-weight:700; cursor:pointer; color:#2d3748;">${escapeHtml(groupName)} (${descs.length} fields)</summary>
            <div style="display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:8px; margin-top:8px;">`;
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

// The loaded default parameters, laid out like the Default Dataset tab. Sample fields show the
// sample linked to that slot in this upload (set on the Entry tab); the rest are editable here.
function renderDefaultParameters(prepareRes) {
    const values = gcDefaultParameters.parameters || {};
    const resolved = prepareRes.resolved_materials || {};
    const inputStyle = 'width:100%; padding:5px; border:1px solid #cbd5e0; border-radius:4px;';
    let html = `<h3 style="margin:16px 0 6px; color:#1a365d;">Default parameters: ${escapeHtml(gcDefaultParameters.dataset_name)}</h3>
        <p class="help-text" style="margin-bottom:6px;">Loaded from <code>${escapeHtml(gcDefaultParameters.dataset_mfid)}</code>. Edit any value for this upload; it is saved on the GC-EC parent as default_parameters.</p>`;
    for (const section of DEFAULT_DATASET_SECTIONS) {
        const given = (section.key ? values[section.key] : values) || {};
        // Entry tab choices (GC, mass flow device purposes) are set there, not shown here.
        const fields = section.fields.filter(field => !field.entry);
        if (!fields.length) continue;
        html += `<div class="subsection-header" style="margin-top:10px;">${escapeHtml(section.label)}</div>`;
        html += '<div class="params-grid">';
        for (const field of fields) {
            const id = `dp_${section.key || 'top'}_${field.key}`;
            let control;
            if (field.type === 'sample') {
                const sample = resolved[field.slot];
                control = `<input type="text" readonly value="${escapeHtml(sample ? `${sample.sample_name} (${sample.sample_mfid})` : 'not set')}" style="${inputStyle} background:#edf2f7; cursor:not-allowed;">`;
            } else if (field.type === 'select') {
                const current = given[field.key] || '';
                const options = [...field.options, ...(current && !field.options.includes(current) ? [current] : [])];
                const onchange = ' onchange="dpUpdateVisibility()"';
                control = `<select id="${id}"${onchange} style="${inputStyle}"><option value="">Select…</option>${options.map(o =>
                    `<option value="${escapeHtml(o)}"${o === current ? ' selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
            } else {
                control = `<input type="text" id="${id}" value="${escapeHtml(given[field.key] || '')}" placeholder="${escapeHtml(field.placeholder || '')}" style="${inputStyle}">`;
            }
            const requires = field.requires
                ? ` data-requires-section="${escapeHtml(section.key)}" data-requires-field="${escapeHtml(field.requires.field)}" data-requires-value="${escapeHtml(field.requires.value)}"` : '';
            html += `<div class="form-group${field.type === 'sample' ? ' span-2' : ''}"${requires}><label>${escapeHtml(field.label)}</label>${control}</div>`;
        }
        html += '</div>';
    }
    return html;
}

// Same rule as the Default Dataset tab, within the preview.
function dpUpdateVisibility() {
    for (const wrapper of document.querySelectorAll('.preview-container [data-requires-field]')) {
        const control = document.getElementById(`dp_${wrapper.dataset.requiresSection || 'top'}_${wrapper.dataset.requiresField}`);
        wrapper.classList.toggle('hidden', !control || control.value !== wrapper.dataset.requiresValue);
    }
}

// The preview's (possibly edited) default parameters, shaped like the default dataset's metadata.
function collectDefaultParameters() {
    const params = {};
    for (const section of DEFAULT_DATASET_SECTIONS) {
        const found = {};
        for (const field of section.fields) {
            if (field.type === 'sample') continue;
            const input = document.getElementById(`dp_${section.key || 'top'}_${field.key}`);
            const value = input?.value.trim();
            if (value && !input.closest('[data-requires-field]')?.classList.contains('hidden')) found[field.key] = value;
        }
        if (section.key) {
            if (Object.keys(found).length) params[section.key] = found;
        } else {
            Object.assign(params, found);
        }
    }
    return params;
}

function calibrationBasis(cal, prepareRes, newest) {
    const flowRate = prepareRes.flow_rate_sccm;
    const when = newest ? 'later than this run' : 'before this run';
    if (flowRate === null || flowRate === undefined) return `the ${newest ? 'newest' : 'latest'} of this instrument (${when})`;
    return `${calibrationFlowRate(cal)}, the closest of this instrument to the outlet flow rate of ${escapeHtml(String(flowRate))} sccm (${escapeHtml(prepareRes.flow_rate_source)}; ${when})`;
}

// Shown only when no outlet flow rate is known for the analyzed stream: the user chooses the calibration.
function renderCalibrationChoice(prepareRes, gcStream) {
    const current = prepareRes.calibration?.dataset_mfid || '';
    const label = cal => `${cal.dataset_name || cal.dataset_mfid} (${cal.timestamp || 'no timestamp'}), ${calibrationFlowRate(cal)}`;
    const options = [`<option value=""${current ? '' : ' selected'}>None (no calibration)</option>`,
        ...prepareRes.calibration_choices.map(cal =>
            `<option value="${escapeHtml(cal.dataset_mfid)}"${cal.dataset_mfid === current ? ' selected' : ''}>${escapeHtml(label(cal))}</option>`)];
    return `<select id="gc-calibration-choice" style="max-width:100%; padding:4px;">${options.join('')}</select>`
        + `<div class="help-text">No outlet flow rate is known for the ${escapeHtml(gcStream)} stream (neither from its outlet device in the mass flow file nor from the default parameters), `
        + 'so choose the calibration. The latest one from before this run is preselected.</div>';
}

function renderPreviewModal(opts) {
    const { set, ecEntries, gc, ecs, mf, massFlow, prepareRes, gcInstrument, gcStream, useNewestCalibration } = opts;
    let html = '<div class="preview-container" style="font-size:13px;">';

    html += '<div style="background:#f7fafc; padding:10px; border-radius:4px; border:1px solid #e2e8f0;">';
    html += set
        ? `<strong>GC set:</strong> ${escapeHtml(set.datasetName)} — ${escapeHtml(set.fidLog.name)}, ${escapeHtml(set.tcdLog.name)}, ${set.controlFiles.length} control file(s), ${set.ascFiles.length} chromatogram(s)<br>`
        : '<strong>GC set:</strong> none (no GC files in this upload)<br>';
    html += '<strong>EC files:</strong> ' + (ecEntries.length
        ? ecEntries.map(e => `${escapeHtml(e.file.name)} (${e.coupled ? 'couples with GC' : 'not coupled with GC'})`).join(', ')
        : 'none');
    html += massFlow ? `<br><strong>Mass flow file:</strong> ${escapeHtml(massFlow.file.name)}` : '<br><strong>Mass flow file:</strong> none';
    const children = [...(set ? ['the GC dataset'] : []),
        ...ecEntries.map((e, i) => (ecEntries.length > 1 ? `EC dataset ${i + 1}` : 'the EC dataset')),
        ...(massFlow ? ['the mass flow dataset'] : [])];
    html += `<br><strong>Datasets:</strong> a GC-EC parent with ${children.join(', ')} as children`;
    if (set) {
        const cal = prepareRes.calibration;
        html += `<br><strong>GC instrument:</strong> ${escapeHtml(gcInstrument.name)}, <strong>stream:</strong> ${escapeHtml(gcStream)}`;
        html += '<br><strong>GC calibration:</strong> ' + (prepareRes.calibration_choices?.length
            ? renderCalibrationChoice(prepareRes, gcStream)
            : cal
                ? `<a href="${escapeHtml(cal.hub_url)}" target="_blank">${escapeHtml(cal.dataset_name || cal.dataset_mfid)}</a> (${escapeHtml(cal.timestamp || '')}), ${calibrationBasis(cal, prepareRes, useNewestCalibration)}`
                : '<em>none found for this instrument from before this run</em>');
    }
    html += '<br><strong>Linked samples (all datasets):</strong> ';
    const r = prepareRes.resolved_materials || {};
    const linked = Object.entries(r).map(([role, sample]) =>
        `${escapeHtml(role.replace('_', ' '))}: ${escapeHtml(sample.sample_name)} (<code>${escapeHtml(sample.sample_mfid)}</code>)`);
    html += linked.length ? linked.join(', ') : '<em>none</em>';
    if (gcDefaultParameters) {
        html += `<br><strong>Default parameters:</strong> ${escapeHtml(gcDefaultParameters.dataset_name)} (<code>${escapeHtml(gcDefaultParameters.dataset_mfid)}</code>)`;
    }
    if (set && set.warnings.length) {
        html += `<div class="alert alert-warning" style="margin-top:8px;">${set.warnings.map(w => escapeHtml(w)).join('<br>')}</div>`;
    }
    html += '</div>';

    html += renderParentSection(opts.parentMeta);
    if (gcDefaultParameters) html += renderDefaultParameters(prepareRes);
    if (gc) html += renderPacketSection('gc', 'GC dataset', gc);
    ecs.forEach((ec, i) => {
        html += renderPacketSection(`ec${i}`, `EC dataset: ${ec.packet.dataset_fields.dataset_name}`, ec);
    });
    if (mf) html += renderPacketSection('mf', 'Mass flow dataset', mf);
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
        // Without a choice shown the server picks the calibration; with one, "" means none.
        opts.calibrationMfid = document.getElementById('gc-calibration-choice')?.value ?? null;
        restoreModalStyle();
        const defaultParams = gcDefaultParameters ? collectDefaultParameters() : null;
        if (defaultParams) {
            if (Object.keys(defaultParams).length) opts.parentMeta.default_parameters = defaultParams;
            else delete opts.parentMeta.default_parameters;
        }
        if (gc) collectPacketEdits('gc', gc);
        ecs.forEach((ec, i) => collectPacketEdits(`ec${i}`, ec));
        if (mf) collectPacketEdits('mf', mf);
        await executeConfirmAndUpload(opts);
    }, 'Confirm & Upload');
    if (gcDefaultParameters) dpUpdateVisibility();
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
    const { set, ecEntries, gc, ecs, mf, massFlow, prepareRes, slots, gcInstrument, gcStream, useNewestCalibration, parentMeta,
        calibrationMfid } = opts;
    // What the upload is called in messages and on its QR label: the parent's name, which the
    // server takes from the GC dataset, or the first EC dataset without GC (as edited in the preview).
    const uploadName = (gc || ecs[0]).packet.dataset_fields.dataset_name;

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
        detail: 'Creating/updating the GC-EC parent and its GC, EC and mass flow dataset records in Crucible...',
    });

    gcUploadRunning = true;
    const releaseGuard = beginUploadTabGuard();
    const notes = [];
    const failures = [];
    try {
        const confirmRes = await api('/b30-gc-ec/api/confirm-upload', 'POST', {
            gc: gc ? finalizePacket(gc, prepareRes) : null,
            ecs: ecs.map(ec => finalizePacket(ec, prepareRes)),
            mf: mf ? finalizePacket(mf, prepareRes) : null,
            gc_instrument: gc && gcInstrument ? gcInstrument.id : null,
            gc_stream: gcStream,
            use_newest_calibration: !!useNewestCalibration,
            flow_rate_sccm: prepareRes.flow_rate_sccm ?? null,
            calibration_mfid: calibrationMfid || null,
            no_calibration: calibrationMfid === '',
            parent_metadata: parentMeta,
            ...Object.fromEntries(Object.entries(slots).map(([role, mfid]) => [`${role}_sample_mfid`, mfid])),
        });
        const gcMfid = confirmRes.gc?.dataset_mfid || null;
        const mfMfid = confirmRes.mf?.dataset_mfid || null;

        // What the GC dataset holds right now decides, per file, skip / replace / upload.
        let fileStates = {};
        if (set) {
            progressCtrl.update({ label: 'Comparing with Crucible', detail: 'Checking which files are already stored...' });
            const statusRes = await api('/b30-gc-ec/api/set-status', 'POST', { sets: [await setStatusPayload(set, gcMfid)] });
            fileStates = (statusRes.sets?.[0]?.files) || {};
        }
        const stateOf = (file) => fileStates[file.name] || { state: 'new' };
        const allGc = set ? gcSetInputs(set).map(i => i.file) : [];
        const gcToSend = allGc.filter(f => stateOf(f).state !== 'stored');
        const replaced = gcToSend.filter(f => stateOf(f).state === 'changed');
        const conToSend = gcToSend.filter(f => gcExt(f.name) === 'con');
        const otherToSend = gcToSend.filter(f => gcExt(f.name) !== 'con');
        // prepare-preview found each EC file's state in a reused EC dataset: skip it when stored,
        // replace it when its content changed; otherwise fall back to the stored file names.
        const ecItems = ecEntries.map((entry, i) => {
            const file = prepareRes.ecs[i]?.file || null;
            const mfid = confirmRes.ecs[i].dataset_mfid;
            const existing = new Set(confirmRes.ecs[i].existing_filenames || []);
            const stored = file ? file.state === 'stored' : existing.has(entry.file.name);
            return {
                file: entry.file, mfid, prepFile: file, stored,
                replace: file && file.state === 'changed' && file.file_mfid && file.etag
                    ? { fileMfid: file.file_mfid, etag: file.etag } : undefined,
            };
        });
        const mptToUpload = ecItems.filter(item => !item.stored);
        // The mass flow file is handled the same way, in its own dataset.
        const mfFile = prepareRes.mf?.file || null;
        const mfExisting = new Set(confirmRes.mf?.existing_filenames || []);
        const mfStored = mfFile ? mfFile.state === 'stored' : (massFlow && mfExisting.has(massFlow.file.name));
        const mfToUpload = massFlow && mfMfid && !mfStored ? [massFlow.file] : [];
        const mfReplace = mfFile && mfFile.state === 'changed' && mfFile.file_mfid && mfFile.etag
            ? { fileMfid: mfFile.file_mfid, etag: mfFile.etag } : undefined;
        const mfIngestion = GC_INGESTORS.massflow
            ? () => ({ requested: true, ingestionClass: GC_INGESTORS.massflow }) : undefined;
        const skipped = allGc.length - gcToSend.length;
        if (skipped) notes.push(`${skipped} GC file(s) were already stored unchanged and were skipped.`);
        if (replaced.length) notes.push(`${replaced.length} changed file(s) replaced: ${replaced.map(f => f.name).join(', ')}.`);

        const allFiles = [...conToSend, ...otherToSend, ...mptToUpload.map(item => item.file), ...mfToUpload];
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
        if (gcMfid) {
            collect(await upload.uploadFiles({
                datasetMfid: gcMfid, files: [...conToSend, ...otherToSend], replaceFor, onProgress,
            }));
        }
        // 2. Each EC file is in its own dataset, so its ingestion can start right away.
        for (const item of mptToUpload) {
            collect(await upload.uploadFiles({
                datasetMfid: item.mfid,
                files: [item.file],
                replaceFor: () => item.replace,
                ingestion: () => ({ requested: true, ingestionClass: GC_INGESTORS.mpt }),
                onProgress,
            }));
        }

        if (mfToUpload.length) {
            collect(await upload.uploadFiles({
                datasetMfid: mfMfid,
                files: mfToUpload,
                replaceFor: () => mfReplace,
                ingestion: mfIngestion,
                onProgress,
            }));
        }

        // A stored EC file whose ingestion never ran (e.g. the request failed) is requested again;
        // one that is running or has finished is left alone, as for the GC files.
        for (const item of ecItems) {
            const ingestion = item.prepFile?.ingestion;
            if (!item.stored || !item.prepFile?.file_mfid || (ingestion && ingestion.current)) continue;
            try {
                await upload.requestIngestion({ datasetMfid: item.mfid, fileMfid: item.prepFile.file_mfid, ingestionClass: GC_INGESTORS.mpt });
                notes.push(`${item.file.name}: ingestion requested again (it had not run).`);
            } catch (e) {
                failures.push(`${item.file.name} (ingestion request): ${e.message}`);
            }
        }

        // Likewise a stored mass flow file, once an ingestor is configured for it.
        if (mfIngestion && mfStored && mfFile?.file_mfid && !(mfFile.ingestion && mfFile.ingestion.current)) {
            try {
                await upload.requestIngestion({ datasetMfid: mfMfid, fileMfid: mfFile.file_mfid, ingestionClass: GC_INGESTORS.massflow });
                notes.push(`${massFlow.file.name}: ingestion requested again (it had not run).`);
            } catch (e) {
                failures.push(`${massFlow.file.name} (ingestion request): ${e.message}`);
            }
        }

        // 3. Ingestion, in order, from Crucible's current state of the dataset.
        if (set) {
            progressCtrl.update({ label: 'Starting ingestion', detail: 'Reading the ingestion state from Crucible...' });
            const ingestion = await runSetIngestion(set, gcMfid, progressCtrl);
            notes.push(...ingestion.notes);
        }

        progressCtrl.hideNotice();
        const link = (label, result) => `<a href="${escapeHtml(result.hub_url)}" target="_blank" style="font-weight:700; color:#1a365d; text-decoration:underline;">${label} ${escapeHtml(result.dataset_mfid)} &rarr;</a>`;
        const links = [link('GC-EC parent dataset', confirmRes.parent)];
        if (confirmRes.gc) links.push(link('GC dataset', confirmRes.gc));
        confirmRes.ecs.forEach((ec, i) => links.push(link(`EC dataset ${ecEntries[i].file.name}`, ec)));
        if (mfMfid) links.push(link('Mass flow dataset', confirmRes.mf));
        if (confirmRes.calibration && !confirmRes.calibration_warning) links.push(link('Linked GC calibration', confirmRes.calibration));
        if (confirmRes.calibration_warning) notes.push(confirmRes.calibration_warning);
        const notesHtml = notes.length ? `<div style="margin-top:6px; font-size:12px;">${notes.map(n => escapeHtml(n)).join('<br>')}</div>` : '';
        if (failures.length) {
            progressCtrl.update({ label: 'Upload finished with errors', detail: `${failures.length} problem(s)`, percent: 100 });
            resultEl.innerHTML = `<div class="alert alert-error" style="margin-top:10px;">
                <strong>${escapeHtml(uploadName)}: ${failures.length} problem(s).</strong> Run the upload again to retry; stored files are skipped.<br>
                ${failures.map(f => escapeHtml(f)).join('<br>')}<br>${links.join('<br>')}${notesHtml}</div>`;
            showAlert('error', `Upload of ${uploadName} finished with errors`);
            return;
        }
        progressCtrl.update({ label: 'Upload Complete', detail: `${uploadName} uploaded`, percent: 100, isDone: true });
        // The QR print button only exists on success; it prints the GC-EC parent's MFID.
        const parentPrintItem = { mfid: confirmRes.parent.dataset_mfid, name: uploadName };
        resultEl.innerHTML = `<div class="alert alert-success" style="margin-top:10px;">
            <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between;">
                <strong>${escapeHtml(uploadName)} uploaded.</strong>
                <div class="input-row" style="margin:0;">
                    <select id="gc-parent-printer" class="ec-printer-select"><option value="">Loading printers…</option></select>
                    <button type="button" class="btn btn-primary" id="gc-parent-print">Print QR Code</button>
                </div>
            </div>
            ${links.join('<br>')}${notesHtml}</div>`;
        populatePrinterSelect('gc-parent-printer');
        document.getElementById('gc-parent-print').addEventListener('click',
            () => ecPrint('gc-parent-printer', 'gc-parent-print', parentPrintItem));
        showAlert('success', `Upload complete for ${uploadName}`, { linkUrl: confirmRes.parent.hub_url || hubDatasetUrl(confirmRes.parent.dataset_mfid) });
        gcUploadRunning = false;
        if (set) {
            gcUploadedSets.set(set.datasetName, confirmRes);
            await checkSetStatus([set]);
            offerNextSet();
        } else {
            // An EC-only upload has no set to move on from; start the next one fresh.
            resetPerSetInputs();
        }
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
         <p class="help-text">The samples and the EC and mass flow files are cleared for the next set. Keywords and comments are kept.</p>`,
        () => {
            gcSetIndex = next;
            resetPerSetInputs();
            renderGcPlan();
            document.getElementById('section-materials')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            showAlert('info', `Set ${nextName} selected. Enter its samples and EC and mass flow files, then upload.`);
        },
        'Continue',
    );
}

function resetPerSetInputs() {
    resetSampleSlots();
    clearEcFiles();
    clearSelectedMassFlow();
}
