// B30 GC-EC preview and upload script.

let currentPreviewPacket = null;
let currentPreviewPrepareData = null;

// Multipart fetch wrapper that normalises errors the same way api() does (fix 5).
async function apiFetch(url, formData) {
    const res = await fetch(url, { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.status = res.status;
        err.data = data;
        throw err;
    }
    return data;
}

document.addEventListener('DOMContentLoaded', async () => {
    await loadUserState();
    await populatePrinterSelect('printer-select');
    await Promise.all([
        populatePrinterSelect('cell-design-printer'),
        populatePrinterSelect('membrane-printer'),
        populatePrinterSelect('ref-electrode-printer'),
    ]);
});

// Called when the shared project select changes — covers all tabs.
async function gcEcSetProject() {
    await setProject();
    if (typeof checkElectrolyteName === 'function') {
        checkElectrolyteName();
    }
}

// ========== Material Sample Lookup ==========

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

// ========== Default Dataset Auto-Load ==========

async function gcLookupDefaultDataset() {
    const mfidEl = document.getElementById('gc-default-parameters-mfid');
    const statusEl = document.getElementById('gc-default-dataset-status');
    const mfid = mfidEl.value.trim();
    if (!mfid) return;
    statusEl.textContent = 'Loading…';
    statusEl.style.color = '#4a5568';
    try {
        const res = await api('/b30-gc-ec/api/lookup-dataset', 'POST', { dataset_mfid: mfid });
        statusEl.textContent = `✓ ${res.dataset_name}`;
        statusEl.style.color = '#22543d';

        // Auto-populate sample MFIDs from the dataset's scientific metadata
        const meta = res.scientific_metadata || {};
        const autoFill = [
            [meta?.anode?.electrolyte_mfid,          'anolyte'],
            [meta?.cathode?.electrolyte_mfid,         'catholyte'],
            [meta?.cell?.sample_mfid,                 'cell-design'],
            [meta?.membrane?.sample_mfid,             'membrane'],
            [meta?.reference_electrode?.sample_mfid,  'ref-electrode'],
        ];
        for (const [val, kind] of autoFill) {
            if (val) {
                const input = document.getElementById(`gc-${kind}-mfid`);
                if (input && !input.value.trim()) {
                    input.value = val;
                    gcMaterialChanged(kind);
                    gcLookupMaterial(kind);
                }
            }
        }
    } catch (e) {
        statusEl.textContent = `Lookup failed: ${e.message}`;
        statusEl.style.color = '#9b2c2c';
    }
}

function gcClearDefaultDataset() {
    document.getElementById('gc-default-parameters-mfid').value = '';
    const statusEl = document.getElementById('gc-default-dataset-status');
    statusEl.textContent = '';
}

// ========== Preview & Upload Flow ==========

function gcAutoFillDatasetName(input) {
    const nameEl = document.getElementById('gc-dataset-name');
    if (nameEl && !nameEl.value.trim() && input.files?.length) {
        nameEl.value = input.files[0].name.replace(/\.[^/.]+$/, '');
    }
}

async function startPreviewAndUpload() {
    if (!currentUserState || !currentUserState.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const fileInput = document.getElementById('gc-files');
    const files = Array.from(fileInput.files || []);
    if (!files.length) {
        showAlert('warning', 'Please select at least one file to upload.');
        return;
    }

    const anodeMfid = document.getElementById('gc-anode-mfid').value.trim();
    const anolyteMfid = document.getElementById('gc-anolyte-mfid').value.trim();
    const cathodeMfid = document.getElementById('gc-cathode-mfid').value.trim();
    const catholyteMfid = document.getElementById('gc-catholyte-mfid').value.trim();
    const cellDesignMfid = document.getElementById('gc-cell-design-mfid').value.trim();
    const membraneMfid = document.getElementById('gc-membrane-mfid').value.trim();
    const refElectrodeMfid = document.getElementById('gc-ref-electrode-mfid').value.trim();
    const defaultDatasetMfid = document.getElementById('gc-default-parameters-mfid').value.trim();

    const requestedIngestor = document.getElementById('gc-ingestor').value;
    const comments = document.getElementById('gc-comments').value.trim();
    const rawKeywords = document.getElementById('gc-keywords').value;
    const keywords = rawKeywords.split(',').map(s => s.trim()).filter(Boolean);

    // ── Direct upload (no Vite bundle) ──────────────────────────────────────
    if (!window.InstrumentParsers?.computeBlobSha256) {
        await gcDirectUpload({
            files, anodeMfid, anolyteMfid, cathodeMfid, catholyteMfid,
            cellDesignMfid, membraneMfid, refElectrodeMfid,
            defaultDatasetMfid,
            requestedIngestor, comments, keywords,
        });
        return;
    }

    // ── Full preview flow (requires Vite bundle) ─────────────────────────────
    showAlert('info', 'Reading files and generating preview…');

    try {
        // 1. Hash first file for dataset reuse check
        const firstSha = await window.InstrumentParsers.computeBlobSha256(files[0]);

        // 2. Parse files locally
        const parseRes = await window.InstrumentParsers.parseFilesForPreview(files, requestedIngestor);
        const { packet, collisions, per_file, skipped } = parseRes;

        // 3. Prepare preview on backend (read-only)
        const prepareRes = await api('/b30-gc-ec/api/prepare-preview', 'POST', {
            first_file_sha256: firstSha,
            anode_sample_mfid: anodeMfid || null,
            anolyte_sample_mfid: anolyteMfid || null,
            cathode_sample_mfid: cathodeMfid || null,
            catholyte_sample_mfid: catholyteMfid || null,
            cell_design_sample_mfid: cellDesignMfid || null,
            membrane_sample_mfid: membraneMfid || null,
            ref_electrode_sample_mfid: refElectrodeMfid || null,
            default_dataset_mfid: defaultDatasetMfid || null,
        });

        // 4. Merge resolved materials into packet scientific metadata
        const rm = prepareRes.resolved_materials || {};
        for (const [key, val] of Object.entries(rm)) {
            if (val) packet.scientific_metadata[key] = val;
        }
        if (comments) {
            packet.scientific_metadata.comments = comments;
        }
        if (keywords.length) {
            packet.keywords = Array.from(new Set([...(packet.keywords || []), ...keywords]));
        }

        currentPreviewPacket = packet;
        currentPreviewPrepareData = prepareRes;

        // 5. Open rich Preview Modal
        renderPreviewModal({
            packet, collisions, per_file, skipped, prepareRes, files,
            anodeMfid, anolyteMfid, cathodeMfid, catholyteMfid,
            cellDesignMfid, membraneMfid, refElectrodeMfid,
            defaultDatasetMfid, requestedIngestor,
        });

    } catch (e) {
        showAlert('error', `Preview generation failed: ${e.message}`);
    }
}

async function gcDirectUpload({ files, anodeMfid, anolyteMfid, cathodeMfid, catholyteMfid,
                                cellDesignMfid, membraneMfid, refElectrodeMfid,
                                defaultDatasetMfid,
                                requestedIngestor, comments, keywords }) {
    const datasetName = document.getElementById('gc-dataset-name')?.value.trim()
        || files[0].name.replace(/\.[^/.]+$/, '');

    const progressSection = document.getElementById('section-progress');
    const progressEl = document.getElementById('gc-upload-progress');
    const resultEl = document.getElementById('gc-upload-result');
    progressSection.classList.remove('hidden');
    resultEl.innerHTML = '';
    try { progressSection.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }); } catch {}

    const progressCtrl = renderSingleUploadProgress(progressEl, {
        label: `Uploading ${files.length} file(s) to Crucible…`,
        detail: 'Sending files to server…',
    });
    const releaseGuard = beginUploadTabGuard();

    try {
        const form = new FormData();
        form.append('dataset_name', datasetName);
        form.append('keywords', keywords.join(','));
        form.append('comments', comments);
        form.append('ingestor', requestedIngestor || '');
        if (anodeMfid)          form.append('anode_sample_mfid',        anodeMfid);
        if (anolyteMfid)        form.append('anolyte_sample_mfid',      anolyteMfid);
        if (cathodeMfid)        form.append('cathode_sample_mfid',      cathodeMfid);
        if (catholyteMfid)      form.append('catholyte_sample_mfid',    catholyteMfid);
        if (cellDesignMfid)     form.append('cell_design_sample_mfid',  cellDesignMfid);
        if (membraneMfid)       form.append('membrane_sample_mfid',     membraneMfid);
        if (refElectrodeMfid)   form.append('ref_electrode_sample_mfid', refElectrodeMfid);
        if (defaultDatasetMfid) form.append('default_dataset_mfid',     defaultDatasetMfid);
        for (const f of files) form.append('files', f);

        const json = await apiFetch('/b30-gc-ec/api/direct-upload', form);

        progressCtrl.update({ label: 'Upload Complete', detail: '', percent: 100, isDone: true });
        progressCtrl.hideNotice();
        resultEl.innerHTML = `<div class="alert alert-success" style="margin-top:10px;">
            <strong>Upload Complete!</strong> Dataset: <code>${escapeHtml(json.dataset_mfid)}</code><br>
            <a href="${escapeHtml(json.hub_url)}" target="_blank" style="font-weight:700; color:#1a365d; text-decoration:underline;">
                View Dataset in Crucible Hub &rarr;
            </a>
        </div>`;
        showAlert('success', `Uploaded: ${json.dataset_name} (${json.dataset_mfid})`, { linkUrl: json.hub_url });
    } catch (e) {
        progressEl.innerHTML = `<div class="alert alert-error">Upload failed: ${escapeHtml(e.message)}</div>`;
        showAlert('error', `Upload failed: ${e.message}`);
    } finally {
        releaseGuard();
    }
}

