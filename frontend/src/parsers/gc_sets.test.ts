import { describe, expect, it } from "vitest"
import {
  gcSetDatasetName,
  parseGcControlPort,
  pathBasename,
  planGcSets,
  readControlFileLogNames,
  readGcLogReferences,
} from "./gc_sets"
import type { GcFileInput } from "./gc_sets"

// Trimmed from real SRI PeakSimple exports: UTF-8 BOM, \r\r\n line endings, and the
// control-file path printed as a header field after the date and time.
const CON_PATH = '"C:\\GC\\Data\\SRI_GC\\20260924_ControlFile_Tobi.CON"'
const fidLine = (run: string) =>
  `${run}.CHR\t1/27/2026\t17:37:03\t${CON_PATH}\t"CO"\t0.860\t0.000\t0.0000\t0.000\t0.0000\t""\t"CH4"\t0.860\t1.550\t16.8290\t4.623\t243.3103\t""`
const tcdLine = (run: string) =>
  `${run}.CHR\t1/27/2026\t17:37:03\t${CON_PATH}\t"H2"\t0.537\t0.836\t305.9034\t128.589\t51808.9223\t""`
const logText = (lines: string[]) => `\uFEFF${lines.join("\r\r\n")}\r\r\n`

// The older log format has no control-file column.
const legacyFidLine = (run: string) =>
  `${run}.CHR\t7/17/2026\t17:10:27\t"CO"\t     0.447\t     0.000\t    0.0000\t     0.000\t    0.0000\t""`

const conText = (fidLog: string, tcdLog: string) =>
  [
    "\uFEFF<TYPE>=CONTROL",
    "<DATA FILE PATH>=c:\\GC\\Data\\TestLog",
    "<CHANNEL 1 FILE>=20260127_09_Cal_FID07.CHR",
    `<CHANNEL 1 POSTRUN LOG FILENAME>=${fidLog}`,
    "<CHANNEL 2 FILE>=20260127_09_Cal_TCD07.CHR",
    `<CHANNEL 2 POSTRUN LOG FILENAME>=${tcdLog}`,
    "<CHANNEL 1 PRINT FIELDS>=F37,0,61,2,4,3,6,9",
  ].join("\r\n")

function input(relativePath: string, content = ""): GcFileInput<string> {
  return {
    file: relativePath,
    name: pathBasename(relativePath),
    relativePath,
    text: async () => content,
  }
}

const names = (inputs: GcFileInput<string>[]) => inputs.map((i) => i.name)

describe("readGcLogReferences", () => {
  it("reads run names and the control-file basename from a real-format log", () => {
    const refs = readGcLogReferences(logText([fidLine("20260127_09_Cal_FID07"), fidLine("20260127_09_Cal_FID08")]))
    expect(refs.runs).toEqual(["20260127_09_Cal_FID07", "20260127_09_Cal_FID08"])
    expect(refs.controlFiles).toEqual(["20260924_ControlFile_Tobi.CON"])
    expect(refs.controlPaths).toEqual([CON_PATH.slice(1, -1)])
  })

  it("reads runs from logs without a control-file column", () => {
    const refs = readGcLogReferences(logText([legacyFidLine("20260717_01_Flush_FID01")]))
    expect(refs).toEqual({ runs: ["20260717_01_Flush_FID01"], controlFiles: [], controlPaths: [] })
  })

  it("skips lines that do not start with a run name", () => {
    expect(readGcLogReferences("garbage\tline\n\n").runs).toEqual([])
  })
})

describe("readControlFileLogNames", () => {
  it("reads the post-run log filenames of every channel", () => {
    expect(readControlFileLogNames(conText("a_FID.LOG", "a_TCD.LOG"))).toEqual(["a_FID.LOG", "a_TCD.LOG"])
  })
})

describe("gcSetDatasetName", () => {
  it("drops the detector token and its separator", () => {
    expect(gcSetDatasetName("20260924_01_testing_FID.LOG")).toBe("20260924_01_testing")
    expect(gcSetDatasetName("GC_FID.LOG")).toBe("GC")
    expect(gcSetDatasetName("FID-run1.log")).toBe("run1")
  })

  it("only drops the last detector token", () => {
    expect(gcSetDatasetName("FID_cal_FID.LOG")).toBe("FID_cal")
  })

  it("uses the folder name for logs named only by detector", () => {
    expect(gcSetDatasetName("FID.log", "gc/run_03")).toBe("run_03")
    expect(gcSetDatasetName("FID.log")).toBe("")
  })
})

