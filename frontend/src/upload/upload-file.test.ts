import { crc32, sha256 } from "hash-wasm"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("./api", () => ({
  uploadsApi: {
    initiate: vi.fn(),
    initiateReplace: vi.fn(),
    sign: vi.fn(),
    status: vi.fn(),
    complete: vi.fn(),
    abort: vi.fn(),
    ingest: vi.fn(),
  },
}))

import { uploadsApi } from "./api"
import { HubApiClientError } from "./result"
import { uploadDatasetFile } from "./upload-file"
import type { PutPart } from "./upload-file"
import { uploadFiles } from "./index"

const api = vi.mocked(uploadsApi)
const DATASET = "0tqn3vn2xhrbs00069f98s8s94"
const RECORD = { mfid: "0tqn3vrnb5zc9000td6rzcetr4", filename: "a.txt" }

function base64Crc32c(hex: string) {
  const bytes = hex.match(/../g)!.map((h) => parseInt(h, 16))
  return btoa(String.fromCharCode(...bytes))
}

function happySession(partSize: number) {
  api.initiate.mockResolvedValue({ state: "uploading", upload_id: "up-1", part_size: partSize })
  api.status.mockResolvedValue({ state: "uploading", acknowledged_part_numbers: [] })
  api.sign.mockImplementation(async ({ parts }) => ({
    parts: parts.map((p) => ({ part_number: p.part_number, url: `https://storage.example/${p.part_number}`, headers: { "x-goog-hash": `crc32c=${p.crc32c}` } })),
  }))
  api.complete.mockResolvedValue(RECORD)
  api.abort.mockResolvedValue({ ok: true })
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe("uploadDatasetFile", () => {
  it("returns the existing file when the API deduplicates", async () => {
    api.initiate.mockResolvedValue({ state: "completed", file: RECORD })
    const result = await uploadDatasetFile({ datasetMfid: DATASET, file: new Blob(["hello"]), filename: "a.txt" })
    expect(result).toEqual(RECORD)
    expect(api.sign).not.toHaveBeenCalled()
  })

  it("replaces an existing file through the replace initiation, then uploads normally", async () => {
    happySession(4)
    api.initiateReplace.mockResolvedValue({ state: "uploading", upload_id: "up-r", part_size: 4 })
    const putPart: PutPart = async () => undefined
    const result = await uploadDatasetFile({
      datasetMfid: DATASET,
      file: new Blob(["0123456789"]),
      filename: "a.LOG",
      putPart,
      resumeStorage: null,
      replace: { fileMfid: RECORD.mfid, etag: '"v1"' },
    })
    expect(result).toEqual(RECORD)
    expect(api.initiate).not.toHaveBeenCalled()
    expect(api.initiateReplace).toHaveBeenCalledWith(
      expect.objectContaining({ dataset_mfid: DATASET, file_mfid: RECORD.mfid, etag: '"v1"', size: 10 }),
      expect.anything()
    )
    expect(api.complete).toHaveBeenCalledWith(expect.objectContaining({ dataset_mfid: DATASET, upload_id: "up-r" }), expect.anything())
  })

  it("uploads every part and completes with whole-file checksums", async () => {
    happySession(4)
    const content = "0123456789"
    const puts: { partNumber: number; text: string; headers: Record<string, string> }[] = []
    const putPart: PutPart = async ({ body, partNumber, headers }) => {
      puts.push({ partNumber, text: await body.text(), headers: { ...headers } })
    }

    const result = await uploadDatasetFile({ datasetMfid: DATASET, file: new Blob([content]), filename: "a.txt", putPart })

    expect(result).toEqual(RECORD)
    expect(puts.map((p) => [p.partNumber, p.text]).sort()).toEqual([[1, "0123"], [2, "4567"], [3, "89"]])
    expect(puts[0].headers["x-goog-hash"]).toMatch(/^crc32c=/)
    expect(api.complete).toHaveBeenCalledWith(
      {
        dataset_mfid: DATASET,
        upload_id: "up-1",
        sha256_hash: await sha256(content),
        crc32c: base64Crc32c(await crc32(content, 0x82f63b78)),
      },
      expect.anything()
    )
    expect(api.abort).not.toHaveBeenCalled()
  })

  it("aborts the session when a part keeps failing", async () => {
    happySession(4)
    const putPart: PutPart = async () => {
      throw Object.assign(new Error("boom"), { retryAfterSeconds: 0 })
    }
    await expect(
      uploadDatasetFile({ datasetMfid: DATASET, file: new Blob(["0123456789"]), filename: "a.txt", putPart })
    ).rejects.toThrow()
    expect(api.abort).toHaveBeenCalledWith({ dataset_mfid: DATASET, upload_id: "up-1" })
    expect(api.complete).not.toHaveBeenCalled()
  })

  it("retries completion on a retryable error", async () => {
    happySession(1024)
    api.complete
      .mockRejectedValueOnce(new HubApiClientError({ message: "busy", retryable: true, retryAfterSeconds: 0 }))
      .mockResolvedValueOnce(RECORD)
    const result = await uploadDatasetFile({ datasetMfid: DATASET, file: new Blob(["abc"]), filename: "a.txt", putPart: async () => {} })
    expect(result).toEqual(RECORD)
    expect(api.complete).toHaveBeenCalledTimes(2)
  })

  it("rejects bad file names before contacting the server", async () => {
    await expect(uploadDatasetFile({ datasetMfid: DATASET, file: new Blob(["x"]), filename: "../x" })).rejects.toThrow(
      /dot path segments/
    )
    expect(api.initiate).not.toHaveBeenCalled()
  })

  it("resumes interrupted upload from acknowledged parts after offline crash", async () => {
    const memory = new Map<string, string>()
    const resumeStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => {
        memory.set(k, v)
      },
      removeItem: (k) => {
        memory.delete(k)
      },
    }

    const content = "0123456789"
    const storageKey = `crucible_upload_idem:${DATASET}:a.txt:${content.length}`

    happySession(4)
    api.abort.mockRejectedValueOnce(new Error("network offline"))
    const run1Puts: number[] = []
    const run1Put: PutPart = async ({ partNumber }) => {
      run1Puts.push(partNumber)
      if (partNumber === 3) {
        throw Object.assign(new Error("socket hang up"), { retryAfterSeconds: 0 })
      }
    }

    await expect(
      uploadDatasetFile({
        datasetMfid: DATASET,
        file: new Blob([content]),
        filename: "a.txt",
        putPart: run1Put,
        resumeStorage,
      })
    ).rejects.toThrow(/Part 3 could not be transferred/)

    const savedIdemKey = memory.get(storageKey)
    expect(savedIdemKey).toBeTruthy()

    api.initiate.mockResolvedValueOnce({ state: "uploading", upload_id: "up-1", part_size: 4 })
    api.status.mockResolvedValueOnce({ state: "uploading", acknowledged_part_numbers: [1, 2] })
    const run2Puts: number[] = []
    const progressList: { phase: string; preparedBytes: number; uploadedBytes: number }[] = []
    const run2Put: PutPart = async ({ partNumber }) => {
      run2Puts.push(partNumber)
    }

    const result = await uploadDatasetFile({
      datasetMfid: DATASET,
      file: new Blob([content]),
      filename: "a.txt",
      putPart: run2Put,
      resumeStorage,
      onProgress: (p) => progressList.push({ ...p }),
    })

    expect(result).toEqual(RECORD)
    expect(api.initiate).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotency_key: savedIdemKey }),
      expect.anything()
    )
    expect(run2Puts).toEqual([3])
    expect(api.complete).toHaveBeenCalledWith(
      {
        dataset_mfid: DATASET,
        upload_id: "up-1",
        sha256_hash: await sha256(content),
        crc32c: base64Crc32c(await crc32(content, 0x82f63b78)),
      },
      expect.anything()
    )
    expect(progressList.some((p) => p.uploadedBytes === 8)).toBe(true)
    expect(progressList[progressList.length - 1].uploadedBytes).toBe(10)
    expect(memory.get(storageKey)).toBeUndefined()
  })

  it("clears stored key when abort succeeds on online failure", async () => {
    const memory = new Map<string, string>()
    const resumeStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => {
        memory.set(k, v)
      },
      removeItem: (k) => {
        memory.delete(k)
      },
    }

    happySession(4)
    api.abort.mockResolvedValueOnce({ ok: true })
    const storageKey = `crucible_upload_idem:${DATASET}:a.txt:10`

    const failingPut: PutPart = async () => {
      throw Object.assign(new Error("fail"), { retryAfterSeconds: 0 })
    }

    await expect(
      uploadDatasetFile({
        datasetMfid: DATASET,
        file: new Blob(["0123456789"]),
        filename: "a.txt",
        putPart: failingPut,
        resumeStorage,
      })
    ).rejects.toThrow(/Part 1 could not be transferred/)

    expect(api.abort).toHaveBeenCalledWith({ dataset_mfid: DATASET, upload_id: "up-1" })
    expect(memory.get(storageKey)).toBeUndefined()

    // Run 2 gets a fresh key
    happySession(4)
    await uploadDatasetFile({
      datasetMfid: DATASET,
      file: new Blob(["0123456789"]),
      filename: "a.txt",
      putPart: async () => {},
      resumeStorage,
    })
    const key1 = api.initiate.mock.calls[0][0].idempotency_key
    const key2 = api.initiate.mock.calls[1][0].idempotency_key
    expect(key1).not.toBe(key2)
  })

  it("rotates to a new idempotency_key when stored session is aborted", async () => {
    const memory = new Map<string, string>()
    const resumeStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => {
        memory.set(k, v)
      },
      removeItem: (k) => {
        memory.delete(k)
      },
    }

    const storageKey = `crucible_upload_idem:${DATASET}:a.txt:10`
    memory.set(storageKey, "stale-aborted-key-12345")

    happySession(4)
    api.initiate.mockReset()
    api.initiate
      .mockResolvedValueOnce({ state: "aborted", upload_id: "old-up" })
      .mockResolvedValueOnce({ state: "uploading", upload_id: "new-up", part_size: 4 })

    const result = await uploadDatasetFile({
      datasetMfid: DATASET,
      file: new Blob(["0123456789"]),
      filename: "a.txt",
      putPart: async () => {},
      resumeStorage,
    })

    expect(result).toEqual(RECORD)
    expect(api.initiate).toHaveBeenCalledTimes(2)
    expect(api.initiate.mock.calls[0][0].idempotency_key).toBe("stale-aborted-key-12345")
    expect(api.initiate.mock.calls[1][0].idempotency_key).not.toBe("stale-aborted-key-12345")
    expect(memory.get(storageKey)).toBeUndefined()
  })

  it("clears stored key on non-retryable 409 initiate error", async () => {
    const memory = new Map<string, string>()
    const resumeStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => {
        memory.set(k, v)
      },
      removeItem: (k) => {
        memory.delete(k)
      },
    }

    const storageKey = `crucible_upload_idem:${DATASET}:a.txt:10`
    memory.set(storageKey, "stale-key-12345")

    api.initiate.mockRejectedValueOnce(
      new HubApiClientError({
        message: "Filename is reserved by another upload",
        status: 409,
        retryable: false,
      })
    )

    await expect(
      uploadDatasetFile({
        datasetMfid: DATASET,
        file: new Blob(["0123456789"]),
        filename: "a.txt",
        putPart: async () => {},
        resumeStorage,
      })
    ).rejects.toThrow("Filename is reserved by another upload")

    expect(memory.get(storageKey)).toBeUndefined()
  })
})

