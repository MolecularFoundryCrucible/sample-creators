// Reads the scan summary of a Rigaku SmartLab Studio II .rasx file for the Inorganic XRD
// upload table. A .rasx is a ZIP holding Data0/MesurementConditions0.xml (sic) next to either a
// 1D profile (Data0/Profile0.txt) or a 2D detector image (Data0/Image0.bin). Only the XML is
// unpacked here, so a large image is never decompressed in the browser; the ingestor extracts
// the full metadata after upload.

import type { RasSummary } from "./rigaku_ras"

export type RasxKind = "profile" | "image"

export type RasxSummary = RasSummary & {
  kind: RasxKind
  // ScanInformation/StartTime as written by the instrument, in UTC ("...Z"); "" if unreadable.
  // A 2D image shares this time with the 1D scan it was recorded with.
  scanStartUtc: string
}

const CONDITIONS_PATH = "Data0/MesurementConditions0.xml"
const PROFILE_PATH = "Data0/Profile0.txt"
const IMAGE_PATH = "Data0/Image0.bin"
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const MAX_XML_BYTES = 4 * 1024 * 1024

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; localOffset: number }

/** Lists the entries of a ZIP from its central directory (no ZIP64, no encryption). */
export async function listZipEntries(file: Blob): Promise<ZipEntry[] | null> {
  // The end-of-central-directory record is in the last 22 bytes plus an optional comment.
  const tailSize = Math.min(file.size, 22 + 0xffff)
  if (tailSize < 22) return null
  const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer())
  let eocd = -1
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === EOCD_SIGNATURE) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const count = tail.getUint16(eocd + 10, true)
  const dirSize = tail.getUint32(eocd + 12, true)
  const dirOffset = tail.getUint32(eocd + 16, true)
  if (dirOffset + dirSize > file.size) return null

  const dir = new DataView(await file.slice(dirOffset, dirOffset + dirSize).arrayBuffer())
  const entries: ZipEntry[] = []
  let p = 0
  for (let n = 0; n < count; n++) {
    if (p + 46 > dir.byteLength || dir.getUint32(p, true) !== CENTRAL_SIGNATURE) return null
    const nameLen = dir.getUint16(p + 28, true)
    const extraLen = dir.getUint16(p + 30, true)
    const commentLen = dir.getUint16(p + 32, true)
    const name = new TextDecoder().decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen))
    entries.push({
      name,
      method: dir.getUint16(p + 10, true),
      compressedSize: dir.getUint32(p + 20, true),
      size: dir.getUint32(p + 24, true),
      localOffset: dir.getUint32(p + 42, true),
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

async function readZipEntry(file: Blob, entry: ZipEntry): Promise<Uint8Array | null> {
  const local = new DataView(await file.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer())
  if (local.byteLength < 30 || local.getUint32(0, true) !== LOCAL_SIGNATURE) return null
  const start = entry.localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true)
  const raw = file.slice(start, start + entry.compressedSize)
  if (entry.method === 0) return new Uint8Array(await raw.arrayBuffer())
  if (entry.method !== 8) return null
  const stream = raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function num(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// Pulls the text of the first <tag>…</tag> inside the first <section>…</section>. The XML is
// machine-written and flat enough that this avoids needing DOMParser (absent in workers/tests).
function section(xml: string, name: string): string {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return m ? m[1] : ""
}

function tag(xml: string, name: string): string {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)
  return m ? decodeEntities(m[1]).trim() : ""
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

// "2026-12-04T23:23:15Z" -> same; Rigaku writes "0001-01-01T00:00:00" for "not set".
function utcTime(raw: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(raw)) return ""
  return raw.startsWith("0001-") ? "" : raw
}

/** Instrument-local (America/Los_Angeles) wall-clock time for a UTC ISO time, "" if empty. */
export function utcToLosAngeles(utc: string): string {
  if (!utc) return ""
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(utc))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ""
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`
}

/** Summary of MesurementConditions0.xml text; null if it is not Rigaku measurement conditions. */
export function parseRasxConditions(xml: string, kind: RasxKind): RasxSummary | null {
  if (!/<MeasurementConditions[\s>]/.test(xml)) return null
  const general = section(xml, "GeneralInformation")
  const scan = section(xml, "ScanInformation")
  if (!scan) return null
  const optics = section(section(xml, "HWConfigurations"), "Optics")
  const scanStartUtc = utcTime(tag(scan, "StartTime"))
  return {
    kind,
    sampleName: tag(general, "SampleName"),
    operator: tag(general, "Operator"),
    comment: tag(general, "Comment"),
    scanAxis: tag(scan, "AxisName"),
    scanMode: tag(scan, "Mode"),
    startDeg: num(tag(scan, "Start")),
    stopDeg: num(tag(scan, "Stop")),
    stepDeg: num(tag(scan, "Step")),
    speed: num(tag(scan, "Speed")),
    speedUnit: tag(scan, "SpeedUnit"),
    scanStart: utcToLosAngeles(scanStartUtc),
    scanStartUtc,
    optics: tag(optics, "Name"),
    scanCount: 1,
  }
}

/** Reads a .rasx file's scan summary; null if it is not a readable .rasx. */
export async function readRasxSummary(file: Blob): Promise<RasxSummary | null> {
  const entries = await listZipEntries(file)
  if (!entries) return null
  const conditions = entries.find((e) => e.name === CONDITIONS_PATH)
  if (!conditions || conditions.size > MAX_XML_BYTES) return null
  const names = new Set(entries.map((e) => e.name))
  const kind: RasxKind | null = names.has(PROFILE_PATH) ? "profile" : names.has(IMAGE_PATH) ? "image" : null
  if (!kind) return null
  const bytes = await readZipEntry(file, conditions)
  if (!bytes) return null
  return parseRasxConditions(new TextDecoder("utf-8").decode(bytes), kind)
}

/**
 * Pairs each 2D image with the 1D scan it was recorded with (same scan start time). Returns,
 * per profile index, the index of its image, plus the images that matched no profile. An
 * image matches at most one profile; ambiguous times (two profiles at once) stay unpaired.
 */
export function pairRasxImages(summaries: (RasxSummary | null)[]): {
  imageFor: Map<number, number>
  unpairedImages: number[]
} {
  const profilesAt = new Map<string, number[]>()
  summaries.forEach((s, i) => {
    if (s?.kind === "profile" && s.scanStartUtc) {
      profilesAt.set(s.scanStartUtc, [...(profilesAt.get(s.scanStartUtc) ?? []), i])
    }
  })
  const imageFor = new Map<number, number>()
  const unpairedImages: number[] = []
  summaries.forEach((s, i) => {
    if (s?.kind !== "image") return
    const profiles = profilesAt.get(s.scanStartUtc) ?? []
    if (profiles.length === 1 && !imageFor.has(profiles[0])) imageFor.set(profiles[0], i)
    else unpairedImages.push(i)
  })
  return { imageFor, unpairedImages }
}
