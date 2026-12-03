// Electrochemistry sample forms (templates/partials/ec_sample_forms.html), shared by the sample
// creator page and the GC-EC uploader's sample tabs. Routes: tools/electrolyte.
//
// Host pages define EC_SAMPLE_TYPES (config.EC_SAMPLE_TYPES), call initEcSampleForms() once the
// user state is loaded and ecSampleProjectChanged() when the project changes, and may define
// onEcSampleCreated(typeKey, sample) to use a newly created sample.

const EC_API = '/electrolyte/api';

// ========== Shared helpers ==========

function ecNotifyCreated(typeKey, sample) {
    if (typeof window.onEcSampleCreated === 'function') {
        window.onEcSampleCreated(typeKey, sample);
    }
}

async function ecPrint(printerSelectId, buttonId, item) {
    const printer = document.getElementById(printerSelectId)?.value.trim();
    if (!printer) {
        showAlert('error', 'Select a printer');
        return;
    }
    if (!item) {
        showAlert('error', 'Create a sample before printing');
        return;
    }
    const button = document.getElementById(buttonId);
    button.disabled = true;
    try {
        const result = await api('/print/api/print-batch', 'POST', { printer, items: [item] });
        if (result.printed) showAlert('success', `Sent barcode to ${result.printer}`);
        for (const failed of result.results.filter(entry => !entry.ok)) {
            showAlert('error', failed.error);
        }
    } catch (error) {
        showAlert('error', error.message);
    } finally {
        button.disabled = false;
    }
}

function localDateString() {
    const now = new Date();
    const offset = now.getTimezoneOffset() * 60000;
    return new Date(now.getTime() - offset).toISOString().slice(0, 10);
}

// ========== Electrolyte ==========

let createdElectrolyte = null;
let duplicateChoice = null;
let nameCheckToken = 0;
let checkedName = '';
let checkingName = '';

function hasElectrolyteForm() {
    return Boolean(document.getElementById('electrolyte-form'));
}

async function loadIngredientTypes() {
    if (!hasElectrolyteForm() || !currentUserState?.selected_project) return;
    let list = document.getElementById('ingredient-type-options');
    if (!list) {
        list = document.createElement('datalist');
        list.id = 'ingredient-type-options';
        document.body.appendChild(list);
    }
    try {
        const result = await api(`${EC_API}/ingredient-types`);
        list.innerHTML = '';
        for (const type of result.types || []) {
            const option = document.createElement('option');
            option.value = type;
            list.appendChild(option);
        }
    } catch (_) {
        // Suggestions are optional; the field still takes any value.
    }
}

function addIngredientRow(type = '', amount = '') {
    const row = document.createElement('tr');

    const typeCell = document.createElement('td');
    const typeInput = document.createElement('input');
    typeInput.type = 'text';
    typeInput.className = 'ingredient-type';
    typeInput.placeholder = 'e.g. KOH';
    typeInput.required = true;
    typeInput.value = type;
    typeInput.setAttribute('list', 'ingredient-type-options');
    typeCell.appendChild(typeInput);

    const amountCell = document.createElement('td');
    const amountInput = document.createElement('input');
    amountInput.type = 'text';
    amountInput.className = 'ingredient-amount';
    amountInput.placeholder = 'e.g. 5.6 g';
    amountInput.required = true;
    amountInput.value = amount;
    amountCell.appendChild(amountInput);

    const actionCell = document.createElement('td');
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'btn btn-secondary';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
        const rows = document.querySelectorAll('#ingredient-rows tr');
        if (rows.length === 1) {
            typeInput.value = '';
            amountInput.value = '';
        } else {
            row.remove();
        }
    });
    actionCell.appendChild(removeButton);

    row.append(typeCell, amountCell, actionCell);
    document.getElementById('ingredient-rows').appendChild(row);
}

function collectIngredients() {
    return Array.from(document.querySelectorAll('#ingredient-rows tr')).map(row => ({
        type: row.querySelector('.ingredient-type').value.trim(),
        amount: row.querySelector('.ingredient-amount').value.trim(),
    }));
}

function resetElectrolyteFields(useDefaultDate = false) {
    nameCheckToken++;
    checkedName = '';
    checkingName = '';
    duplicateChoice = null;
    document.getElementById('electrolyte-form').reset();
    document.getElementById('ingredient-rows').innerHTML = '';
    addIngredientRow();
    document.getElementById('electrolyte-name-status').textContent = '';
    document.getElementById('create-electrolyte').textContent = 'Create Electrolyte Sample';
    if (useDefaultDate) {
        document.getElementById('preparation-date').value = localDateString();
    }
}

