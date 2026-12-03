// Electrochemistry sample creator page. The forms and their logic are shared with the GC-EC
// uploader's sample tabs and live in static/js/ec_samples.js.

document.addEventListener('DOMContentLoaded', async () => {
    initEcSampleForms();
    await loadUserState();
    loadIngredientTypes();
});

async function setEcSampleProject() {
    await setProject();
    ecSampleProjectChanged();
}

registerLogoutReset(resetEcSampleForms);
