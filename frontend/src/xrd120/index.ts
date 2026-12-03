// Browser helpers for the B30 XRD-120 page (static/js/b30_xrd120.js reads window.Xrd120).
import { computeBlobSha256 } from "../parsers/sha256"
import { listRasFiles, readRasSummary } from "../parsers/rigaku_ras"

const bundle = { listRasFiles, readRasSummary, computeBlobSha256 }

declare global {
  interface Window {
    Xrd120?: typeof bundle
  }
}

if (typeof window !== "undefined") {
  window.Xrd120 = bundle
}

export default bundle