function renderCreatedSummary(result, payload) {
    const action = result.existing_sample_reused
        ? 'Updated existing sample'
        : 'Created new sample';
    const ingredients = payload.ingredients
        .map(ingredient => `${ingredient.type}: ${ingredient.amount}`)
        .join(', ');
    const storage = [payload.storage_building, payload.storage_room, payload.storage_details]
        .filter(Boolean).join(', ');
    const rows = [
        ['Action', action],
        ['Sample', `${result.sample_name} (${result.unique_id})`],
        ['Preparation dataset', `${result.dataset_name} (${result.dataset_id})`],
        ['Preparation date', payload.preparation_date],
        ['Concentration', payload.concentration],
        payload.ph ? ['pH', `${payload.ph} (${payload.ph_method})`] : null,
        storage ? ['Storage', storage] : null,
        ['Ingredients', ingredients],
    ].filter(Boolean);

    const summary = document.getElementById('created-electrolyte-summary');
    summary.innerHTML = '';
    for (const [label, value] of rows) {
        const row = document.createElement('tr');
        const labelCell = document.createElement('th');
        const valueCell = document.createElement('td');
        labelCell.textContent = label;
        valueCell.textContent = value;
        row.append(labelCell, valueCell);
        summary.appendChild(row);
    }
}

function onElectrolyteNameInput() {
    nameCheckToken++;
    checkedName = '';
    checkingName = '';
    duplicateChoice = null;
    createdElectrolyte = null;
    document.getElementById('print-electrolyte').disabled = true;
    document.getElementById('create-electrolyte').textContent = 'Create Electrolyte Sample';

    const name = document.getElementById('electrolyte-name').value.trim();
    const status = document.getElementById('electrolyte-name-status');
    status.textContent = name ? 'Press Enter or leave this field to check the name.' : '';
}

async function checkElectrolyteName() {
    const name = document.getElementById('electrolyte-name').value.trim();
    if (!name || checkedName === name || checkingName === name) return;

    const token = ++nameCheckToken;
    checkingName = name;
    const status = document.getElementById('electrolyte-name-status');
    status.textContent = 'Checking name…';
    try {
        const result = await api(`${EC_API}/check-name`, 'POST', { name });
        if (token !== nameCheckToken || name !== document.getElementById('electrolyte-name').value.trim()) return;
        checkedName = name;

        if (result.exists) {
            status.textContent = 'This name already exists in the selected project.';
            showDuplicateWarning(result);
        } else {
            status.textContent = 'Name is available in the selected project.';
        }
    } catch (error) {
        if (token !== nameCheckToken) return;
        status.textContent = error.status === 401
            ? 'Log in and select a project to check this name.'
            : `Could not check name: ${error.message}`;
    } finally {
        if (checkingName === name) checkingName = '';
    }
}

async function createElectrolyte(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;

    const name = document.getElementById('electrolyte-name').value.trim();
    const choice = duplicateChoice?.name === name ? duplicateChoice.payload : {};
    const ph = document.getElementById('electrolyte-ph').value.trim();
    await submitElectrolyte({
        name,
        preparation_date: document.getElementById('preparation-date').value,
        concentration: document.getElementById('electrolyte-concentration').value.trim(),
        ph: ph || null,
        ph_method: ph ? document.getElementById('electrolyte-ph-method').value : null,
        storage_building: document.getElementById('electrolyte-storage-building').value.trim(),
        storage_room: document.getElementById('electrolyte-storage-room').value.trim(),
        storage_details: document.getElementById('electrolyte-storage-details').value.trim(),
        ingredients: collectIngredients(),
        ...choice,
    });
}

async function submitElectrolyte(payload) {
    const button = document.getElementById('create-electrolyte');
    button.disabled = true;

    try {
        const result = await api(`${EC_API}/create`, 'POST', payload);

        document.getElementById('created-electrolyte-name').textContent = result.sample_name;
        document.getElementById('created-electrolyte-id').textContent =
            `Sample: ${result.unique_id} · Preparation dataset: ${result.dataset_id}`;
        renderCreatedSummary(result, payload);
        document.getElementById('created-electrolyte').classList.remove('hidden');
        createdElectrolyte = { mfid: result.unique_id, name: result.sample_name };
        document.getElementById('print-electrolyte').disabled = false;
        const action = result.existing_sample_reused ? 'Updated' : 'Created';
        resetElectrolyteFields();
        showAlert('success', `${action} electrolyte sample: ${result.sample_name}`);
        loadIngredientTypes();
        ecNotifyCreated('electrolyte', { unique_id: result.unique_id, sample_name: result.sample_name, sample_type: 'electrolyte' });
    } catch (error) {
        if (error.status === 409 && error.data?.exists) {
            showDuplicateWarning(error.data, payload);
        } else {
            showAlert('error', error.message);
        }
    } finally {
        button.disabled = false;
    }
}