function renderPreviewModal(opts) {
    const { packet, collisions, per_file, skipped, prepareRes, files, anodeMfid, anolyteMfid, cathodeMfid, catholyteMfid, cellDesignMfid, membraneMfid, refElectrodeMfid, defaultDatasetMfid, requestedIngestor } = opts;

    const datasetDescriptors = window.InstrumentParsers.buildDatasetFormDescriptor(packet.dataset_fields);
    const metadataDescriptors = window.InstrumentParsers.buildFormDescriptor(packet.scientific_metadata);
    const otherFields = window.InstrumentParsers.otherDatasetFields(packet.dataset_fields);

    let html = '<div class="preview-container" style="font-size:13px;">';

    // Status badge
    html += '<div style="margin-bottom:12px;">';
    if (prepareRes.reused_dataset) {
        html += `<span style="background:#feebc8; color:#744210; border:1px solid #ecc94b; padding:4px 10px; border-radius:4px; font-weight:600;">
            Will update existing dataset: ${escapeHtml(prepareRes.dsid)}
        </span>`;
    } else {
        html += `<span style="background:#bee3f8; color:#2a4365; border:1px solid #90cdf4; padding:4px 10px; border-radius:4px; font-weight:600;">
            New dataset will be created on confirm
        </span>`;
    }
    html += '</div>';

    // Per-file parser summary
    html += '<div style="margin-bottom:12px; background:#edf2f7; padding:8px 12px; border-radius:4px;">';
    html += '<strong>Files &amp; Ingestors:</strong><ul style="margin:4px 0 0 16px; padding:0;">';
    per_file.forEach(pf => {
        html += `<li><code>${escapeHtml(pf.file)}</code> &rarr; <em>${escapeHtml(pf.ingestion_class || 'auto')}</em></li>`;
    });
    html += '</ul></div>';

    // Skipped warning
    if (skipped && skipped.length) {
        html += `<div class="alert alert-warning" style="margin-bottom:12px;">
            <strong>Warning:</strong> ${skipped.length} file(s) could not be parsed: ${escapeHtml(skipped.join(', '))}
        </div>`;
    }

    // Collisions table
    if (collisions && collisions.length) {
        html += '<div style="margin-bottom:12px; border:1px solid #fed7d7; background:#fff5f5; padding:8px; border-radius:4px;">';
        html += '<strong style="color:#9b2c2c;">Metadata Collisions:</strong>';
        html += '<table class="preview-table" style="width:100%; margin-top:4px;">';
        html += '<thead><tr><th>Field</th><th>Kept</th><th>Discarded</th><th>File</th></tr></thead><tbody>';
        collisions.forEach(c => {
            html += `<tr>
                <td><code>${escapeHtml(c.field)}</code></td>
                <td>${escapeHtml(String(c.kept))}</td>
                <td>${escapeHtml(String(c.discarded))}</td>
                <td>${escapeHtml(c.file || '')}</td>
            </tr>`;
        });
        html += '</tbody></table></div>';
    }

    // Editable Dataset Fields
    html += '<h4 style="margin:14px 0 6px; color:#1a365d; border-bottom:1px solid #e2e8f0; padding-bottom:4px;">Dataset Fields</h4>';
    html += '<div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:14px;">';
    datasetDescriptors.forEach(desc => {
        const val = desc.value ?? '';
        html += `<div>
            <label style="font-weight:600; display:block; margin-bottom:2px;">${escapeHtml(desc.label)}</label>
            <input type="text" id="df_${escapeHtml(desc.key)}" value="${escapeHtml(String(val))}" style="width:100%; padding:5px; border:1px solid #cbd5e0; border-radius:4px;">
            <span style="font-size:11px; color:#718096;">${escapeHtml(desc.description)}</span>
        </div>`;
    });
    html += '</div>';

    // Group metadata descriptors by top-level group or section
    html += '<h4 style="margin:14px 0 6px; color:#1a365d; border-bottom:1px solid #e2e8f0; padding-bottom:4px;">Scientific Metadata</h4>';

    const groups = {};
    metadataDescriptors.forEach(desc => {
        const groupName = desc.group_labels.length ? desc.group_labels[0] : 'General';
        if (!groups[groupName]) groups[groupName] = [];
        groups[groupName].push(desc);
    });

    for (const [groupName, descs] of Object.entries(groups)) {
        html += `<details open style="margin-bottom:10px; border:1px solid #e2e8f0; border-radius:4px; padding:6px 10px; background:#fff;">
            <summary style="font-weight:700; cursor:pointer; color:#2d3748;">${escapeHtml(groupName)} (${descs.length} fields)</summary>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-top:8px;">`;

        descs.forEach(desc => {
            const isMaterialField = desc.key.startsWith('anode_material') ||
                                    desc.key.startsWith('cathode_material') ||
                                    desc.key.startsWith('electrolyte');
            const val = desc.value ?? '';
            const missingBadge = desc.missing
                ? '<span style="background:#feebc8; color:#7b341e; font-size:11px; padding:1px 5px; border-radius:3px; margin-left:4px;">Missing</span>'
                : '';
            const isReadonly = !desc.editable || isMaterialField;
            const inputVal = (desc.type === 'array' || typeof val === 'object') ? JSON.stringify(val) : String(val);
            const readonlyAttrs = isReadonly ? 'readonly ' : '';
            const styleAttr = isReadonly
                ? 'style="width:100%; padding:4px 6px; border:1px solid #cbd5e0; border-radius:4px; font-size:12px; background:#edf2f7; cursor:not-allowed;"'
                : 'style="width:100%; padding:4px 6px; border:1px solid #cbd5e0; border-radius:4px; font-size:12px;"';

            html += `<div>
                <label style="font-weight:600; display:block; font-size:12px; margin-bottom:2px;">
                    ${escapeHtml(desc.label)} ${missingBadge}
                </label>
                <input type="text" id="sm_${escapeHtml(desc.key)}" value="${escapeHtml(inputVal)}"
                       data-type="${escapeHtml(desc.type || 'string')}"
                       ${readonlyAttrs}${styleAttr}>
            </div>`;
        });

        html += '</div></details>';
    }

    // Linked samples summary
    const rm = prepareRes.resolved_materials || {};
    const sampleRows = [
        ['Anode',             anodeMfid,        rm.anode_material],
        ['Anolyte',           anolyteMfid,      rm.anolyte],
        ['Cathode',           cathodeMfid,      rm.cathode_material],
        ['Catholyte',         catholyteMfid,    rm.catholyte],
        ['Cell Design',       cellDesignMfid,   rm.cell_design],
        ['Membrane',          membraneMfid,     rm.membrane],
        ['Reference Electrode', refElectrodeMfid, rm.reference_electrode],
    ].filter(([, mfid]) => mfid);
    if (sampleRows.length) {
        html += '<div style="margin-top:14px; background:#f7fafc; padding:10px; border-radius:4px; border:1px solid #e2e8f0;">';
        html += '<strong>Linked Samples:</strong><ul style="margin:4px 0 0 16px; padding:0;">';
        sampleRows.forEach(([label, mfid, resolved]) => {
            const name = resolved?.sample_name || '(not resolved)';
            html += `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(name)} (<code>${escapeHtml(mfid)}</code>)</li>`;
        });
        html += '</ul></div>';
    }

    html += '</div>';

    // Show modal with enlarged style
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
        await executeConfirmAndUpload({
            packet,
            prepareRes,
            datasetDescriptors,
            metadataDescriptors,
            files,
            anodeMfid,
            anolyteMfid,
            cathodeMfid,
            catholyteMfid,
            cellDesignMfid,
            membraneMfid,
            refElectrodeMfid,
            defaultDatasetMfid,
            requestedIngestor,
            per_file,
        });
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

async function executeConfirmAndUpload(opts) {
    const { packet, prepareRes, datasetDescriptors, metadataDescriptors, files, anodeMfid, anolyteMfid, cathodeMfid, catholyteMfid, cellDesignMfid, membraneMfid, refElectrodeMfid, defaultDatasetMfid, requestedIngestor, per_file } = opts;

    // Collect edited dataset fields
    const datasetEdits = {};
    datasetDescriptors.forEach(desc => {
        const input = document.getElementById(`df_${desc.key}`);
        if (input) datasetEdits[desc.key] = input.value;
    });

    // Collect edited scientific metadata
    const metadataEdits = {};
    metadataDescriptors.forEach(desc => {
        const isMaterialField = desc.key.startsWith('anode_material') ||
                                desc.key.startsWith('cathode_material') ||
                                desc.key.startsWith('electrolyte');
        const input = document.getElementById(`sm_${desc.key}`);
        if (input && desc.editable && !isMaterialField) {
            let val = input.value;
            if (desc.type === 'number' || desc.type === 'integer') {
                const num = Number(val);
                if (!isNaN(num) && val.trim() !== '') val = num;
            } else if (desc.type === 'boolean') {
                val = (val.toLowerCase() === 'true');
            } else if (desc.type === 'array') {
                try {
                    val = JSON.parse(val);
                } catch (_) {}
            }
            metadataEdits[desc.key] = val;
        }
    });

    window.InstrumentParsers.applyDatasetFieldEdits(packet, datasetEdits);
    window.InstrumentParsers.applyMetadataEdits(packet, metadataEdits);

    // Attach parse_provenance
    packet.scientific_metadata.parse_provenance = {
        parsed_locally: true,
        parsed_at: new Date().toISOString(),
        reviewed_by: currentUserState.orcid || currentUserState.username || 'unknown',
        files: per_file,
    };

    // Re-attach authoritative resolved material objects
    const rm = prepareRes.resolved_materials || {};
    for (const [key, val] of Object.entries(rm)) {
        if (val) packet.scientific_metadata[key] = val;
    }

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
        label: 'Preparing Dataset',
        detail: 'Creating/updating dataset record in Crucible...',
    });

    const releaseGuard = beginUploadTabGuard();
    try {
        const confirmRes = await api('/b30-gc-ec/api/confirm-upload', 'POST', {
            dsid: prepareRes.dsid,
            dataset_fields: packet.dataset_fields,
            scientific_metadata: packet.scientific_metadata,
            keywords: packet.keywords,
            anode_sample_mfid: anodeMfid || null,
            anolyte_sample_mfid: anolyteMfid || null,
            cathode_sample_mfid: cathodeMfid || null,
            catholyte_sample_mfid: catholyteMfid || null,
            cell_design_sample_mfid: cellDesignMfid || null,
            membrane_sample_mfid: membraneMfid || null,
            ref_electrode_sample_mfid: refElectrodeMfid || null,
            default_dataset_mfid: defaultDatasetMfid || null,
        });

        const datasetMfid = confirmRes.dataset_mfid;
        progressCtrl.update({
            label: `Uploading ${files.length} file(s)`,
            detail: `Dataset ${datasetMfid} ready. Starting file transfer...`,
            percent: 0,
        });

        const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
        const fileUploaded = new Map();

        // Upload files directly to storage
        const uploadResults = await window.CrucibleUpload.uploadFiles({
            datasetMfid,
            files,
            ingestion: (file) => {
                if (requestedIngestor) {
                    return { requested: true, ingestionClass: requestedIngestor };
                }
                const name = file.name.toLowerCase();
                if (name.endsWith('.mpt')) {
                    return { requested: true, ingestionClass: 'BiologicMptIngestor' };
                }
                if (name.endsWith('.log')) {
                    return { requested: true, ingestionClass: 'GCLogIngestor' };
                }
                return { requested: true };
            },
            onProgress: (file, p) => {
                fileUploaded.set(file, Math.min(file.size, p.uploadedBytes));
                let done = 0;
                for (const bytes of fileUploaded.values()) done += bytes;
                const pct = totalBytes ? Math.min(100, Math.floor((100 * done) / totalBytes)) : 100;
                progressCtrl.update({
                    label: `Uploading ${files.length} file(s)`,
                    detail: `Uploading ${file.name} (${pct}%)`,
                    percent: pct,
                });
            },
        });

        const allOk = uploadResults.every(r => r.ok);
        if (allOk) {
            progressCtrl.update({
                label: 'Upload Complete',
                detail: `All ${files.length} file(s) attached to ${datasetMfid}`,
                percent: 100,
                isDone: true,
            });
            progressCtrl.hideNotice();
            resultEl.innerHTML = `<div class="alert alert-success" style="margin-top:10px;">
                <strong>Upload Complete!</strong> Dataset: <code>${escapeHtml(datasetMfid)}</code><br>
                <a href="${escapeHtml(confirmRes.hub_url)}" target="_blank" style="font-weight:700; color:#1a365d; text-decoration:underline;">
                    View Dataset in Crucible Hub &rarr;
                </a>
            </div>`;
            showAlert('success', `Upload complete for dataset ${datasetMfid}`, { linkUrl: confirmRes.hub_url || hubDatasetUrl(datasetMfid) });
        } else {
            progressCtrl.hideNotice();
            const failed = uploadResults.filter(r => !r.ok);
            progressEl.innerHTML = `<div class="alert alert-error">Failed uploading ${failed.length} file(s).</div>`;
        }

    } catch (e) {
        progressEl.innerHTML = `<div class="alert alert-error">Upload failed: ${escapeHtml(e.message)}</div>`;
        showAlert('error', `Upload failed: ${e.message}`);
    } finally {
        releaseGuard();
    }
}

