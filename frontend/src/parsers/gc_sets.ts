// Groups a GC data folder into upload sets.
//
// A set is one FID and one TCD results log with otherwise identical names, the
// control file (.CON) they were recorded with, and one chromatogram export (.ASC)
// per logged run. Logs name their runs ("<run>.CHR") in the first column and, when
// the control file prints it, the control-file path in another column. Control
// files name their logs in "<CHANNEL n POSTRUN LOG FILENAME>" entries, which is
// the fallback when the logs do not print the control-file path.

export type GcFileInput<T = unknown> = {
  file: T
  name: string
  relativePath?: string
  text: () => Promise<string>
}

export type GcSet<T = unknown> = {
  /** Log name with the detector token removed, e.g. "20260924_01_testing". */
  datasetName: string
  fidLog: GcFileInput<T>
  tcdLog: GcFileInput<T>
  controlFiles: GcFileInput<T>[]
  ascFiles: GcFileInput<T>[]
  /** Run names ("<run>" of "<run>.CHR") listed in either log, in log order. */
  runs: string[]
  /** "<run>.ASC" names that a log lists but the folder does not contain. */
  missingAsc: string[]
  /** Control-file names that a log references but the folder does not contain. */
  missingControlFiles: string[]
  warnings: string[]
}

export type GcSetPlan<T = unknown> = {
  sets: GcSet<T>[]
  /** EC-Lab exports found in the folder; they are uploaded separately. */
  mptFiles: GcFileInput<T>[]
  /** Files that belong to no set, with the reason. */
  unmatched: Array<{ input: GcFileInput<T>; reason: string }>
}

const OS_JUNK = new Set([".ds_store", "thumbs.db", "desktop.ini"])
// The last FID/TCD token in a log name: "GC_FID.LOG", "20260924_01_testing_TCD.LOG".
const DETECTOR_TOKEN = /(FID|TCD)(?!.*(?:FID|TCD))/i
const CON_LOG_ENTRY = /^<CHANNEL\s+\d+\s+POSTRUN\s+LOG\s+FILENAME>=(.*)$/i
const CON_CHANNEL_1_PORT = /^<CHANNEL\s+1\s+PORT>\s*=\s*(.*)$/i

function lower(name: string): string {
  return name.toLowerCase()
}

/** Basename of a Windows or POSIX path. */
export function pathBasename(path: string): string {
  const parts = path.trim().split(/[\\/]/)
  return parts[parts.length - 1] || ""
}

function splitExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return { stem: name, ext: "" }
  return { stem: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() }
}

function textLines(text: string): string[] {
  return text.replace(/^﻿/, "").split(/\r*\n/).map((l) => l.replace(/\r+$/, "")).filter((l) => l.trim())
}

function unquote(field: string): string {
  const trimmed = field.trim()
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed
}

/** Runs and control-file names that a GC results log refers to. */
export function readGcLogReferences(text: string): { runs: string[]; controlFiles: string[] } {
  const runs: string[] = []
  const controlFiles: string[] = []
  for (const line of textLines(text)) {
    const fields = line.split("\t").map(unquote)
    const runMatch = /^(.*)\.CHR$/i.exec(fields[0] || "")
    if (!runMatch) continue
    if (!runs.includes(runMatch[1])) runs.push(runMatch[1])
    for (const field of fields.slice(1)) {
      if (!/\.CON$/i.test(field)) continue
      const name = pathBasename(field)
      if (name && !controlFiles.some((c) => lower(c) === lower(name))) controlFiles.push(name)
    }
  }
  return { runs, controlFiles }
}