function showDuplicateWarning(data, payload) {
    const options = data.existing_samples.map(sample => {
        const type = sample.sample_type ? ` (${sample.sample_type})` : '';
        return `<option value="${escapeHtml(sample.unique_id)}">${escapeHtml(sample.unique_id + type)}</option>`;
    }).join('');

    const continueWith = choice => {
        duplicateChoice = { name: data.sample_name, payload: choice };
        if (choice.existing_sample_id) {
            const sample = data.existing_samples.find(item => item.unique_id === choice.existing_sample_id);
            createdElectrolyte = { mfid: sample.unique_id, name: sample.sample_name };
            document.getElementById('print-electrolyte').disabled = false;
            document.getElementById('electrolyte-name-status').textContent =
                `Loading existing preparation for ${sample.unique_id}…`;
            document.getElementById('create-electrolyte').textContent = 'Update Electrolyte Sample';
            loadExistingPreparation(sample);
        } else {
            document.getElementById('electrolyte-name-status').textContent =
                'A new sample with this duplicate name will be created.';
            if (payload) submitElectrolyte({ ...payload, ...choice });
        }
    };

    showModal(
        'Electrolyte Name Already Exists',
        `<p>A sample named <strong>${escapeHtml(data.sample_name)}</strong> already exists in the selected project.</p>
         <div class="form-group" style="margin-top:12px;">
             <label for="existing-electrolyte-sample">Existing sample to update</label>
             <select id="existing-electrolyte-sample">${options}</select>
         </div>
         <p class="help-text">Cancel to return to the form and enter a different name.</p>`,
        () => continueWith({ allow_duplicate: true }),
        'Create Duplicate',
        {
            label: 'Update Existing',
            onClick: () => {
                const existingSampleId = document.getElementById('existing-electrolyte-sample').value;
                continueWith({ existing_sample_id: existingSampleId });
            },
        }
    );
}

async function loadExistingPreparation(sample) {
    const status = document.getElementById('electrolyte-name-status');
    try {
        const result = await api(`${EC_API}/existing-preparation`, 'POST', {
            sample_id: sample.unique_id,
            name: sample.sample_name,
        });
        if (duplicateChoice?.payload.existing_sample_id !== sample.unique_id ||
            document.getElementById('electrolyte-name').value.trim() !== sample.sample_name) {
            return;
        }
        if (!result.found) {
            status.textContent = `Existing sample selected: ${sample.unique_id}. No preparation dataset was found.`;
            showAlert('info', 'No existing electrolyte preparation dataset was found. Enter the preparation details manually.');
            return;
        }

        document.getElementById('preparation-date').value = result.preparation_date || '';
        document.getElementById('electrolyte-concentration').value = result.concentration ?? '';
        document.getElementById('electrolyte-ph').value = result.ph ?? '';
        if (result.ph_method) document.getElementById('electrolyte-ph-method').value = result.ph_method;
        document.getElementById('electrolyte-storage-building').value = result.storage_building ?? '';
        document.getElementById('electrolyte-storage-room').value = result.storage_room ?? '';
        document.getElementById('electrolyte-storage-details').value = result.storage_details ?? '';

        const ingredientRows = document.getElementById('ingredient-rows');
        ingredientRows.innerHTML = '';
        for (const ingredient of result.ingredients) {
            if (!ingredient || typeof ingredient !== 'object') continue;
            addIngredientRow(ingredient.type || '', ingredient.amount || '');
        }
        if (!ingredientRows.children.length) addIngredientRow();

        status.textContent = `Loaded preparation dataset: ${result.dataset_id}`;
        showAlert('success', 'Loaded the existing electrolyte preparation details.');
    } catch (error) {
        status.textContent = `Could not load the existing preparation: ${error.message}`;
        showAlert('error', error.message);
    }
}

function printElectrolyte() {
    return ecPrint('printer-name', 'print-electrolyte', createdElectrolyte);
}