// ========== Simple Sample Tabs (Cell Design, Membrane, Reference Electrode) ==========

// Map tab key → config driving createSimpleSample
const SIMPLE_SAMPLE_CONFIGS = {
    'cell-design': {
        endpoint: '/b30-gc-ec/api/create-cell-design',
        nameId: 'cell-design-name',
        extraPayload: () => ({
            cell_type: document.getElementById('cell-design-type').value,
            active_area_cm2: document.getElementById('cell-design-area').value.trim(),
            description: document.getElementById('cell-design-description').value.trim(),
        }),
        fileGroups: [
            { inputId: 'cell-design-anode-files',   label: 'Anode Endplate',   progressId: 'cell-design-anode-progress',   measurement: 'cell design anode endplate' },
            { inputId: 'cell-design-cathode-files',  label: 'Cathode Endplate', progressId: 'cell-design-cathode-progress', measurement: 'cell design cathode endplate' },
            { inputId: 'cell-design-gasket-files',   label: 'Gaskets',          progressId: 'cell-design-gasket-progress',  measurement: 'cell design gaskets' },
        ],
        printerId: 'cell-design-printer',
        createdContainerId: 'created-cell-design',
        createdNameId: 'created-cell-design-name',
        createdIdId: 'created-cell-design-id',
        printBtnId: 'print-cell-design',
        formId: 'cell-design-form',
    },
    'membrane': {
        endpoint: '/b30-gc-ec/api/create-membrane',
        nameId: 'membrane-name',
        extraPayload: () => ({
            membrane_type: document.getElementById('membrane-type').value.trim(),
            thickness_um: document.getElementById('membrane-thickness').value.trim(),
            acquisition_date: document.getElementById('membrane-acquisition-date').value.trim(),
            date_package_opened: document.getElementById('membrane-package-opened').value.trim(),
            storage_method: document.getElementById('membrane-storage-method').value.trim(),
            pretreatment_method: document.getElementById('membrane-pretreatment').value.trim(),
            purchase_order_number: document.getElementById('membrane-purchase-order').value.trim(),
            batch_number: document.getElementById('membrane-batch-number').value.trim(),
            description: document.getElementById('membrane-description').value.trim(),
        }),
        printerId: 'membrane-printer',
        createdContainerId: 'created-membrane',
        createdNameId: 'created-membrane-name',
        createdIdId: 'created-membrane-id',
        printBtnId: 'print-membrane',
        formId: 'membrane-form',
    },
    'ref-electrode': {
        endpoint: '/b30-gc-ec/api/create-reference-electrode',
        nameId: 'ref-electrode-name',
        extraPayload: () => ({
            electrode_type: document.getElementById('ref-electrode-type').value,
            serial_number: document.getElementById('ref-electrode-serial').value.trim(),
            potential_V_vs_SHE: document.getElementById('ref-electrode-potential').value.trim(),
            date_first_used: document.getElementById('ref-electrode-date-first-used').value.trim(),
            storage_solution: document.getElementById('ref-electrode-storage-solution').value.trim(),
            filling_solution: document.getElementById('ref-electrode-filling-solution').value.trim(),
            description: document.getElementById('ref-electrode-description').value.trim(),
        }),
        printerId: 'ref-electrode-printer',
        createdContainerId: 'created-ref-electrode',
        createdNameId: 'created-ref-electrode-name',
        createdIdId: 'created-ref-electrode-id',
        printBtnId: 'print-ref-electrode',
        formId: 'ref-electrode-form',
    },
};

