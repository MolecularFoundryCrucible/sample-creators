// Browser helpers for the Rigaku XRD upload pages (B30 XRD-120 .ras, Inorganic XRD .rasx);
// static/js/rigaku_xrd.js reads window.RigakuXrd.
import { computeBlobSha256 } from "../parsers/sha256"
import { listRasFiles, readRasSummary } from "../parsers/rigaku_ras"
import { pairRasxImages, readRasxSummary } from "../parsers/rigaku_rasx"

const bundle = { listRasFiles, readRasSummary, readRasxSummary, pairRasxImages, computeBlobSha256 }

declare global {
  interface Window {
    RigakuXrd?: typeof bundle
  }
}

if (typeof window !== "undefined") {
  window.RigakuXrd = bundle
}

export default bundle
