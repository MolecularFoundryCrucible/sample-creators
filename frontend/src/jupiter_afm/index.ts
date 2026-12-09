// Browser helpers for the Jupiter AFM page (static/js/jupiter_afm.js reads window.JupiterAfm).
import { computeBlobSha256 } from "../parsers/sha256"
import { readIbwSummary } from "../parsers/asylum_ibw"
import { listFilesWithExtension } from "../parsers/folder_files"

const bundle = { listFilesWithExtension, readIbwSummary, computeBlobSha256 }

declare global {
  interface Window {
    JupiterAfm?: typeof bundle
  }
}

if (typeof window !== "undefined") {
  window.JupiterAfm = bundle
}

export default bundle