/** Log filenames a control file writes its post-run results to. */
export function readControlFileLogNames(text: string): string[] {
  const names: string[] = []
  for (const line of textLines(text)) {
    const match = CON_LOG_ENTRY.exec(line.trim())
    if (!match) continue
    const name = pathBasename(match[1])
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/** The "<CHANNEL 1 PORT>=" value of a GC control file, which identifies the GC ("" if absent). */
export function parseGcControlPort(text: string): string {
  for (const line of textLines(text)) {
    const match = CON_CHANNEL_1_PORT.exec(line.trim())
    if (match) return match[1].trim()
  }
  return ""
}

/** The folder part of a relative path ("" for a file at the top of the selection). */
export function pathDirname(path: string | undefined): string {
  const parts = (path || "").trim().split(/[\\/]/).filter(Boolean)
  return parts.slice(0, -1).join("/")
}

/**
 * The dataset name for a log pair: the FID log's stem without the detector token. Logs named
 * only by detector ("FID.LOG") take their folder's name instead; "" when there is none.
 */
export function gcSetDatasetName(fidLogName: string, folder = ""): string {
  const { stem } = splitExt(fidLogName)
  const name = stem.replace(DETECTOR_TOKEN, "\u0000").replace(/[\s_-]*\u0000[\s_-]*/, "_")
  return name.replace(/^_+|_+$/g, "") || pathBasename(folder)
}

/**
 * Groups the selected files into GC sets. Only .LOG and .CON files are read; the
 * chromatogram exports are matched by name. A set's logs are paired within one folder, and
 * its control file and chromatograms are looked up in that folder first, then anywhere in
 * the selection when the name is unique there.
 */
export async function planGcSets<T>(inputs: GcFileInput<T>[]): Promise<GcSetPlan<T>> {
  const files = inputs.filter((input) => !OS_JUNK.has(lower(input.name)) && !input.name.startsWith("._"))
  const unmatched: GcSetPlan<T>["unmatched"] = []
  const dirOf = (input: GcFileInput<T>) => pathDirname(input.relativePath)

  // Two files with the same name in the same folder can't be told apart.
  const byDir = new Map<string, Map<string, GcFileInput<T>[]>>()
  for (const input of files) {
    const dir = byDir.get(dirOf(input)) || new Map<string, GcFileInput<T>[]>()
    dir.set(lower(input.name), [...(dir.get(lower(input.name)) || []), input])
    byDir.set(dirOf(input), dir)
  }
  const usable: GcFileInput<T>[] = []
  const byName = new Map<string, GcFileInput<T>[]>()
  for (const dir of byDir.values()) {
    for (const group of dir.values()) {
      if (group.length > 1) {
        for (const input of group) {
          unmatched.push({ input, reason: `${group.length} files in one folder are named ${input.name}` })
        }
        continue
      }
      usable.push(group[0])
      byName.set(lower(group[0].name), [...(byName.get(lower(group[0].name)) || []), group[0]])
    }
  }
  const ofExt = (ext: string) => usable.filter((f) => splitExt(f.name).ext === ext)
  // The file `name` next to the logs in `dir`, else the only file of that name anywhere.
  const lookup = (name: string, dir: string): { input?: GcFileInput<T>; ambiguous?: boolean } => {
    const local = byDir.get(dir)?.get(lower(name))
    if (local && local.length === 1) return { input: local[0] }
    const anywhere = byName.get(lower(name)) || []
    if (anywhere.length === 1) return { input: anywhere[0] }
    return { ambiguous: anywhere.length > 1 }
  }

  // Pair FID/TCD logs of one folder whose names match apart from the detector token.
  const pairs = new Map<string, { dir: string; fid?: GcFileInput<T>; tcd?: GcFileInput<T>; extra: GcFileInput<T>[] }>()
  for (const log of ofExt("log")) {
    const { stem } = splitExt(log.name)
    const token = DETECTOR_TOKEN.exec(stem)
    if (!token) {
      unmatched.push({ input: log, reason: "log name has no FID or TCD detector token" })
      continue
    }
    const key = `${dirOf(log)}\u0001${lower(stem.replace(DETECTOR_TOKEN, "\u0000"))}`
    const pair = pairs.get(key) || { dir: dirOf(log), extra: [] }
    const slot = token[1].toUpperCase() === "FID" ? "fid" : "tcd"
    if (pair[slot]) pair.extra.push(log)
    else pair[slot] = log
    pairs.set(key, pair)
  }

  const controlFiles = ofExt("con")
  const controlLogNames = new Map<GcFileInput<T>, Set<string>>()
  for (const con of controlFiles) {
    controlLogNames.set(con, new Set(readControlFileLogNames(await con.text()).map(lower)))
  }

  const claimed = new Set<GcFileInput<T>>()
  const sets: GcSet<T>[] = []
  for (const pair of pairs.values()) {
    if (!pair.fid || !pair.tcd) {
      const present = (pair.fid || pair.tcd) as GcFileInput<T>
      unmatched.push({ input: present, reason: `no matching ${pair.fid ? "TCD" : "FID"} log` })
      for (const log of pair.extra) unmatched.push({ input: log, reason: "log pair is ambiguous" })
      continue
    }
    if (pair.extra.length) {
      for (const log of [pair.fid, pair.tcd, ...pair.extra]) {
        unmatched.push({ input: log, reason: "more than one FID or TCD log with this name" })
      }
      continue
    }

    const warnings: string[] = []
    const fidRefs = readGcLogReferences(await pair.fid.text())
    const tcdRefs = readGcLogReferences(await pair.tcd.text())
    const runs = [...fidRefs.runs, ...tcdRefs.runs.filter((r) => !fidRefs.runs.includes(r))]
    if (!runs.length) warnings.push("neither log lists any runs")

    const referenced = [...fidRefs.controlFiles]
    for (const name of tcdRefs.controlFiles) {
      if (!referenced.some((r) => lower(r) === lower(name))) referenced.push(name)
    }
    const setControlFiles: GcFileInput<T>[] = []
    const missingControlFiles: string[] = []
    if (referenced.length) {
      for (const name of referenced) {
        const found = lookup(name, pair.dir)
        if (found.input) setControlFiles.push(found.input)
        else {
          missingControlFiles.push(name)
          if (found.ambiguous) warnings.push(`several folders contain ${name}; put it next to the logs`)
        }
      }
    } else {
      const logNames = [lower(pair.fid.name), lower(pair.tcd.name)]
      const writes = (con: GcFileInput<T>) => logNames.some((n) => controlLogNames.get(con)?.has(n))
      const local = controlFiles.filter((con) => dirOf(con) === pair.dir && writes(con))
      const writers = local.length ? local : controlFiles.filter(writes)
      if (writers.length === 1) setControlFiles.push(writers[0])
      else if (writers.length > 1) {
        warnings.push(`several control files write these logs: ${writers.map((c) => c.name).join(", ")}`)
      } else {
        warnings.push("no control file found for these logs")
      }
    }
    if (setControlFiles.length > 1) warnings.push("the logs reference more than one control file")
    if (missingControlFiles.length) {
      warnings.push(`control file not in folder: ${missingControlFiles.join(", ")}`)
    }

    const ascFiles: GcFileInput<T>[] = []
    const missingAsc: string[] = []
    for (const run of runs) {
      const found = lookup(`${run}.asc`, pair.dir)
      if (found.input) ascFiles.push(found.input)
      else missingAsc.push(`${run}.ASC`)
    }
    if (missingAsc.length) warnings.push(`${missingAsc.length} of ${runs.length} chromatogram (.ASC) files are missing`)

    let datasetName = gcSetDatasetName(pair.fid.name, pair.dir)
    if (!datasetName) {
      datasetName = "GC"
      warnings.push("the logs are named only by detector and sit at the top of the selection; rename the set in the preview")
    }
    for (const input of [pair.fid, pair.tcd, ...setControlFiles, ...ascFiles]) claimed.add(input)
    sets.push({
      datasetName,
      fidLog: pair.fid,
      tcdLog: pair.tcd,
      controlFiles: setControlFiles,
      ascFiles,
      runs,
      missingAsc,
      missingControlFiles,
      warnings,
    })
  }
  sets.sort((a, b) => a.datasetName.localeCompare(b.datasetName, undefined, { numeric: true }))
  const nameCounts = new Map<string, number>()
  for (const set of sets) nameCounts.set(lower(set.datasetName), (nameCounts.get(lower(set.datasetName)) || 0) + 1)
  for (const set of sets) {
    if ((nameCounts.get(lower(set.datasetName)) || 0) > 1) {
      set.warnings.push(`another set in this selection is also named ${set.datasetName}; rename one in the preview`)
    }
  }

  const mptFiles = ofExt("mpt")
  const alreadyListed = new Set(unmatched.map((u) => u.input))
  for (const input of usable) {
    if (claimed.has(input) || alreadyListed.has(input) || mptFiles.includes(input)) continue
    unmatched.push({ input, reason: "not referenced by any GC log pair" })
  }
  return { sets, mptFiles, unmatched }
}
