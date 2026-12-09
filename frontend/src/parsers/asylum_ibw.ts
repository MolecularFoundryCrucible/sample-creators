// Reads the scan summary of an Asylum Research AFM image (.ibw, Igor binary wave version 5) for
// the Jupiter AFM upload table. Only the 64-byte header, the wave header and the note/label
// block after the image data are read, so a multi-megabyte image is never loaded whole. The
// AFMIngestor extracts the full metadata after upload.

export type IbwSummary = {
  waveName: string
  // Note Date + Time, the moment the image was saved (end of the scan), instrument-local
  // wall-clock time "YYYY-MM-DDTHH:MM:SS"; "" if unreadable.
  savedAt: string
  imagingMode: string
  scanSizeM: number | null
  scanRateHz: number | null
  points: number | null
  lines: number | null
  channels: string[]
  microscope: string
  userFolder: string
  imageNote: string
}

const BIN_HEADER = 64
const WAVE_HEADER = 320
const LABEL_BYTES = 32
const MAX_NOTE_BLOCK = 4 * 1024 * 1024

function num(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0)
  return new TextDecoder("latin1").decode(end < 0 ? bytes : bytes.subarray(0, end)).trim()
}

/** "Key: value" lines separated by \r (values may contain colons). */
export function parseIbwNote(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r\n?|\n/)) {
    const i = line.indexOf(":")
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return out
}

// "2026-11-25" + "2:47:47 PM" -> "2026-11-25T14:47:47"
export function ibwNoteTime(date: string | undefined, time: string | undefined): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec((date ?? "").trim())
  const t = /^(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?$/i.exec((time ?? "").trim())
  if (!d || !t) return ""
  let hour = Number(t[1])
  const ampm = (t[4] ?? "").toUpperCase()
  if (ampm === "PM" && hour < 12) hour += 12
  if (ampm === "AM" && hour === 12) hour = 0
  if (hour > 23) return ""
  return `${d[1]}-${d[2]}-${d[3]}T${String(hour).padStart(2, "0")}:${t[2]}:${t[3]}`
}

// "D:yw.choi:261125:" -> "yw.choi/261125" (the Asylum save folder, usually user/date)
function saveFolder(value: string | undefined): string {
  const parts = (value ?? "").split(":").map((p) => p.trim()).filter(Boolean)
  return parts.slice(1).join("/")
}

/** Reads an .ibw file's scan summary; null if it is not a version-5 Igor binary wave. */
export async function readIbwSummary(file: Blob): Promise<IbwSummary | null> {
  if (file.size < BIN_HEADER + WAVE_HEADER) return null
  const head = new DataView(await file.slice(0, BIN_HEADER + WAVE_HEADER).arrayBuffer())
  if (head.getInt16(0, true) !== 5) return null
  const wfmSize = head.getInt32(4, true)
  const formulaSize = head.getInt32(8, true)
  const noteSize = head.getInt32(12, true)
  const dataUnitsSize = head.getInt32(16, true)
  let dimUnitsSize = 0
  const dimLabelSizes: number[] = []
  for (let i = 0; i < 4; i++) {
    dimUnitsSize += head.getInt32(20 + 4 * i, true)
    dimLabelSizes.push(head.getInt32(36 + 4 * i, true))
  }
  const sizes = [wfmSize, formulaSize, noteSize, dataUnitsSize, dimUnitsSize, ...dimLabelSizes]
  if (sizes.some((s) => s < 0) || wfmSize < WAVE_HEADER) return null

  const noteStart = BIN_HEADER + wfmSize + formulaSize
  const labelsStart = noteStart + noteSize + dataUnitsSize + dimUnitsSize
  const blockEnd = labelsStart + dimLabelSizes.reduce((a, b) => a + b, 0)
  if (blockEnd > file.size || blockEnd - noteStart > MAX_NOTE_BLOCK) return null
  const block = new Uint8Array(await file.slice(noteStart, blockEnd).arrayBuffer())

  const note = parseIbwNote(new TextDecoder("latin1").decode(block.subarray(0, noteSize)))
  // Layer labels of the third dimension, 32 bytes each; the first slot names the dimension.
  const off = labelsStart - noteStart + dimLabelSizes[0] + dimLabelSizes[1]
  const channels: string[] = []
  for (let k = LABEL_BYTES; k < dimLabelSizes[2]; k += LABEL_BYTES) {
    const label = cString(block.subarray(off + k, off + k + LABEL_BYTES))
    if (label) channels.push(label)
  }
  if (!channels.length) {
    for (let n = 1; note[`Channel${n}DataType`]; n++) channels.push(note[`Channel${n}DataType`])
  }

  return {
    waveName: cString(new Uint8Array(head.buffer, BIN_HEADER + 28, 32)),
    savedAt: ibwNoteTime(note.Date, note.Time),
    imagingMode: note.ImagingMode ?? "",
    scanSizeM: num(note.ScanSize),
    scanRateHz: num(note.ScanRate),
    points: num(note.ScanPoints ?? note.PointsLines),
    lines: num(note.ScanLines),
    channels,
    microscope: note.MicroscopeModel ?? "",
    userFolder: saveFolder(note.SaveImage),
    imageNote: note.ImageNote ?? "",
  }
}
