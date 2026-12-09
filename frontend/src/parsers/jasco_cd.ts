// Groups a folder of JASCO Spectra Manager CD files into upload rows for the Jasco CD page.
// Each sample is measured from the front and from the back (front-N.jws / back-N.jws); both
// sides of one sample in one folder form a row, and so one dataset. A jws2txt export lying next
// to its .jws (same folder and name) rides along as a plain file; a .txt without its .jws is not
// uploaded. Only the .jws is ingested (JascoCdIngestor), which also writes any missing export.

export type CdSide = "front" | "back"

export type CdEntry = { file: File; relativePath: string }

export type CdRow = {
  // "<folder>/#<N>" for a front/back pair, the file path for a file outside that naming.
  label: string
  // Dataset name stem and pair label: "<last folder>_<N>", or the file stem.
  pairLabel: string
  folder: string
  sampleNumber: string | null
  jws: Partial<Record<CdSide, CdEntry>>
  txt: Partial<Record<CdSide, CdEntry>>
  // A file outside the front/back naming: a row of its own, uploaded under "front".
  unpaired: boolean
}

export type CdFolder = {
  rows: CdRow[]
  strayTxt: string[] // .txt exports with no .jws beside them
  ignored: string[] // everything else
}

const SIDE_RE = /^(front|back)-(\d+)\.(jws|txt)$/i
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
export const JWS2TXT_HEADER = "WAVELENGTH\tCD\tHT VOLTAGE\tABSORBANCE"

function relPath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
}

function splitPath(path: string): { folder: string; name: string } {
  const i = path.lastIndexOf("/")
  return i < 0 ? { folder: "", name: path } : { folder: path.slice(0, i), name: path.slice(i + 1) }
}

function stemOf(name: string): string {
  const i = name.lastIndexOf(".")
  return i < 0 ? name : name.slice(0, i)
}

function lastFolder(folder: string): string {
  return folder.split("/").filter(Boolean).pop() ?? ""
}

/** Groups files into rows by folder and sample number; see the module comment. */
export function groupCdFiles(files: Iterable<File>): CdFolder {
  const rows = new Map<string, CdRow>()
  const txtByStem = new Map<string, CdEntry>()
  const ignored: string[] = []

  for (const file of files) {
    const relativePath = relPath(file)
    const { folder, name } = splitPath(relativePath)
    const ext = name.toLowerCase().endsWith(".jws") ? "jws" : name.toLowerCase().endsWith(".txt") ? "txt" : ""
    if (!ext) {
      ignored.push(relativePath)
      continue
    }
    if (ext === "txt") {
      txtByStem.set(`${folder}/${stemOf(name).toLowerCase()}`, { file, relativePath })
      continue
    }
    const m = SIDE_RE.exec(name)
    const key = m ? `${folder}/#${Number(m[2])}` : `${folder}/${stemOf(name).toLowerCase()}`
    let row = rows.get(key)
    if (!row) {
      const n = m ? String(Number(m[2])) : null
      row = {
        label: m ? `${folder ? `${folder}/` : ""}#${n}` : relativePath,
        pairLabel: m ? [lastFolder(folder), n].filter(Boolean).join("_") : stemOf(name),
        folder,
        sampleNumber: n,
        jws: {},
        txt: {},
        unpaired: !m,
      }
      rows.set(key, row)
    }
    const side: CdSide = m ? (m[1].toLowerCase() as CdSide) : "front"
    if (row.jws[side]) ignored.push(relativePath) // same side twice (e.g. front-01 and front-1)
    else row.jws[side] = { file, relativePath }
  }

  // Each export joins the row of its .jws; the rest are stray.
  const claimed = new Set<string>()
  for (const row of rows.values()) {
    for (const side of ["front", "back"] as CdSide[]) {
      const jws = row.jws[side]
      if (!jws) continue
      const key = `${row.folder}/${stemOf(jws.file.name).toLowerCase()}`
      const txt = txtByStem.get(key)
      if (txt) {
        row.txt[side] = txt
        claimed.add(key)
      }
    }
  }
  const strayTxt = [...txtByStem.entries()].filter(([k]) => !claimed.has(k)).map(([, e]) => e.relativePath).sort()

  const sorted = [...rows.values()].sort((a, b) =>
    a.folder.localeCompare(b.folder, undefined, { numeric: true })
    || (Number(a.sampleNumber ?? Infinity) - Number(b.sampleNumber ?? Infinity))
    || a.label.localeCompare(b.label, undefined, { numeric: true }))
  return { rows: sorted, strayTxt, ignored: ignored.sort() }
}

/** True if the file starts like an OLE2 compound file, as every Spectra Manager .jws does. */
export async function looksLikeJws(file: Blob): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  return head.length === 8 && OLE2_MAGIC.every((b, i) => head[i] === b)
}

/** True if the text is a jws2txt export (third line is its column header). */
export async function looksLikeJws2txtExport(file: Blob): Promise<boolean> {
  const text = await file.slice(0, 4096).text()
  return (text.split(/\r?\n/)[2] ?? "").trim() === JWS2TXT_HEADER
}