const simpleSampleCreated = {};

async function createSimpleSample(event, key) {
    event.preventDefault();
    const cfg = SIMPLE_SAMPLE_CONFIGS[key];
    if (!cfg) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const name = document.getElementById(cfg.nameId).value.trim();
    if (!name) {
        showAlert('warning', 'Name is required.');
        return;
    }

    // Collect files before creating anything, so the sample is never created
    // when no-upload-module errors would prevent attaching files.
    let designFiles = [];
    if (cfg.fileInputId) {
        const fileInput = document.getElementById(cfg.fileInputId);
        designFiles = Array.from(fileInput?.files || []);
    }

    const payload = { name, ...cfg.extraPayload() };
    try {
        const res = await api(cfg.endpoint, 'POST', payload);
        simpleSampleCreated[key] = { mfid: res.unique_id, name: res.sample_name };

        // Upload CAD/design files via backend proxy (no Vite bundle needed)
        if (designFiles.length && cfg.progressId) {
            const progressEl = document.getElementById(cfg.progressId);
            const progressCtrl = renderSingleUploadProgress(progressEl, {
                label: `Uploading ${designFiles.length} file(s)`,
                detail: 'Attaching design files…',
            });
            const releaseGuard = beginUploadTabGuard();
            let uploadFailed = false;
            try {
                const form = new FormData();
                form.append('dataset_mfid', res.dataset_id);
                for (const f of designFiles) form.append('files', f);
                const uploadJson = await apiFetch('/b30-gc-ec/api/upload-sample-files', form);
                if (uploadJson.errors?.length) {
                    throw new Error(uploadJson.errors.map(e => `${e.file}: ${e.error}`).join('; '));
                }
                progressCtrl.update({ label: 'Files attached', detail: '', percent: 100, isDone: true });
                progressCtrl.hideNotice();
            } catch (uploadErr) {
                uploadFailed = true;
                progressEl.innerHTML = `<div class="alert alert-error">File upload failed: ${escapeHtml(uploadErr.message)}<br>Sample was created: <code>${escapeHtml(res.unique_id)}</code></div>`;
                showAlert('error', `File upload failed: ${uploadErr.message}`);
                // Show sample info (MFID) but do NOT reset the form
                document.getElementById(cfg.createdNameId).textContent = res.sample_name;
                document.getElementById(cfg.createdIdId).textContent =
                    `Sample: ${res.unique_id} · Record dataset: ${res.dataset_id}`;
                document.getElementById(cfg.createdContainerId).classList.remove('hidden');
                document.getElementById(cfg.printBtnId).disabled = false;
            } finally {
                releaseGuard();
            }
            if (uploadFailed) return;
        }

        // Handle per-group file uploads (creates one dataset per group)
        if (cfg.fileGroups) {
            for (const group of cfg.fileGroups) {
                const fileInput = document.getElementById(group.inputId);
                const groupFiles = Array.from(fileInput?.files || []);
                if (!groupFiles.length) continue;

                const progressEl = document.getElementById(group.progressId);
                const progressCtrl = renderSingleUploadProgress(progressEl, {
                    label: `Uploading ${groupFiles.length} file(s) — ${group.label}`,
                    detail: 'Sending files…',
                });
                const releaseGuard = beginUploadTabGuard();
                let groupFailed = false;
                try {
                    const form = new FormData();
                    form.append('sample_mfid', res.unique_id);
                    form.append('dataset_name', `${name} ${group.label}`);
                    form.append('measurement', group.measurement || 'cell design files');
                    for (const f of groupFiles) form.append('files', f);
                    await apiFetch('/b30-gc-ec/api/create-sample-dataset', form);
                    progressCtrl.update({ label: `${group.label} uploaded`, detail: '', percent: 100, isDone: true });
                    progressCtrl.hideNotice();
                } catch (uploadErr) {
                    groupFailed = true;
                    if (progressEl) progressEl.innerHTML = `<div class="alert alert-error">Upload failed (${escapeHtml(group.label)}): ${escapeHtml(uploadErr.message)}<br>Sample: <code>${escapeHtml(res.unique_id)}</code></div>`;
                    showAlert('error', `Upload failed for ${group.label}: ${uploadErr.message}`);
                    document.getElementById(cfg.createdNameId).textContent = res.sample_name;
                    document.getElementById(cfg.createdIdId).textContent =
                        `Sample: ${res.unique_id} · Record dataset: ${res.dataset_id}`;
                    document.getElementById(cfg.createdContainerId).classList.remove('hidden');
                    document.getElementById(cfg.printBtnId).disabled = false;
                } finally {
                    releaseGuard();
                }
                if (groupFailed) return;
            }
        }

        document.getElementById(cfg.createdNameId).textContent = res.sample_name;
        document.getElementById(cfg.createdIdId).textContent =
            `Sample: ${res.unique_id} · Record dataset: ${res.dataset_id}`;
        document.getElementById(cfg.createdContainerId).classList.remove('hidden');
        document.getElementById(cfg.printBtnId).disabled = false;
        showAlert('success', `Created ${key} sample: ${res.sample_name} (${res.unique_id})`);
        document.getElementById(cfg.formId).reset();
    } catch (e) {
        showAlert('error', `Creation failed: ${e.message}`);
    }
}

