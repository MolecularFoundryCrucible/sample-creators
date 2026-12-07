import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { deflateRawSync } from "node:zlib"
import { describe, expect, it } from "vitest"

import { listRasFiles } from "./rigaku_ras"
import { pairRasxImages, parseRasxConditions, readRasxSummary, utcToLosAngeles } from "./rigaku_rasx"

// Minimal ZIP writer (deflate or stored), enough to build .rasx fixtures without real data.
function zip(files: Record<string, string | Uint8Array>, store = false): Blob {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? enc.encode(content) : content
    const body = store ? data : new Uint8Array(deflateRawSync(data))
    const nameBytes = enc.encode(name)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(8, store ? 0 : 8, true)
    local.setUint32(18, body.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, nameBytes.length, true)
    locals.push(new Uint8Array(local.buffer), nameBytes, body)
    const central = new DataView(new ArrayBuffer(46))
    central.setUint32(0, 0x02014b50, true)
    central.setUint16(10, store ? 0 : 8, true)
    central.setUint32(20, body.length, true)
    central.setUint32(24, data.length, true)
    central.setUint16(28, nameBytes.length, true)
    central.setUint32(42, offset, true)
    centrals.push(new Uint8Array(central.buffer), nameBytes)
    offset += 30 + nameBytes.length + body.length
  }
  const dirSize = centrals.reduce((n, b) => n + b.length, 0)
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true)
  eocd.setUint16(8, Object.keys(files).length, true)
  eocd.setUint16(10, Object.keys(files).length, true)
  eocd.setUint32(12, dirSize, true)
  eocd.setUint32(16, offset, true)
  return new Blob([...locals, ...centrals, new Uint8Array(eocd.buffer)] as BlobPart[])
}

const conditions = (o: Record<string, string> = {}) => `﻿<?xml version="1.0" encoding="utf-8"?>
<MeasurementConditions xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <GeneralInformation>
    <Operator>${o.operator ?? "Administrator"}</Operator>
    <Comment />
    <SampleName>${o.sample ?? ""}</SampleName>
  </GeneralInformation>
  <HWConfigurations>
    <XrayGenerator><TargetName>Cu</TargetName></XrayGenerator>
    <Optics><Name>PB</Name><Attribute>PB</Attribute></Optics>
  </HWConfigurations>
  <ScanInformation>
    <AxisName>${o.axis ?? "TwoThetaTheta"}</AxisName>
    <Mode>CONTINUOUS</Mode>
    <Start>5.0000</Start>
    <Stop>80.0000</Stop>
    <Step>0.0100</Step>
    <Speed>10.0000</Speed>
    <SpeedUnit>deg/min</SpeedUnit>
    <StartTime>${o.start ?? "2026-12-04T23:23:15Z"}</StartTime>
    <EndTime>0001-01-01T00:00:00</EndTime>
  </ScanInformation>
</MeasurementConditions>`

const profile = (o: Record<string, string> = {}, store = false) => zip({
  "Data0/Profile0.txt": "5.0000\t1724.2\t1\n5.0100\t1713.5\t1\n",
  "Data0/MesurementConditions0.xml": conditions(o),
  "root.xml": "<Root />",
}, store)

const image = (o: Record<string, string> = {}) => zip({
  "Data0/MesurementConditions0.xml": conditions(o),
  "Data0/Image0.bin": new Uint8Array(4096),
  "root.xml": "<Root />",
})

describe("readRasxSummary", () => {
  it("reads the scan summary of a 1D profile", async () => {
    expect(await readRasxSummary(profile({ sample: "A &amp; B" }))).toEqual({
      kind: "profile",
      sampleName: "A & B",
      operator: "Administrator",
      comment: "",
      scanAxis: "TwoThetaTheta",
      scanMode: "CONTINUOUS",
      startDeg: 5,
      stopDeg: 80,
      stepDeg: 0.01,
      speed: 10,
      speedUnit: "deg/min",
      scanStart: "2026-12-04T15:23:15",
      scanStartUtc: "2026-12-04T23:23:15Z",
      optics: "PB",
      scanCount: 1,
    })
  })

  it("reads stored (uncompressed) entries too", async () => {
    expect((await readRasxSummary(profile({}, true)))?.scanAxis).toBe("TwoThetaTheta")
  })

  it("recognises a 2D detector image", async () => {
    const s = await readRasxSummary(image({ axis: "TwoTheta" }))
    expect(s?.kind).toBe("image")
    expect(s?.scanAxis).toBe("TwoTheta")
  })

  it("returns null for files that are not .rasx", async () => {
    expect(await readRasxSummary(new Blob(["*RAS_DATA_START\r\n"]))).toBeNull()
    expect(await readRasxSummary(zip({ "readme.txt": "hi" }))).toBeNull()
    expect(await readRasxSummary(zip({ "Data0/MesurementConditions0.xml": conditions() }))).toBeNull()
    expect(await readRasxSummary(zip({
      "Data0/Profile0.txt": "1\t2\t1\n",
      "Data0/MesurementConditions0.xml": "<NotRigaku />",
    }))).toBeNull()
  })
})

