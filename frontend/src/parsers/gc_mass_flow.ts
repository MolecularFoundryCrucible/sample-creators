// Client-side preview parser for the comma-separated .txt log of the LabVIEW mass flow
// controllers of the GC-EC setup. One row per second; each controller (suffix _1, _2, ...) has its
// own columns. The file has no metadata block and its rows carry only the time of day, so the
// start date and time come from the file name ("2026-11-18_16-57-51_<description>.txt").
//
// There is no ingestor yet. The preview goes under MASS_FLOW_PREVIEW_KEY, apart from any keys a
// future ingestor writes, because values already on the record win when ingestion merges.

import type { ParsedPacket } from "./gc_ec"

export const MASS_FLOW_PREVIEW_KEY = "mass_flow_preview"
// Which controller serves which electrode port is chosen on the page: role -> controller id.
export const MASS_FLOW_ROLES_KEY = "mass_flow_roles"
export const MASS_FLOW_MEASUREMENT = "Mass Flow"

export interface MassFlowController {
  id: string
  gas: string | null
  mean_flow_sccm: number | null
  mean_setpoint_sccm: number | null
  mean_pressure_psia: number | null
  mean_temperature_c: number | null
}

const MASS_FLOW_COLUMN = /^Mass Flow \[SCCM\]_(\w+)$/
const START_IN_NAME = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:_|\.|$)/

function stem(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(0, dot) : name
}

/** Local start time from the leading "YYYY-MM-DD_HH-MM-SS" of the file name, or null. */
export function massFlowStartFromName(fileName: string): string | null {
  const m = START_IN_NAME.exec(fileName)
  if (!m) return null
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`
}

function medianInterval(times: number[]): number | null {
  if (times.length < 2) return null
  const steps: number[] = []
  for (let i = 0; i < times.length - 1; i++) steps.push(times[i + 1] - times[i])
  steps.sort((a, b) => a - b)
  const mid = Math.floor(steps.length / 2)
  return steps.length % 2 === 1 ? steps[mid] : (steps[mid - 1] + steps[mid]) / 2
}

function round(value: number | null, digits = 4): number | null {
  if (value === null) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

interface Running {
  sum: number
  count: number
}

function mean(acc: Running): number | null {
  return acc.count ? round(acc.sum / acc.count) : null
}

/**
 * Parses the text of a LabVIEW mass flow .txt file.
 * Returns null if it has no "Mass Flow [SCCM]_<n>" column, i.e. is not such a file. Controllers
 * the experiment did not use are simply absent, so one, two or more can be found.
 */
export function parseMassFlowText(
  text: string,
  fileName: string,
  fileSize: number
): ParsedPacket | null {
  if (!fileName.toLowerCase().endsWith(".txt")) return null

  const lines = text.split(/\r?\n/)
  const header = (lines[0] ?? "").split(",").map((s) => s.trim())
  const index = new Map(header.map((name, i) => [name, i]))
  const ids = header.flatMap((name) => MASS_FLOW_COLUMN.exec(name)?.[1] ?? [])
  if (ids.length === 0) return null

  const temperatureColumn = (id: string): number | undefined => {
    const found = header.findIndex((name) => name.startsWith("Temperature [") && name.endsWith(`]_${id}`))
    return found < 0 ? undefined : found
  }
  const timeIdx = index.get("Time [s]")
  const channels = ids.map((id) => ({
    id,
    flow: index.get(`Mass Flow [SCCM]_${id}`),
    setpoint: index.get(`Setpoint [SCCM]_${id}`),
    pressure: index.get(`Absolute Pressure [PSIA]_${id}`),
    // The unit in the header ("[M-0C]" or a degree sign, depending on how the file was saved) varies.
    temperature: temperatureColumn(id),
    gas: index.get(`Gas Selected_${id}`),
    flowSum: { sum: 0, count: 0 },
    setpointSum: { sum: 0, count: 0 },
    pressureSum: { sum: 0, count: 0 },
    temperatureSum: { sum: 0, count: 0 },
    gases: new Map<string, number>(),
  }))

  const add = (acc: Running, cells: string[], col: number | undefined) => {
    if (col === undefined) return
    const value = parseFloat(cells[col])
    if (Number.isFinite(value)) {
      acc.sum += value
      acc.count += 1
    }
  }

  const times: number[] = []
  let pointCount = 0
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const cells = lines[i].split(",")
    pointCount += 1
    if (timeIdx !== undefined) {
      const t = parseFloat(cells[timeIdx])
      if (Number.isFinite(t)) times.push(t)
    }
    for (const ch of channels) {
      add(ch.flowSum, cells, ch.flow)
      add(ch.setpointSum, cells, ch.setpoint)
      add(ch.pressureSum, cells, ch.pressure)
      add(ch.temperatureSum, cells, ch.temperature)
      const gas = ch.gas === undefined ? "" : (cells[ch.gas] ?? "").trim()
      if (gas) ch.gases.set(gas, (ch.gases.get(gas) ?? 0) + 1)
    }
  }

  const controllers: Record<string, Omit<MassFlowController, "id">> = {}
  for (const ch of channels) {
    // The gas the controller was set to most of the run.
    const gas = [...ch.gases.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    controllers[ch.id] = {
      gas,
      mean_flow_sccm: mean(ch.flowSum),
      mean_setpoint_sccm: mean(ch.setpointSum),
      mean_pressure_psia: mean(ch.pressureSum),
      mean_temperature_c: mean(ch.temperatureSum),
    }
  }

  const duration = times.length > 1 ? times[times.length - 1] - times[0] : null
  const startedOn = massFlowStartFromName(fileName)

  return {
    scientific_metadata: {
      [MASS_FLOW_PREVIEW_KEY]: {
        started_on: startedOn,
        point_count: pointCount,
        duration_s: round(duration, 3),
        sampling_interval_s: round(medianInterval(times), 3),
        controllers,
      },
    },
    dataset_fields: {
      dataset_name: stem(fileName),
      measurement: MASS_FLOW_MEASUREMENT,
      data_type: "Gas Mass Flow Time Series",
      data_format: "txt",
      timestamp: startedOn,
      size: fileSize,
      public: false,
      session_name: null,
    },
    keywords: [],
    samples: [],
    children: [],
    thumbnails: [],
    // No ingestor yet; the page's GC_INGESTORS.massflow decides when one is requested.
    ingestion_class: "",
  }
}