async function printSimpleSample(printerSelectId, key) {
    const printer = document.getElementById(printerSelectId)?.value;
    if (!printer) {
        showAlert('warning', 'Please select a printer.');
        return;
    }
    const created = simpleSampleCreated[key];
    if (!created) {
        showAlert('warning', 'No sample created yet.');
        return;
    }
    try {
        await api('/print/api/print-batch', 'POST', {
            printer,
            items: [created],
        });
        showAlert('success', `Print job sent to ${printer}`);
    } catch (e) {
        showAlert('error', `Print failed: ${e.message}`);
    }
}

// ========== Default Dataset Tab ==========

function ddVal(id) {
    return (document.getElementById(id)?.value || '').trim();
}

const DD_LOOKUP = {
    'cell':              { mfidId: 'dd-cell-mfid',              nameId: 'dd-cell-name' },
    'membrane':          { mfidId: 'dd-membrane-mfid',          nameId: 'dd-membrane-name' },
    'ref-electrode':     { mfidId: 'dd-ref-electrode-mfid',     nameId: 'dd-ref-electrode-name' },
    'anode-electrolyte': { mfidId: 'dd-anode-electrolyte-mfid', nameId: 'dd-anode-electrolyte-name' },
    'cathode-electrolyte':{ mfidId: 'dd-cathode-electrolyte-mfid', nameId: 'dd-cathode-electrolyte-name' },
};