describe("planGcSets", () => {
  it("builds one set from a log pair, its referenced control file and its runs' chromatograms", async () => {
    const plan = await planGcSets([
      input("data/20260924_01_testing_FID.LOG", logText([fidLine("run_FID01"), fidLine("run_FID02")])),
      input("data/20260924_01_testing_TCD.LOG", logText([tcdLine("run_TCD01"), tcdLine("run_TCD02")])),
      input("data/20260924_ControlFile_Tobi.CON", conText("x.LOG", "y.LOG")),
      input("data/run_FID01.ASC"),
      input("data/run_FID02.asc"),
      input("data/run_TCD01.ASC"),
      input("data/EC.mpt"),
      input("data/notes.txt"),
      input("data/.DS_Store"),
    ])

    expect(plan.sets).toHaveLength(1)
    const [set] = plan.sets
    expect(set.datasetName).toBe("20260924_01_testing")
    expect(set.fidLog.name).toBe("20260924_01_testing_FID.LOG")
    expect(set.tcdLog.name).toBe("20260924_01_testing_TCD.LOG")
    expect(names(set.controlFiles)).toEqual(["20260924_ControlFile_Tobi.CON"])
    expect(set.runs).toEqual(["run_FID01", "run_FID02", "run_TCD01", "run_TCD02"])
    expect(names(set.ascFiles)).toEqual(["run_FID01.ASC", "run_FID02.asc", "run_TCD01.ASC"])
    expect(set.missingAsc).toEqual(["run_TCD02.ASC"])
    expect(set.warnings).toEqual(["1 of 4 chromatogram (.ASC) files are missing"])
    expect(names(plan.mptFiles)).toEqual(["EC.mpt"])
    expect(plan.unmatched.map((u) => u.input.name)).toEqual(["notes.txt"])
  })

  it("falls back to the control file that names the logs when the logs do not print it", async () => {
    const plan = await planGcSets([
      input("GC_FID.LOG", logText([legacyFidLine("r_FID01")])),
      input("GC_TCD.LOG", logText([legacyFidLine("r_TCD01")])),
      input("other.CON", conText("other_FID.LOG", "other_TCD.LOG")),
      input("mine.CON", conText("GC_FID.LOG", "GC_TCD.LOG")),
      input("r_FID01.ASC"),
      input("r_TCD01.ASC"),
    ])
    expect(plan.sets).toHaveLength(1)
    expect(names(plan.sets[0].controlFiles)).toEqual(["mine.CON"])
    expect(plan.sets[0].warnings).toEqual([])
    expect(plan.unmatched.map((u) => u.input.name)).toEqual(["other.CON"])
  })

  it("reports a referenced control file that is not in the folder", async () => {
    const plan = await planGcSets([
      input("a_FID.LOG", logText([fidLine("a_FID01")])),
      input("a_TCD.LOG", logText([tcdLine("a_TCD01")])),
    ])
    expect(plan.sets[0].controlFiles).toEqual([])
    expect(plan.sets[0].missingControlFiles).toEqual(["20260924_ControlFile_Tobi.CON"])
    expect(plan.sets[0].warnings).toEqual([
      "control file not found: C:\\GC\\Data\\SRI_GC\\20260924_ControlFile_Tobi.CON"
        + " (select a folder that contains it)",
      "2 of 2 chromatogram (.ASC) files are missing",
    ])
  })

  it("orders several sets by name and lets them share one control file", async () => {
    const plan = await planGcSets([
      input("run10_FID.LOG", logText([fidLine("r10_FID01")])),
      input("run10_TCD.LOG", logText([tcdLine("r10_TCD01")])),
      input("run9_FID.LOG", logText([fidLine("r9_FID01")])),
      input("run9_TCD.LOG", logText([tcdLine("r9_TCD01")])),
      input("20260924_ControlFile_Tobi.CON", conText("x", "y")),
    ])
    expect(plan.sets.map((s) => s.datasetName)).toEqual(["run9", "run10"])
    for (const set of plan.sets) expect(names(set.controlFiles)).toEqual(["20260924_ControlFile_Tobi.CON"])
    expect(plan.unmatched).toEqual([])
  })

  it("does not form a set from an unpaired log or a log without a detector token", async () => {
    const plan = await planGcSets([
      input("lonely_FID.LOG", logText([fidLine("l_FID01")])),
      input("results.LOG", logText([fidLine("x_FID01")])),
    ])
    expect(plan.sets).toEqual([])
    expect(plan.unmatched.map((u) => [u.input.name, u.reason])).toEqual([
      ["results.LOG", "log name has no FID or TCD detector token"],
      ["lonely_FID.LOG", "no matching TCD log"],
    ])
  })

  it("prefers the file next to the logs when a name occurs in several folders", async () => {
    const plan = await planGcSets([
      input("a/s_FID.LOG", logText([fidLine("s_FID01")])),
      input("a/s_TCD.LOG", logText([tcdLine("s_TCD01")])),
      input("a/s_FID01.ASC"),
      input("b/s_FID01.ASC"),
    ])
    expect(plan.sets[0].ascFiles.map((a) => a.relativePath)).toEqual(["a/s_FID01.ASC"])
    expect(plan.sets[0].missingAsc).toEqual(["s_TCD01.ASC"])
    expect(plan.unmatched.map((u) => [u.input.relativePath, u.reason])).toEqual([
      ["b/s_FID01.ASC", "not referenced by any GC log pair"],
    ])
  })

  it("refuses two files with the same name in one folder", async () => {
    const plan = await planGcSets([
      input("a/s_FID.LOG", logText([fidLine("s_FID01")])),
      input("a/s_TCD.LOG", logText([tcdLine("s_TCD01")])),
      input("a/s_FID01.ASC"),
      input("a/S_FID01.asc"),
    ])
    expect(plan.sets[0].ascFiles).toEqual([])
    expect(plan.unmatched.map((u) => u.reason)).toEqual([
      "2 files in one folder are named s_FID01.ASC",
      "2 files in one folder are named S_FID01.asc",
    ])
  })

  it("pairs logs named only FID/TCD per run folder and names each set after its folder", async () => {
    const plan = await planGcSets([
      input("gc/run_03/FID.log", logText([fidLine("r3_FID01")])),
      input("gc/run_03/TCD.log", logText([tcdLine("r3_TCD01")])),
      input("gc/run_03/r3_FID01.ASC"),
      input("gc/run_04/FID.log", logText([fidLine("r4_FID01")])),
      input("gc/run_04/TCD.log", logText([tcdLine("r4_TCD01")])),
      input("gc/20260924_ControlFile_Tobi.CON", conText("x", "y")),
    ])
    expect(plan.sets.map((s) => s.datasetName)).toEqual(["run_03", "run_04"])
    expect(plan.sets.map((s) => s.fidLog.relativePath)).toEqual(["gc/run_03/FID.log", "gc/run_04/FID.log"])
    expect(names(plan.sets[0].ascFiles)).toEqual(["r3_FID01.ASC"])
    // The one control file in the parent folder is found for both sets.
    for (const set of plan.sets) expect(names(set.controlFiles)).toEqual(["20260924_ControlFile_Tobi.CON"])
    expect(plan.unmatched).toEqual([])
  })

  it("names detector-only logs at the top of the selection GC and warns", async () => {
    const plan = await planGcSets([
      input("FID.LOG", logText([fidLine("t_FID01")])),
      input("TCD.LOG", logText([tcdLine("t_TCD01")])),
    ])
    expect(plan.sets[0].datasetName).toBe("GC")
    expect(plan.sets[0].warnings.some((w) => w.includes("named only by detector"))).toBe(true)
  })

  it("warns when a referenced control file exists only in several other folders", async () => {
    const plan = await planGcSets([
      input("a/s_FID.LOG", logText([fidLine("s_FID01")])),
      input("a/s_TCD.LOG", logText([tcdLine("s_TCD01")])),
      input("b/20260924_ControlFile_Tobi.CON", conText("x", "y")),
      input("c/20260924_ControlFile_Tobi.CON", conText("x", "y")),
    ])
    expect(plan.sets[0].controlFiles).toEqual([])
    expect(plan.sets[0].warnings[0]).toContain("several folders contain 20260924_ControlFile_Tobi.CON")
  })

  it("picks the control file whose folder matches the path saved in the logs", async () => {
    const plan = await planGcSets([
      input("data/a/s_FID.LOG", logText([fidLine("s_FID01")])),
      input("data/a/s_TCD.LOG", logText([tcdLine("s_TCD01")])),
      input("data/old/20260924_ControlFile_Tobi.CON", conText("x", "y")),
      input("data/SRI_GC/20260924_ControlFile_Tobi.CON", conText("x", "y")),
    ])
    expect(plan.sets[0].controlFiles.map((c) => c.relativePath)).toEqual(["data/SRI_GC/20260924_ControlFile_Tobi.CON"])
    expect(plan.sets[0].missingControlFiles).toEqual([])
  })

  it("warns about two sets with the same name", async () => {
    const plan = await planGcSets([
      input("x/run/FID.log", logText([fidLine("a_FID01")])),
      input("x/run/TCD.log", logText([tcdLine("a_TCD01")])),
      input("y/run/FID.log", logText([fidLine("b_FID01")])),
      input("y/run/TCD.log", logText([tcdLine("b_TCD01")])),
    ])
    expect(plan.sets.map((s) => s.datasetName)).toEqual(["run", "run"])
    for (const set of plan.sets) {
      expect(set.warnings).toContain("another set in this selection is also named run; rename one in the preview")
    }
  })
})

describe("parseGcControlPort", () => {
  it("reads the channel 1 port, tolerating spacing, case and line endings", () => {
    expect(parseGcControlPort("<CHANNEL 2 PORT>=1111\r\n<CHANNEL 1 PORT>=5457\r\n")).toBe("5457")
    expect(parseGcControlPort("  <channel  1  port> = 5865 \n")).toBe("5865")
  })

  it("is empty when the control file has no channel 1 port", () => {
    expect(parseGcControlPort("<CHANNEL 2 PORT>=1111\n<CHANNEL 1 POSTRUN LOG FILENAME>=a.log")).toBe("")
    expect(parseGcControlPort("")).toBe("")
  })
})
