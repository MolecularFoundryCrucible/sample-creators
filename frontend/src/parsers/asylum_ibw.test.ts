import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { ibwNoteTime, parseIbwNote, readIbwSummary } from "./asylum_ibw"

// A minimal version-5 Igor binary wave: header, wave header, a tiny image, note, layer labels.
function ibw(note: string, labels: string[] = ["", "HeightRetrace", "PhaseRetrace"]): Blob {
  const data = new Uint8Array(2 * 2 * labels.length * 4)
  const noteBytes = new TextEncoder().encode(note)
  const labelBytes = new Uint8Array(32 * labels.length)
  labels.forEach((l, i) => labelBytes.set(new TextEncoder().encode(l), 32 * i))
  const head = new DataView(new ArrayBuffer(64 + 320))
  head.setInt16(0, 5, true)
  head.setInt32(4, 320 + data.length, true)
  head.setInt32(12, noteBytes.length, true)
  head.setInt32(36 + 8, labelBytes.length, true)
  new Uint8Array(head.buffer).set(new TextEncoder().encode("Image0003"), 64 + 28)
  return new Blob([head.buffer, data, noteBytes, labelBytes] as BlobPart[])
}

const NOTE = "ScanSize: 1e-05\rScanRate: 0.5008\rScanPoints: 512\rScanLines: 512\rImagingMode: AC Mode\r"
  + "Date: 2026-11-25\rTime: 2:47:47 PM\rMicroscopeModel: Jupiter\rSaveImage: D:yw.choi:261125:\rImageNote: \r"
  + "Channel1DataType: Height\rChannel2DataType: Phase\r"

describe("readIbwSummary", () => {
  it("reads the note and the layer labels", async () => {
    expect(await readIbwSummary(ibw(NOTE))).toEqual({
      waveName: "Image0003",
      savedAt: "2026-11-25T14:47:47",
      imagingMode: "AC Mode",
      scanSizeM: 1e-5,
      scanRateHz: 0.5008,
      points: 512,
      lines: 512,
      channels: ["HeightRetrace", "PhaseRetrace"],
      microscope: "Jupiter",
      userFolder: "yw.choi/261125",
      imageNote: "",
    })
  })

  it("falls back to the note's channel types without labels", async () => {
    expect((await readIbwSummary(ibw(NOTE, [])))?.channels).toEqual(["Height", "Phase"])
  })

  it("returns null for files that are not version-5 waves", async () => {
    expect(await readIbwSummary(new Blob(["not an igor file"]))).toBeNull()
    const v2 = new DataView(new ArrayBuffer(400))
    v2.setInt16(0, 2, true)
    expect(await readIbwSummary(new Blob([v2.buffer]))).toBeNull()
    const truncated = await ibw(NOTE).slice(0, 500).arrayBuffer()
    expect(await readIbwSummary(new Blob([truncated]))).toBeNull()
  })
})

describe("note helpers", () => {
  it("parses key: value lines, keeping colons in values", () => {
    expect(parseIbwNote("A: 1\rSaveImage: D:x:y:\rEmpty:\r")).toEqual({ A: "1", SaveImage: "D:x:y:", Empty: "" })
  })

  it("turns Date + 12-hour Time into local ISO time", () => {
    expect(ibwNoteTime("2026-11-25", "2:47:47 PM")).toBe("2026-11-25T14:47:47")
    expect(ibwNoteTime("2026-11-25", "12:05:00 AM")).toBe("2026-11-25T00:05:00")
    expect(ibwNoteTime("2026-11-25", "12:05:00 PM")).toBe("2026-11-25T12:05:00")
    expect(ibwNoteTime("2026-11-25", "14:47:47")).toBe("2026-11-25T14:47:47")
    expect(ibwNoteTime("11/25/26", "2:47:47 PM")).toBe("")
  })
})

// Real instrument files are kept out of Git; run against them when they are checked out locally.
const REAL_DIR = join(__dirname, "../../../tests/AFM_example")
describe.skipIf(!existsSync(REAL_DIR))("real Jupiter AFM files", () => {
  it("reads every example image", async () => {
    const names = readdirSync(REAL_DIR).filter((n) => n.endsWith(".ibw")).sort()
    const summaries = await Promise.all(names.map((n) => readIbwSummary(new Blob([readFileSync(join(REAL_DIR, n))]))))
    expect(summaries.map((s) => s?.savedAt)).toEqual(["2026-11-25T14:47:47", "2026-11-25T15:08:42", "2026-11-25T15:32:51"])
    for (const s of summaries) {
      expect(s).toMatchObject({ imagingMode: "AC Mode", scanSizeM: 1e-5, points: 512, lines: 512, microscope: "Jupiter",
        channels: ["HeightRetrace", "AmplitudeRetrace", "PhaseRetrace", "ZSensorRetrace"], userFolder: "yw.choi/261125" })
    }
  })
})
