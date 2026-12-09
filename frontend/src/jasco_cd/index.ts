// Browser helpers for the Jasco CD page (static/js/jasco_cd.js reads window.JascoCd).
import { computeBlobSha256 } from "../parsers/sha256"
import { groupCdFiles, looksLikeJws, looksLikeJws2txtExport } from "../parsers/jasco_cd"

const bundle = { groupCdFiles, looksLikeJws, looksLikeJws2txtExport, computeBlobSha256 }

declare global {
  interface Window {
    JascoCd?: typeof bundle
  }
}

if (typeof window !== "undefined") {
  window.JascoCd = bundle
}

export default bundle