function ddToggleRefElectrode() {
    const isThree = document.getElementById('dd-electrode-config').value === 'three-electrode';
    document.getElementById('dd-ref-electrode-fields').style.display = isThree ? '' : 'none';
}

function ddClearName(key) {
    const cfg = DD_LOOKUP[key];
    if (!cfg) return;
    const el = document.getElementById(cfg.nameId);
    if (el) { el.textContent = 'Not looked up'; el.style.color = '#718096'; }
}

async function ddLookupSample(key) {
    const cfg = DD_LOOKUP[key];
    if (!cfg) return;
    const input = document.getElementById(cfg.mfidId);
    const nameEl = document.getElementById(cfg.nameId);
    const val = input?.value.trim();
    if (!val) return;
    nameEl.textContent = 'Looking up…';
    nameEl.style.color = '#4a5568';
    try {
        const res = await api('/b30-gc-ec/api/lookup-sample', 'POST', { sample_unique_id: val });
        input.value = res.unique_id;
        nameEl.textContent = `✓ ${res.sample_name}`;
        nameEl.style.color = '#22543d';
    } catch (e) {
        nameEl.textContent = `Lookup failed: ${e.message}`;
        nameEl.style.color = '#9b2c2c';
    }
}

async function createDefaultDataset(event) {
    event.preventDefault();
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const name = ddVal('dd-name');
    if (!name) {
        showAlert('warning', 'Dataset name is required.');
        return;
    }

    const scientific_metadata = {
        cell: {
            sample_mfid: ddVal('dd-cell-mfid'),
            type: ddVal('dd-cell-type'),
            manufacturer: ddVal('dd-cell-manufacturer'),
            temperature_C: ddVal('dd-cell-temperature'),
            torque: ddVal('dd-cell-torque'),
            torque_unit: ddVal('dd-cell-torque-unit'),
        },
        membrane: {
            sample_mfid: ddVal('dd-membrane-mfid'),
        },
        anode: {
            type: ddVal('dd-anode-type'),
            geometric_surface_area_cm2: ddVal('dd-anode-geometric-area'),
            gasket_material: ddVal('dd-anode-gasket-material'),
            gasket_thickness_um: ddVal('dd-anode-gasket-thickness'),
            feed_gas: ddVal('dd-anode-feed-gas'),
            feed_gas_flow_rate_sccm: ddVal('dd-anode-feed-gas-flow'),
            outlet_gas_flow_rate_sccm: ddVal('dd-anode-outlet-gas-flow'),
            electrolyte_mfid: ddVal('dd-anode-electrolyte-mfid'),
            electrolyte_volume_ml: ddVal('dd-anode-electrolyte-volume'),
        },
        cathode: {
            type: ddVal('dd-cathode-type'),
            geometric_surface_area_cm2: ddVal('dd-cathode-geometric-area'),
            gasket_material: ddVal('dd-cathode-gasket-material'),
            gasket_thickness_um: ddVal('dd-cathode-gasket-thickness'),
            feed_gas: ddVal('dd-cathode-feed-gas'),
            feed_gas_flow_rate_sccm: ddVal('dd-cathode-feed-gas-flow'),
            outlet_gas_flow_rate_sccm: ddVal('dd-cathode-outlet-gas-flow'),
            electrolyte_mfid: ddVal('dd-cathode-electrolyte-mfid'),
            electrolyte_volume_ml: ddVal('dd-cathode-electrolyte-volume'),
        },
        electrode_configuration: ddVal('dd-electrode-config'),
        reference_electrode: {
            sample_mfid: ddVal('dd-ref-electrode-mfid'),
            potential_V_vs_SHE: ddVal('dd-ref-electrode-potential'),
        },
        ir_compensation_ohm: ddVal('dd-ir-compensation'),
        GC: {
            carrier_gas_1: ddVal('dd-gc-carrier-gas-1'),
            carrier_gas_2: ddVal('dd-gc-carrier-gas-2'),
            sample_loop_volume_uL: ddVal('dd-gc-sample-loop'),
        },
    };

    try {
        const res = await api('/b30-gc-ec/api/create-default-dataset', 'POST', { name, scientific_metadata });
        document.getElementById('created-default-dataset-name').textContent = res.dataset_name;
        document.getElementById('created-default-dataset-id').textContent = `Dataset MFID: ${res.dataset_mfid}`;
        const linkEl = document.getElementById('created-default-dataset-link');
        if (res.hub_url) {
            linkEl.innerHTML = `<a href="${escapeHtml(res.hub_url)}" target="_blank" style="font-weight:700; color:#1a365d; text-decoration:underline;">View in Crucible Hub &rarr;</a>`;
        }
        document.getElementById('created-default-dataset').classList.remove('hidden');
        showAlert('success', `Created default dataset: ${res.dataset_name} (${res.dataset_mfid})`);
        document.getElementById('default-dataset-form').reset();
    } catch (e) {
        showAlert('error', `Creation failed: ${e.message}`);
    }
}