function initElectrolyteForm() {
    document.getElementById('preparation-date').value = localDateString();
    addIngredientRow();
    populatePrinterSelect('printer-name');
    const nameInput = document.getElementById('electrolyte-name');
    nameInput.addEventListener('input', onElectrolyteNameInput);
    nameInput.addEventListener('blur', checkElectrolyteName);
    nameInput.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        checkElectrolyteName();
    });
}

function resetElectrolyteForm() {
    resetElectrolyteFields(true);
    document.getElementById('created-electrolyte').classList.add('hidden');
    document.getElementById('created-electrolyte-summary').innerHTML = '';
    createdElectrolyte = null;
    document.getElementById('print-electrolyte').disabled = true;
}

// ========== Other sample types (config.EC_SAMPLE_TYPES) ==========

const ecCreated = {};          // typeKey -> { mfid, name } for printing
const ecAllowDuplicate = {};   // typeKey -> name the user agreed to duplicate

function ecEl(typeKey, suffix) {
    return document.getElementById(`ec-${typeKey}-${suffix}`);
}

function ecTypeKeys() {
    return Array.from(document.querySelectorAll('.ec-sample-form[data-ec-type]'))
        .map(section => section.dataset.ecType)
        .filter(typeKey => typeKey !== 'electrolyte' && EC_SAMPLE_TYPES[typeKey]);
}

async function checkEcSampleName(typeKey) {
    const name = ecEl(typeKey, 'name').value.trim();
    const status = ecEl(typeKey, 'name-status');
    if (!name) {
        status.textContent = '';
        return;
    }
    status.textContent = 'Checking name…';
    try {
        const result = await api(`${EC_API}/check-name`, 'POST', { name });
        if (name !== ecEl(typeKey, 'name').value.trim()) return;
        status.textContent = result.exists
            ? 'A sample with this name already exists in the selected project; creating it adds a duplicate.'
            : 'Name is available in the selected project.';
    } catch (error) {
        status.textContent = error.status === 401
            ? 'Log in and select a project to check this name.'
            : `Could not check name: ${error.message}`;
    }
}

function collectEcSamplePayload(typeKey) {
    const payload = {
        name: ecEl(typeKey, 'name').value.trim(),
        description: ecEl(typeKey, 'description').value.trim(),
    };
    for (const input of ecEl(typeKey, 'form').querySelectorAll('[data-key]')) {
        payload[input.dataset.key] = input.value.trim();
    }
    if (ecAllowDuplicate[typeKey] === payload.name) payload.allow_duplicate = true;
    return payload;
}

function collectEcSampleFiles(typeKey) {
    const files = [];
    for (const input of ecEl(typeKey, 'form').querySelectorAll('input[type="file"][data-group]')) {
        for (const file of input.files || []) {
            files.push({ file, filename: `${input.dataset.group}/${file.name}` });
        }
    }
    return files;
}

// Uploads into the record dataset straight from the browser; returns the names that failed.
async function uploadEcSampleFiles(typeKey, datasetMfid, files) {
    const progressEl = ecEl(typeKey, 'progress');
    const total = files.reduce((sum, entry) => sum + entry.file.size, 0);
    const done = new Map();
    const progress = renderSingleUploadProgress(progressEl, {
        label: `Uploading ${files.length} file(s)`,
        detail: 'Into the record dataset…',
    });
    const releaseGuard = beginUploadTabGuard();
    const failed = [];
    try {
        for (const entry of files) {
            try {
                await window.CrucibleUpload.uploadDatasetFile({
                    datasetMfid,
                    file: entry.file,
                    filename: entry.filename,
                    onProgress: p => {
                        done.set(entry.filename, Math.min(entry.file.size, p.uploadedBytes));
                        const sent = Array.from(done.values()).reduce((a, b) => a + b, 0);
                        progress.update({
                            label: `Uploading ${files.length} file(s)`,
                            detail: entry.filename,
                            percent: total ? Math.floor((100 * sent) / total) : 100,
                        });
                    },
                });
            } catch (error) {
                failed.push(`${entry.filename}: ${error.message}`);
            }
        }
    } finally {
        releaseGuard();
        progress.hideNotice();
    }
    progress.update({
        label: failed.length ? 'Some files failed' : 'Files uploaded',
        detail: failed.length ? `${failed.length} of ${files.length} failed` : `${files.length} file(s)`,
        percent: 100,
        isDone: !failed.length,
    });
    return failed;
}

