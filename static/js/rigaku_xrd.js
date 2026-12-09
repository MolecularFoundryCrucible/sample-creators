// Rigaku SmartLab rows for the folder uploader (static/js/folder_rows.js): one row per scan file
// (B30 XRD-120 .ras, Inorganic XRD .rasx). On .rasx pages a 2D detector image recorded with a
// scan (same start time) joins that scan's row. Header readers come from window.RigakuXrd
// (frontend/src/rigaku_xrd); data-extension / data-images on #tab-entry say which page this is.

(function () {
    function settings() {
        const d = document.getElementById('tab-entry')?.dataset || {};
        return { extension: d.extension || '.ras', images: d.images === 'true' };
    }

    function fmtRange(s) {
        if (!s || s.startDeg === null || s.stopDeg === null) return '';
        const step = s.stepDeg !== null ? ` (step ${s.stepDeg})` : '';
        return `${s.startDeg} – ${s.stopDeg}${step}`;
    }

    function scanRow(entry, summary, error, extension) {
        const row = {
            relativePath: entry.relativePath, files: [entry.file], primary: entry.file, notes: [],
            cells: ['', '', '', ''], readable: false, item: { filename: entry.file.name },
        };
        if (error || !summary) {
            row.status = error ? `Could not read: ${error}` : `Not a readable ${extension} file`;
            row.statusKind = 'error';
            return row;
        }
        row.readable = true;
        row.summary = summary;
        row.cells = [
            summary.scanStart ? summary.scanStart.replace('T', ' ') : '',
            summary.scanAxis + (summary.scanCount > 1 ? ` (${summary.scanCount} scans)` : ''),
            fmtRange(summary),
            summary.optics,
        ];
        row.sampleHint = summary.sampleName ? `In file: ${summary.sampleName}` : '';
        row.sampleHintQuery = summary.sampleName || '';
        row.item.scan_start = summary.scanStartUtc || summary.scanStart;
        return row;
    }

    window.FolderRowsAdapter = {
        async readFolder(fileList) {
            if (!window.RigakuXrd) throw new Error('The XRD module did not load. Reload the page and try again.');
            const { extension, images } = settings();
            const { ras, ignored } = window.RigakuXrd.listRasFiles(fileList, extension);
            const read = extension === '.rasx' ? window.RigakuXrd.readRasxSummary : window.RigakuXrd.readRasSummary;
            const summaries = await Promise.all(ras.map(async (entry) => {
                try {
                    return { summary: await read(entry.file) };
                } catch (e) {
                    return { error: e.message };
                }
            }));

            const pairing = extension === '.rasx' ? window.RigakuXrd.pairRasxImages(summaries.map(r => r.summary || null)) : null;
            const rows = [];
            ras.forEach((entry, i) => {
                const { summary, error } = summaries[i];
                if (summary && summary.kind === 'image') return; // attached below, or listed as unpaired
                const row = scanRow(entry, summary, error, extension);
                const img = pairing && pairing.imageFor.get(i);
                if (row.readable && img !== undefined && images) {
                    const image = ras[img].file;
                    row.files.push(image);
                    row.notes.push(`+ 2D image: ${image.name}`);
                    row.item.image_filename = image.name;
                }
                rows.push(row);
            });
            for (const i of (pairing ? pairing.unpairedImages : [])) {
                const row = scanRow(ras[i], null, null, extension);
                row.status = '2D image with no matching scan in this folder; not uploaded';
                rows.push(row);
            }

            const ignoredNote = ignored.length ? `${ignored.length} other file(s) ignored` : '';
            const summary = ras.length
                ? `${ras.length} ${extension} file(s) found${ignoredNote ? `, ${ignoredNote}` : ''}.`
                : `No ${extension} files in this folder${ignoredNote ? ` (${ignoredNote})` : ''}.`;
            return { rows, summary, warnings: [] };
        },

        // Every uploaded scan or image is ingested on its own.
        ingestTargets(row, fileMfids, sent) {
            return sent.map(f => fileMfids.get(f.name)).filter(Boolean);
        },

        sha256(file) {
            return window.RigakuXrd.computeBlobSha256(file);
        },

        uploadedLabel(row) {
            return row.toSend.length > 1 ? 'Uploaded (scan + 2D image)' : 'Uploaded';
        },
    };
})();
