// Browser helpers shared by the folder uploaders (static/js/folder_rows.js reads window.FolderRows).
import { sampleSeries } from "../parsers/sample_series"

const bundle = { sampleSeries }

declare global {
  interface Window {
    FolderRows?: typeof bundle
  }
}

if (typeof window !== "undefined") {
  window.FolderRows = bundle
}

export default bundle
