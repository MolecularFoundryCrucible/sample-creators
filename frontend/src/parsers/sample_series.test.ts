import { describe, expect, it } from "vitest"

import { sampleSeries } from "./sample_series"

describe("sampleSeries", () => {
  it("counts up the last number and keeps its padding", () => {
    expect(sampleSeries("TF00235", 3)).toEqual(["TF00236", "TF00237", "TF00238"])
    expect(sampleSeries("A099", 2)).toEqual(["A100", "A101"])
    expect(sampleSeries("9", 2)).toEqual(["10", "11"])
  })

  it("uses the last number and keeps the text around it", () => {
    expect(sampleSeries("2026_batch3_film-07a", 2)).toEqual(["2026_batch3_film-08a", "2026_batch3_film-09a"])
    expect(sampleSeries("LMTO film 1114-1", 1)).toEqual(["LMTO film 1114-2"])
  })

  it("handles long numbers and names without digits", () => {
    expect(sampleSeries("S99999999999999999999", 1)).toEqual(["S100000000000000000000"])
    expect(sampleSeries("reference", 3)).toEqual([])
    expect(sampleSeries("TF1", 0)).toEqual([])
  })
})
