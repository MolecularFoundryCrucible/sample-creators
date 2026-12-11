import { describe, expect, it } from "vitest"

import {
  MASS_FLOW_MEASUREMENT,
  MASS_FLOW_PREVIEW_KEY,
  massFlowStartFromName,
  parseMassFlowText,
} from "./gc_mass_flow"

const NAME = "2026-11-18_16-57-51_15ml_0,1M_K2SO4_TaFoilAn_2-3.5V_2x2cell.txt"

function block(n: number): string[] {
  return [
    `Time Stamp_${n}`,
    `Absolute Pressure [PSIA]_${n}`,
    `Temperature [M-0C]_${n}`,
    `Volumetric [CCM]_${n}`,
    `Mass Flow [SCCM]_${n}`,
    `Setpoint [SCCM]_${n}`,
    `Gas Selected_${n}`,
  ]
}

// The header of the real file: controller blocks, then the other channels, then a trailing Comment.
const OTHER = ["Time [s]", "T_RH [C]", " T_RH_1 [C]", "pH", "Comment"]

function file(controllers: number[], rows: string[][]): string {
  const header = [...controllers.flatMap(block), ...OTHER].join(",")
  return [header, ...rows.map((r) => r.join(","))].join("\r\n") + "\r\n"
}

// One row of one controller: time stamp, pressure, temperature, volumetric, flow, setpoint, gas.
const cell = (flow: number, setpoint: number, gas: string) => [
  "16:57:51.976", " 14.160000", " 26.620000", " 0.000000", String(flow), String(setpoint), gas,
]

describe("parseMassFlowText", () => {
  it("reads the temperature whatever the unit in its header is written as", () => {
    const text = file([1], [[...cell(5, 5, "CO2"), "397.5", "NA", "NA", "NaN", ""]])
      .replace("Temperature [M-0C]_1", "Temperature [\u00b0C]_1")
    const preview = (parseMassFlowText(text, NAME, text.length)!.scientific_metadata as any)[MASS_FLOW_PREVIEW_KEY]
    expect(preview.controllers["1"].mean_temperature_c).toBe(26.62)
  })

  it("summarises every controller found and reads the start from the file name", () => {
    const rows = [
      [...cell(5, 5, "CO2"), ...cell(0, 0, "Ar"), "397.5", "NA", "NA", "NaN", ""],
      [...cell(5.5, 5, "CO2"), ...cell(0, 0, "Ar"), "398.5", "NA", "NA", "NaN", ""],
      [...cell(NaN, 5, "CO2"), ...cell(0.5, 0, "Ar"), "399.5", "NA", "NA", "NaN", ""],
    ]
    const packet = parseMassFlowText(file([1, 2], rows), NAME, 1234)
    expect(packet).not.toBeNull()
    const preview = packet!.scientific_metadata[MASS_FLOW_PREVIEW_KEY] as Record<string, any>
    expect(preview.started_on).toBe("2026-11-18T16:57:51")
    expect(preview.point_count).toBe(3)
    expect(preview.duration_s).toBe(2)
    expect(preview.sampling_interval_s).toBe(1)
    expect(Object.keys(preview.controllers)).toEqual(["1", "2"])
    // The NaN reading is left out of the mean.
    expect(preview.controllers["1"]).toMatchObject({ gas: "CO2", mean_flow_sccm: 5.25, mean_setpoint_sccm: 5 })
    expect(preview.controllers["2"]).toMatchObject({ gas: "Ar", mean_flow_sccm: 0.1667 })
    expect(packet!.dataset_fields).toMatchObject({
      dataset_name: NAME.replace(/\.txt$/, ""),
      measurement: MASS_FLOW_MEASUREMENT,
      data_format: "txt",
      timestamp: "2026-11-18T16:57:51",
      size: 1234,
    })
    // No ingestor yet.
    expect(packet!.ingestion_class).toBe("")
  })

  it("accepts a file with a single controller", () => {
    const rows = [[...cell(5, 5, "CO2"), "1", "NA", "NA", "NaN", ""]]
    const packet = parseMassFlowText(file([3], rows), NAME, 10)
    const preview = packet!.scientific_metadata[MASS_FLOW_PREVIEW_KEY] as Record<string, any>
    expect(Object.keys(preview.controllers)).toEqual(["3"])
    expect(preview.duration_s).toBeNull()
    expect(preview.sampling_interval_s).toBeNull()
  })

  it("keeps the elapsed-time duration across midnight", () => {
    const rows = [
      [...cell(5, 5, "CO2"), "0", "NA", "NA", "NaN", ""],
      [...cell(5, 5, "CO2"), "59000", "NA", "NA", "NaN", ""],
    ]
    const packet = parseMassFlowText(file([1], rows), NAME, 10)
    const preview = packet!.scientific_metadata[MASS_FLOW_PREVIEW_KEY] as Record<string, any>
    expect(preview.duration_s).toBe(59000)
  })

  it("rejects files that are not mass flow logs", () => {
    expect(parseMassFlowText("a,b\r\n1,2\r\n", NAME, 5)).toBeNull()
    expect(parseMassFlowText(file([1], []), "run.csv", 5)).toBeNull()
  })

  it("leaves the start empty when the file name has none", () => {
    const rows = [[...cell(5, 5, "CO2"), "1", "NA", "NA", "NaN", ""]]
    const packet = parseMassFlowText(file([1], rows), "flows.txt", 5)
    expect(packet!.dataset_fields.timestamp).toBeNull()
  })
})

describe("massFlowStartFromName", () => {
  it("reads the leading date and time", () => {
    expect(massFlowStartFromName(NAME)).toBe("2026-11-18T16:57:51")
    expect(massFlowStartFromName("notes_2026-11-18_16-57-51.txt")).toBeNull()
  })
})