async function createEcSample(event, typeKey) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    if (!currentUserState?.selected_project) {
        showAlert('warning', 'Please login and select a project first.');
        return;
    }
    const spec = EC_SAMPLE_TYPES[typeKey];
    const payload = collectEcSamplePayload(typeKey);
    const files = collectEcSampleFiles(typeKey);
    if (files.length && !window.CrucibleUpload) {
        showAlert('error', 'The upload module did not load; reload the page before adding files.');
        return;
    }

    const button = ecEl(typeKey, 'create');
    button.disabled = true;
    try {
        let result;
        try {
            result = await api(`${EC_API}/samples/${typeKey}/create`, 'POST', payload);
        } catch (error) {
            if (error.status === 409 && error.data?.exists) {
                showModal(
                    `${spec.label} Name Already Exists`,
                    `<p>A sample named <strong>${escapeHtml(payload.name)}</strong> already exists in the selected project.</p>
                     <p class="help-text">Create another sample with the same name, or cancel and choose a different name.</p>`,
                    () => {
                        ecAllowDuplicate[typeKey] = payload.name;
                        form.requestSubmit();
                    },
                    'Create Duplicate',
                );
                return;
            }
            throw error;
        }

        ecCreated[typeKey] = { mfid: result.unique_id, name: result.sample_name };
        ecEl(typeKey, 'print').disabled = false;
        ecEl(typeKey, 'created-name').textContent = result.sample_name;
        ecEl(typeKey, 'created-id').textContent = `Sample: ${result.unique_id} · Record dataset: ${result.dataset_id}`;
        ecEl(typeKey, 'created').classList.remove('hidden');

        const failed = files.length ? await uploadEcSampleFiles(typeKey, result.dataset_id, files) : [];
        delete ecAllowDuplicate[typeKey];
        form.reset();
        ecEl(typeKey, 'name-status').textContent = '';
        if (failed.length) {
            showAlert('error', `Created ${result.sample_name}, but ${failed.length} file(s) failed to upload: ${failed.join('; ')}. Add them to record dataset ${result.dataset_id} in the Hub.`);
        } else {
            showAlert('success', `Created ${spec.label.toLowerCase()} sample: ${result.sample_name}`);
        }
        ecNotifyCreated(typeKey, { unique_id: result.unique_id, sample_name: result.sample_name, sample_type: result.sample_type });
    } catch (error) {
        showAlert('error', error.message);
    } finally {
        button.disabled = false;
    }
}

function printEcSample(typeKey) {
    return ecPrint(`ec-${typeKey}-printer`, `ec-${typeKey}-print`, ecCreated[typeKey]);
}

function resetEcSampleForm(typeKey) {
    ecEl(typeKey, 'form').reset();
    ecEl(typeKey, 'name-status').textContent = '';
    ecEl(typeKey, 'created').classList.add('hidden');
    ecEl(typeKey, 'print').disabled = true;
    const progress = ecEl(typeKey, 'progress');
    if (progress) progress.innerHTML = '';
    delete ecCreated[typeKey];
    delete ecAllowDuplicate[typeKey];
}

// ========== Page hooks ==========

function initEcSampleForms() {
    if (hasElectrolyteForm()) initElectrolyteForm();
    for (const typeKey of ecTypeKeys()) {
        populatePrinterSelect(`ec-${typeKey}-printer`);
        const nameInput = ecEl(typeKey, 'name');
        nameInput.addEventListener('input', () => {
            delete ecAllowDuplicate[typeKey];
            ecEl(typeKey, 'name-status').textContent = '';
        });
        nameInput.addEventListener('blur', () => checkEcSampleName(typeKey));
    }
    loadIngredientTypes();
}

// The previous project's names and created samples no longer apply.
function ecSampleProjectChanged() {
    if (hasElectrolyteForm()) {
        nameCheckToken++;
        checkedName = '';
        checkingName = '';
        duplicateChoice = null;
        createdElectrolyte = null;
        document.getElementById('print-electrolyte').disabled = true;
        checkElectrolyteName();
    }
    for (const typeKey of ecTypeKeys()) {
        delete ecCreated[typeKey];
        delete ecAllowDuplicate[typeKey];
        ecEl(typeKey, 'print').disabled = true;
        checkEcSampleName(typeKey);
    }
    loadIngredientTypes();
}

function resetEcSampleForms() {
    if (hasElectrolyteForm()) resetElectrolyteForm();
    for (const typeKey of ecTypeKeys()) resetEcSampleForm(typeKey);
}
