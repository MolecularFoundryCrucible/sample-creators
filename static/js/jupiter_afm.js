// Jupiter AFM rows for the folder uploader (static/js/folder_rows.js): one row and one dataset
// per Asylum Research .ibw image, each ingested on its own (AFMIngestor). The note reader comes
// from window.JupiterAfm (frontend/src/jupiter_afm).

(function () {
    function fmtSize(m) {
        if (m === null || m === undefined) return '';
        const um = m * 1e6;
        return um >= 1 ? `${+um.toPrecision(4)} µm` : `${+(m * 1e9).toPrecision(4)} nm`;
    }

    function imageRow(entry, summary, error) {
        const row = {
            relativePath: entry.relativePath, files: [entry.file], primary: entry.file, notes: [],
            cells: ['', '', '', '', '', ''], readable: false, item: { filename: entry.file.name },
        };
        if (error || !summary) {
            row.status = error ? `Could not read: ${error}` : 'Not a readable Asylum .ibw image';
            row.statusKind = 'error';
            return row;
        }
        row.readable = true;
        row.cells = [
            summary.savedAt.replace('T', ' '),
            summary.imagingMode,
            fmtSize(summary.scanSizeM),
            summary.points && summary.lines ? `${summary.points} × ${summary.lines}` : '',
            summary.scanRateHz !== null ? `${+summary.scanRateHz.toPrecision(4)}` : '',
            summary.channels.join(', '),
        ];
        if (summary.userFolder) row.notes.push(`Saved in ${summary.userFolder}`);
        if (summary.imageNote) row.notes.push(summary.imageNote);
        row.item.scan_start = summary.savedAt;
        return row;
    }

    window.FolderRowsAdapter = {
        async readFolder(fileList) {
            if (!window.JupiterAfm) throw new Error('The AFM module did not load. Reload the page and try again.');
            const { matched, ignored } = window.JupiterAfm.listFilesWithExtension(fileList, '.ibw');
            const rows = await Promise.all(matched.map(async (entry) => {
                try {
                    return imageRow(entry, await window.JupiterAfm.readIbwSummary(entry.file), null);
                } catch (e) {
                    return imageRow(entry, null, e.message);
                }
            }));
            const ignoredNote = ignored.length ? `${ignored.length} other file(s) ignored` : '';
            const summary = matched.length
                ? `${matched.length} .ibw image(s) found${ignoredNote ? `, ${ignoredNote}` : ''}.`
                : `No .ibw images in this folder${ignoredNote ? ` (${ignoredNote})` : ''}.`;
            return { rows, summary, warnings: [] };
        },

        ingestTargets(row, fileMfids, sent) {
            return sent.map(f => fileMfids.get(f.name)).filter(Boolean);
        },

        sha256(file) {
            return window.JupiterAfm.computeBlobSha256(file);
        },
    };
})();
