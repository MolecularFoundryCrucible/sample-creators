import { describe, expect, it } from "vitest"

import { decodeRas, listRasFiles, parseRasSummary, rasTimeToIsoLocal, readRasSummary } from "./rigaku_ras"

function header(overrides: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    FILE_SAMPLE: "Si_ref",
    FILE_OPERATOR: "Administrator",
    FILE_COMMENT: " ",
    HW_SAMPLE_HOLDER_NAME: "標準Zステージ|Standard Z stage",
    MEAS_COND_OPT_NAME: "@BB focusing",
    MEAS_SCAN_AXIS_X: "Theta/2-Theta",
    MEAS_SCAN_MODE: "CONTINUOUS",
    MEAS_SCAN_START: "20.0000000000",
    MEAS_SCAN_STOP: "60.0000000000",
    MEAS_SCAN_STEP: "0.0200000000",
    MEAS_SCAN_SPEED: "10.0",
    MEAS_SCAN_SPEED_UNIT: "deg/min",
    MEAS_SCAN_START_TIME: "11/10/26 19:43:04",
    ...overrides,
  }
  return Object.entries(fields).map(([k, v]) => `*${k} "${v}"`).join("\r\n")
}

function scan(overrides: Record<string, string> = {}): string {
  return `*RAS_HEADER_START\r\n${header(overrides)}\r\n*RAS_HEADER_END\r\n`
    + "*RAS_INT_START\r\n20.0000 7.0000 1.0000\r\n20.0200 8.0000 1.0000\r\n*RAS_INT_END\r\n"
}

const ras = (...scans: string[]) => `*RAS_DATA_START\r\n${scans.join("")}*RAS_DATA_END\r\n`

describe("parseRasSummary", () => {
  it("reads the first scan header", () => {
    expect(parseRasSummary(ras(scan()))).toEqual({
      sampleName: "Si_ref",
      operator: "Administrator",
      comment: "",
      scanAxis: "Theta/2-Theta",
      scanMode: "CONTINUOUS",
      startDeg: 20,
      stopDeg: 60,
      stepDeg: 0.02,
      speed: 10,
      speedUnit: "deg/min",
      scanStart: "2026-11-10T19:43:04",
      optics: "BB focusing",
      scanCount: 1,
    })
  })

  it("counts scans and keeps the first header", () => {
    const summary = parseRasSummary(ras(scan(), scan({ MEAS_SCAN_AXIS_X: "2-Theta/Omega" })))
    expect(summary?.scanCount).toBe(2)
    expect(summary?.scanAxis).toBe("Theta/2-Theta")
  })

  it("rejects text that is not a .ras file", () => {
    expect(parseRasSummary("*TYPE = Raw\n")).toBeNull()
    expect(parseRasSummary("*RAS_DATA_START\n*RAS_DATA_END\n")).toBeNull()
  })

  it("leaves unreadable values empty", () => {
    const summary = parseRasSummary(ras(scan({ MEAS_SCAN_START_TIME: "", MEAS_SCAN_STEP: "-" })))
    expect(summary?.scanStart).toBe("")
    expect(summary?.stepDeg).toBeNull()
  })
})

describe("rasTimeToIsoLocal", () => {
  it("reads MM/DD/YY", () => {
    expect(rasTimeToIsoLocal("08/09/17 13:25:01")).toBe("2017-08-09T13:25:01")
    expect(rasTimeToIsoLocal("8/9/2017 3:25:01")).toBe("2017-08-09T03:25:01")
    expect(rasTimeToIsoLocal("13/40/17 13:25:01")).toBe("")
    expect(rasTimeToIsoLocal(undefined)).toBe("")
  })
})

describe("decodeRas", () => {
  it("decodes Shift-JIS hardware names", async () => {
    // "標準" in Shift-JIS
    const bytes = new Uint8Array([0x95, 0x57, 0x8f, 0x80])
    expect(decodeRas(bytes)).toBe("標準")
  })

  it("reads a Blob", async () => {
    const summary = await readRasSummary(new Blob([ras(scan())]))
    expect(summary?.sampleName).toBe("Si_ref")
  })
})

describe("listRasFiles", () => {
  const file = (name: string, rel: string) => {
    const f = new File(["x"], name)
    Object.defineProperty(f, "webkitRelativePath", { value: rel })
    return f
  }

  it("keeps .ras files sorted by relative path and lists the rest as ignored", () => {
    const { ras: found, ignored } = listRasFiles([
      file("b10.ras", "XRD/b10.ras"),
      file("b2.RAS", "XRD/b2.RAS"),
      file("b2_Theta_2-Theta.asc", "XRD/b2_Theta_2-Theta.asc"),
      file("a.raw", "XRD/sub/a.raw"),
    ])
    expect(found.map((r) => r.relativePath)).toEqual(["XRD/b2.RAS", "XRD/b10.ras"])
    expect(ignored).toEqual(["XRD/b2_Theta_2-Theta.asc", "XRD/sub/a.raw"])
  })
})
