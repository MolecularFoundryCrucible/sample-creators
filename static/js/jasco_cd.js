// Jasco CD rows for the folder uploader (static/js/folder_rows.js): one row per sample per
// folder, holding its front-N.jws and back-N.jws plus any jws2txt export lying next to them.
// Only the .jws are ingested, with one request per row (JascoCdIngestor reads the partner side
// itself and writes the exports that are missing). Grouping comes from window.JascoCd.

(function () {
    const SIDES = ['front', 'back'];

    async function buildRow(group) {
        const files = [];
        const notes = [];
        const item = { pair_label: group.pairLabel };
        const problems = [];
        for (const side of SIDES) {
            const jws = group.jws[side];
            if (!jws) continue;
            if (!(await window.JascoCd.looksLikeJws(jws.file))) {
                problems.push(`${jws.file.name} is not a Spectra Manager .jws file`);
                continue;
            }
            files.push(jws.file);
            item[`${side}_file`] = jws.file.name;
            const txt = group.txt[side];
            if (txt && (await window.JascoCd.looksLikeJws2txtExport(txt.file))) {
                files.push(txt.file);
                item[`${side}_txt`] = txt.file.name;
            } else if (txt) {
                notes.push(`${txt.file.name} is not a jws2txt export; not uploaded`);
            }
        }
        const sides = SIDES.filter(s => item[`${s}_file`]);
        const exports = SIDES.filter(s => item[`${s}_txt`]).length;
        if (group.unpaired) notes.push('Not named front-N / back-N: uploaded on its own');
        else if (sides.length === 1) notes.push(`${sides[0]} side only: no derived CD/LDLB/g-factor`);
        return {
            relativePath: group.label,
            files,
            primary: files[0] || null,
            notes,
            cells: [
                group.sampleNumber || '',
                sides.join(' + '),
                exports === sides.length ? 'uploaded' : exports ? `${exports} uploaded, rest written by ingestor` : 'written by ingestor',
            ],
            readable: sides.length > 0 && !problems.length,
            status: problems.join('; '),
            statusKind: problems.length ? 'error' : '',
            item,
        };
    }

    window.FolderRowsAdapter = {
        async readFolder(fileList) {
            if (!window.JascoCd) throw new Error('The CD module did not load. Reload the page and try again.');
            const { rows: groups, strayTxt, ignored } = window.JascoCd.groupCdFiles(fileList);
            const rows = await Promise.all(groups.map(buildRow));
            const nJws = rows.reduce((n, r) => n + SIDES.filter(s => r.item[`${s}_file`]).length, 0);
            const summary = groups.length
                ? `${nJws} .jws file(s) in ${rows.length} measurement(s) found${ignored.length ? `, ${ignored.length} other file(s) ignored` : ''}.`
                : `No .jws files in this folder${ignored.length ? ` (${ignored.length} other file(s) ignored)` : ''}.`;
            const warnings = [];
            if (strayTxt.length) {
                const shown = strayTxt.slice(0, 5).join(', ') + (strayTxt.length > 5 ? ', …' : '');
                warnings.push(`${strayTxt.length} .txt file(s) have no matching .jws and were not uploaded (${shown}). `
                    + 'Only Spectra Manager .jws files are ingested; select the folder with the .jws files.');
            }
            return { rows, summary, warnings };
        },

        // One ingestion request per row, on the front .jws (or the only one), whenever a .jws
        // was sent; the ingestor fetches the other side from the dataset.
        ingestTargets(row, fileMfids, sent) {
            if (!sent.some(f => /\.jws$/i.test(f.name))) return [];
            const target = row.item.front_file || row.item.back_file;
            const mfid = target && fileMfids.get(target);
            return mfid ? [mfid] : [];
        },

        sha256(file) {
            return window.JascoCd.computeBlobSha256(file);
        },

        uploadedLabel(row) {
            return `Uploaded (${row.toSend.length} file${row.toSend.length === 1 ? '' : 's'})`;
        },
    };
})();