describe("uploadFiles", () => {
  it("uploads at most two files at once and requests ingestion once per file", async () => {
    let active = 0
    let maxActive = 0
    api.initiate.mockImplementation(async ({ filename }) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return { state: "completed", file: { mfid: `mfid-${filename}`, filename } }
    })
    api.ingest.mockRejectedValueOnce(new Error("ingestion is off"))

    const files = ["a.tif", "b.tif", "c.png"].map((name) => new File(["data"], name))
    const results = await uploadFiles({
      datasetMfid: DATASET,
      files,
      ingestion: (file) => (file.name.endsWith(".tif") ? { requested: true, ingestionClass: "FeiSemTifIngestor" } : { requested: false }),
    })

    expect(maxActive).toBe(2)
    expect(results.every((r) => r.ok)).toBe(true)
    expect(api.ingest).toHaveBeenCalledTimes(3)
    expect(api.ingest).toHaveBeenCalledWith({ dataset_mfid: DATASET, file_mfid: "mfid-a.tif", requested: true, ingestion_class: "FeiSemTifIngestor" })
    expect(api.ingest).toHaveBeenCalledWith({ dataset_mfid: DATASET, file_mfid: "mfid-c.png", requested: false })
    expect(results.filter((r) => r.ok && r.ingestionError)).toHaveLength(1)
  })
})
