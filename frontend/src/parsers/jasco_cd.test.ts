import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

import { groupCdFiles, JWS2TXT_HEADER, looksLikeJws, looksLikeJws2txtExport } from "./jasco_cd"

const f = (path: string, content: BlobPart = "x") =>
  Object.assign(new File([content], path.split("/").pop()!), { webkitRelativePath: path })

describe("groupCdFiles", () => {
  it("pairs front and back per folder, with their exports", () => {
    const { rows, strayTxt, ignored } = groupCdFiles([
      f("AC/CD/front-2.jws"), f("AC/CD/back-2.jws"), f("AC/CD/front-2.txt"),
      f("AC/CD/front-10.jws"), f("AC/CD/back-10.jws"), f("AC/CD/back-10.txt"), f("AC/CD/front-10.txt"),
      f("AC/CD-washed/front-2.jws"), f("AC/CD-washed/back-2.jws"),
      f("AC/CD/front-3.jws"),
      f("AC/CD/back-7.txt"), f("AC/notes.docx"),
    ])
    expect(rows.map((r) => r.label)).toEqual(["AC/CD/#2", "AC/CD/#3", "AC/CD/#10", "AC/CD-washed/#2"])
    expect(rows.map((r) => r.pairLabel)).toEqual(["CD_2", "CD_3", "CD_10", "CD-washed_2"])
    const [two, three, ten, washed] = rows
    expect(Object.keys(two.jws).sort()).toEqual(["back", "front"])
    expect(Object.keys(two.txt)).toEqual(["front"])
    expect(Object.keys(ten.txt).sort()).toEqual(["back", "front"])
    expect(Object.keys(three.jws)).toEqual(["front"])
    expect(washed.txt).toEqual({})
    expect(strayTxt).toEqual(["AC/CD/back-7.txt"])
    expect(ignored).toEqual(["AC/notes.docx"])
  })

  it("keeps a .jws outside the front/back naming as a row of its own", () => {
    const { rows } = groupCdFiles([f("run/sample A.jws"), f("run/sample A.txt"), f("run/front-1.jws")])
    expect(rows.map((r) => [r.label, r.pairLabel, r.unpaired])).toEqual([
      ["run/#1", "run_1", false],
      ["run/sample A.jws", "sample A", true],
    ])
    expect(rows[1].txt.front?.relativePath).toBe("run/sample A.txt")
  })

  it("ignores a second file for the same side", () => {
    const { rows, ignored } = groupCdFiles([f("CD/front-1.jws"), f("CD/front-01.jws"), f("CD/back-1.jws")])
    expect(rows).toHaveLength(1)
    expect(rows[0].jws.front?.relativePath).toBe("CD/front-1.jws")
    expect(ignored).toEqual(["CD/front-01.jws"])
  })

  it("matches exports case-insensitively", () => {
    const { rows, strayTxt } = groupCdFiles([f("CD/Front-4.JWS"), f("CD/front-4.TXT")])
    expect(rows[0].txt.front).toBeDefined()
    expect(strayTxt).toEqual([])
  })
})

describe("file checks", () => {
  it("recognises OLE2 files and jws2txt exports", async () => {
    expect(await looksLikeJws(new Blob([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0])]))).toBe(true)
    expect(await looksLikeJws(new Blob(["not ole"]))).toBe(false)
    expect(await looksLikeJws2txtExport(new Blob([`front\r\n""\r\n${JWS2TXT_HEADER}\r\n550.0\t1\t2\t3\r\n`]))).toBe(true)
    expect(await looksLikeJws2txtExport(new Blob(["a\nb\nWAVELENGTH\tCD\n"]))).toBe(false)
  })
})

// Real instrument files are kept out of Git; run against them when they are checked out locally.
const REAL_DIR = join(__dirname, "../../../tests/Bio_CD_Testfiles/Bio_CD_Testfiles")
describe.skipIf(!existsSync(REAL_DIR))("real Bio CD files", () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })

  it("groups AC-pre1 into 26 + 26 complete pairs and flags the txt-only set", async () => {
    const files = walk(REAL_DIR).filter((p) => !p.endsWith(":Zone.Identifier"))
      .map((p) => f(relative(REAL_DIR, p).split("\\").join("/"), readFileSync(p)))
    const { rows, strayTxt } = groupCdFiles(files)
    const ac = rows.filter((r) => r.folder.startsWith("AC-pre1/"))
    expect(ac).toHaveLength(52)
    expect(ac.every((r) => r.jws.front && r.jws.back && r.txt.front && r.txt.back)).toBe(true)
    expect(strayTxt.filter((p) => p.startsWith("data/Yeon-Woo-1/CD/"))).toHaveLength(116)
    expect(await looksLikeJws(ac[0].jws.front!.file)).toBe(true)
    expect(await looksLikeJws2txtExport(ac[0].txt.back!.file)).toBe(true)
  })
})