describe("parseRasxConditions", () => {
  it("treats Rigaku's year-1 placeholder as no time", () => {
    expect(parseRasxConditions(conditions({ start: "0001-01-01T00:00:00" }), "profile")?.scanStartUtc).toBe("")
  })
})

describe("utcToLosAngeles", () => {
  it("uses standard and daylight time", () => {
    expect(utcToLosAngeles("2026-12-04T23:23:15Z")).toBe("2026-12-04T15:23:15")
    expect(utcToLosAngeles("2026-07-01T12:00:00Z")).toBe("2026-07-01T05:00:00")
    expect(utcToLosAngeles("")).toBe("")
  })
})

describe("pairRasxImages", () => {
  const s = (kind: "profile" | "image", scanStartUtc: string) =>
    ({ kind, scanStartUtc } as Parameters<typeof pairRasxImages>[0][number])

  it("pairs each image with the profile recorded at the same time", () => {
    const { imageFor, unpairedImages } = pairRasxImages([
      s("profile", "T1"), s("image", "T1"), s("profile", "T2"), s("image", "T3"), null, s("profile", "T4"),
    ])
    expect([...imageFor]).toEqual([[0, 1]])
    expect(unpairedImages).toEqual([3])
  })

  it("leaves ambiguous matches unpaired", () => {
    const { imageFor, unpairedImages } = pairRasxImages([
      s("profile", "T1"), s("profile", "T1"), s("image", "T1"), s("profile", "T2"), s("image", "T2"), s("image", "T2"),
    ])
    expect([...imageFor]).toEqual([[3, 4]])
    expect(unpairedImages).toEqual([2, 5])
  })
})

describe("listRasFiles with .rasx", () => {
  it("keeps only .rasx files", () => {
    const f = (name: string) => Object.assign(new File(["x"], name), { webkitRelativePath: `XRD/${name}` })
    const { ras, ignored } = listRasFiles([f("b.rasx"), f("a.RASX"), f("c.ras"), f("d.txt")], ".rasx")
    expect(ras.map((r) => r.relativePath)).toEqual(["XRD/a.RASX", "XRD/b.rasx"])
    expect(ignored).toEqual(["XRD/c.ras", "XRD/d.txt"])
  })
})

// Real instrument files are kept out of Git; run against them when they are checked out locally.
const REAL_DIR = join(__dirname, "../../../tests/Inorganic_XRD_Testfiles")
describe.skipIf(!existsSync(REAL_DIR))("real Inorganic XRD files", () => {
  it("reads every file and pairs each image with its scan", async () => {
    const names = readdirSync(REAL_DIR).filter((n) => n.endsWith(".rasx")).sort()
    const summaries = await Promise.all(names.map((n) => readRasxSummary(new Blob([readFileSync(join(REAL_DIR, n))]))))
    expect(summaries.every((x) => x !== null)).toBe(true)
    const { imageFor, unpairedImages } = pairRasxImages(summaries)
    const images = names.filter((n) => n.includes("_image_"))
    expect(imageFor.size).toBe(images.length)
    expect(unpairedImages).toEqual([])
    const pairs = Object.fromEntries([...imageFor].map(([p, i]) => [names[p], names[i]]))
    expect(pairs["ALDBot_4_1.rasx"]).toBe("ALDBot_4_image_001_1.rasx")
    expect(pairs["ALDBot_R4_1.rasx"]).toBe("ALDBot__image_001_1.rasx")
    const gixrd = summaries[names.indexOf("ALDBot_GIXRD_A4.rasx")]
    expect(gixrd).toMatchObject({ kind: "profile", scanAxis: "TwoTheta", startDeg: 5, stopDeg: 55, stepDeg: 0.1 })
  })
})
