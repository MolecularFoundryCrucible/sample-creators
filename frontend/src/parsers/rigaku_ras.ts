// Reads the scan header of a Rigaku SmartLab .ras file for the B30 XRD-120 upload table.
// Mirrors the header handling of crucible-ingestion's RigakuSmartLab120Ingestor: Shift-JIS
// text, `*KEY "value"` lines, hardware names stored as "Japanese|English". Only what the
// table shows is read here; the ingestor extracts the full metadata after upload.

export type RasSummary = {
  sampleName: string
  operator: string
  comment: string
  scanAxis: string
  scanMode: string
  startDeg: number | null
  stopDeg: number | null
  stepDeg: number | null
  speed: number | null
  speedUnit: string
  // Instrument-local wall-clock time, "YYYY-MM-DDTHH:MM:SS" (no offset), or "" if unreadable.
  scanStart: string
  optics: string
  scanCount: number
}

export type RasFileEntry = { file: File; relativePath: string }

const KEY_VALUE_RE = /^\*(\S+)\s+"(.*)"\s*$/

function englishHalf(key: string, value: string): string {
  if (key.startsWith("HW_") && value.split("|").length === 2) return value.split("|")[1].trim()
  return value.trim()
}

function num(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// "11/10/26 19:43:04" (MM/DD/YY) -> "2026-11-10T19:43:04"
export function rasTimeToIsoLocal(raw: string | undefined): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4}) (\d{1,2}):(\d{2}):(\d{2})$/.exec((raw ?? "").trim())
  if (!m) return ""
  const [, mo, d, y, h, mi, s] = m
  const year = y.length === 2 ? 2000 + Number(y) : Number(y)
  const pad = (v: string | number) => String(v).padStart(2, "0")
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return ""
  return `${year}-${pad(mo)}-${pad(d)}T${pad(h)}:${mi}:${s}`
}

export function decodeRas(bytes: Uint8Array): string {
  try {
    return new TextDecoder("shift_jis", { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder("utf-8").decode(bytes)
  }
}

/** Parses the first scan header of .ras text; null if the text is not a .ras file. */
export function parseRasSummary(text: string): RasSummary | null {
  const lines = text.split(/\r?\n/)
  if ((lines[0] ?? "").trim() !== "*RAS_DATA_START") return null

  const header: Record<string, string> = {}
  let inHeader = false
  let seenHeader = false
  let scanCount = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (line === "*RAS_HEADER_START") {
      inHeader = !seenHeader
      continue
    }
    if (line === "*RAS_HEADER_END") {
      inHeader = false
      seenHeader = true
      continue
    }
    if (line === "*RAS_INT_END") scanCount++
    if (!inHeader) continue
    const m = KEY_VALUE_RE.exec(line)
    if (m) header[m[1]] = englishHalf(m[1], m[2])
  }
  if (!seenHeader || scanCount === 0) return null

  return {
    sampleName: header.FILE_SAMPLE ?? "",
    operator: header.FILE_OPERATOR ?? "",
    comment: header.FILE_COMMENT ?? "",
    scanAxis: header.MEAS_SCAN_AXIS_X ?? "",
    scanMode: header.MEAS_SCAN_MODE ?? "",
    startDeg: num(header.MEAS_SCAN_START),
    stopDeg: num(header.MEAS_SCAN_STOP),
    stepDeg: num(header.MEAS_SCAN_STEP),
    speed: num(header.MEAS_SCAN_SPEED),
    speedUnit: header.MEAS_SCAN_SPEED_UNIT ?? "",
    scanStart: rasTimeToIsoLocal(header.MEAS_SCAN_START_TIME),
    optics: (header.MEAS_COND_OPT_NAME ?? "").replace(/^@/, "").trim(),
    scanCount,
  }
}

export async function readRasSummary(file: Blob): Promise<RasSummary | null> {
  return parseRasSummary(decodeRas(new Uint8Array(await file.arrayBuffer())))
}

/**
 * Splits a folder selection (webkitdirectory FileList) into scan files with the given
 * extension (".ras" by default, ".rasx" for SmartLab Studio II), sorted by relative path, and
 * everything else (reported as ignored).
 */
export function listRasFiles(
  files: Iterable<File>,
  extension = ".ras",
): { ras: RasFileEntry[]; ignored: string[] } {
  const ras: RasFileEntry[] = []
  const ignored: string[] = []
  const ext = extension.toLowerCase()
  for (const file of files) {
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    if (file.name.toLowerCase().endsWith(ext)) ras.push({ file, relativePath })
    else ignored.push(relativePath)
  }
  ras.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true }))
  ignored.sort()
  return { ras, ignored }
}
