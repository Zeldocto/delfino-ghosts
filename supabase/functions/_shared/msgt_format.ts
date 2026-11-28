/**
 * Container checks for Moonshine's portable MSGT export.
 * This verifies storage and provenance metadata. Replay determinism is checked by Moonshine.
 */
export const MSGT_VALIDATOR_ID = 'delfino-mstr-validator/1'
export const MSGT_VERSION = 3
const TRACE_MAGIC = 0x4d535452
const COMPLETE_MAGIC = 0x444f4e45
const PROVENANCE_TAG = 0x50525631
const TIMING_TAG = 0x4d535431
const HEADER_SIZE = 64
const ENTRY_SIZE = 32
const CHUNK_SIZE = 0x80000
const BLOCK_SIZE = 0x4000
const MAX_RAW_SIZE = 0x7f000000
const STANDALONE_CAPS = 1 | 2 | (1 << 10) | (1 << 16) | (1 << 17) | (1 << 18)
const REGIONS = { GMSJ: 'jp', GMSE: 'us', GMSP: 'pal' } as const

type Region = typeof REGIONS[keyof typeof REGIONS]

export class MsgtFormatError extends Error {
  readonly code: 'invalid_ghost' | 'unsupported_version'

  constructor(message: string, code: 'invalid_ghost' | 'unsupported_version' = 'invalid_ghost') {
    super(message)
    this.code = code
  }
}

export interface MsgtUploadInfo {
  gameId: keyof typeof REGIONS
  region: Region
  scene: number
  durationQf: number
  frames: number
  stages: number
  runFlags: number
  id: string
  checksum: string
}

function requireMsgt(value: unknown, message: string): asserts value {
  if (!value) throw new MsgtFormatError(message)
}

function words(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function checksum(bytes: Uint8Array): number {
  let hash = 2166136261
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619)
  return hash >>> 0
}

function validRunFlags(flags: number): boolean {
  return (flags & ~0x27) === 0 && (!(flags & 0x20) || (flags & 1) !== 0) &&
    (!(flags & 6) || (flags & 0x21) === 0x21)
}

function unzipLz4(input: Uint8Array, output: Uint8Array): void {
  let read = 0
  let written = 0
  function count(n: number): number {
    if (n === 15) {
      let extension: number
      do {
        requireMsgt(read < input.length, 'Truncated LZ4 length')
        extension = input[read++]
        n += extension
        requireMsgt(n <= output.length, 'LZ4 length exceeds the block')
      } while (extension === 255)
    }
    return n
  }
  while (read < input.length) {
    const token = input[read++]
    const literal = count(token >> 4)
    requireMsgt(literal <= input.length - read && literal <= output.length - written, 'Invalid LZ4 literal')
    output.set(input.subarray(read, read + literal), written)
    read += literal
    written += literal
    if (read === input.length) break
    requireMsgt(input.length - read >= 2, 'Truncated LZ4 offset')
    const distance = input[read++] | (input[read++] << 8)
    const match = count(token & 15) + 4
    requireMsgt(distance > 0 && distance <= written && match <= output.length - written, 'Invalid LZ4 match')
    for (let i = 0; i < match; i++, written++) output[written] = output[written - distance]
  }
  requireMsgt(written === output.length, 'LZ4 output size differs')
}

export function isMsgt(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && words(bytes).getUint32(0) === TRACE_MAGIC
}

export function validateMsgt(bytes: Uint8Array): MsgtUploadInfo {
  requireMsgt(isMsgt(bytes) && bytes.length >= HEADER_SIZE + 2 * ENTRY_SIZE, 'Truncated MSGT')
  const header = words(bytes)
  if (header.getUint32(4) !== MSGT_VERSION) {
    throw new MsgtFormatError('Expected portable MSGT version 3', 'unsupported_version')
  }
  const footer = bytes.length - ENTRY_SIZE
  const gameId = String.fromCharCode(...bytes.subarray(12, 16)) as keyof typeof REGIONS
  const region = REGIONS[gameId]
  const nonce = header.getUint32(16)
  const run = header.getUint32(20)
  const scene = header.getUint32(24)
  const caps = header.getUint32(28)
  const runFlags = header.getUint32(36)
  requireMsgt(header.getUint32(8) === HEADER_SIZE && region && nonce &&
    run > 0x40000000 && run < 0x80000000 && scene <= 0x3c09 && (scene & 255) <= 9 &&
    (caps & ~0xffffff) === 0 && (caps & STANDALONE_CAPS) === STANDALONE_CAPS &&
    header.getUint32(32) === CHUNK_SIZE && validRunFlags(runFlags) &&
    header.getUint32(40) === PROVENANCE_TAG && !bytes.subarray(44, 60).some(Boolean) &&
    checksum(bytes.subarray(0, 60)) === header.getUint32(60), 'Invalid or non-portable MSGT header')

  const chunks = header.getUint32(footer + 8)
  const durationQf = header.getUint32(footer + 24)
  requireMsgt(header.getUint32(footer) === COMPLETE_MAGIC && header.getUint32(footer + 4) === run &&
    chunks > 0 && chunks <= (footer - HEADER_SIZE) / ENTRY_SIZE &&
    header.getUint32(footer + 12) === footer && header.getUint32(footer + 16) === caps &&
    header.getUint32(footer + 20) === TIMING_TAG && durationQf > 0 && durationQf <= 0x7fffffff &&
    header.getUint32(footer + 28) === 0, 'MSGT must have a complete, timed footer')

  const scratch = new Uint8Array(CHUNK_SIZE)
  let pointer = HEADER_SIZE
  let inflated = 0
  let frame = 0
  let tick = 0
  let stages = 0
  let sawFrame = false
  let hasSettings = false
  let provenance = 0
  let provenanceFrame = -1
  let requiredFrame = -1
  let requireProvenance = false
  const sourceGame = header.getUint32(12)

  for (let sequence = 1; sequence <= chunks; sequence++) {
    requireMsgt(pointer + ENTRY_SIZE <= footer, 'Truncated MSGT chunk header')
    const rawBytes = header.getUint32(pointer + 8)
    const digest = header.getUint32(pointer + 12)
    const first = header.getUint32(pointer + 16)
    const last = header.getUint32(pointer + 20)
    const codec = header.getUint32(pointer + 24)
    const blockSize = header.getUint32(pointer + 28)
    requireMsgt(header.getUint32(pointer) === run && header.getUint32(pointer + 4) === sequence &&
      rawBytes > 0 && rawBytes <= CHUNK_SIZE && first >= frame && first <= last &&
      rawBytes <= MAX_RAW_SIZE - inflated, 'Invalid MSGT chunk header')
    pointer += ENTRY_SIZE
    inflated += rawBytes
    let chunk: Uint8Array
    if (codec === 0) {
      requireMsgt(blockSize === 0 && rawBytes <= footer - pointer, 'Truncated MSGT chunk')
      chunk = bytes.subarray(pointer, pointer + rawBytes)
      pointer += rawBytes
    } else {
      requireMsgt(codec === 1 && blockSize === BLOCK_SIZE, 'Unsupported MSGT compression')
      chunk = scratch.subarray(0, rawBytes)
      for (let offset = 0; offset < rawBytes;) {
        requireMsgt(pointer + 8 <= footer, 'Truncated MSGT block header')
        const raw = header.getUint32(pointer)
        const encoded = header.getUint32(pointer + 4)
        const compressed = (encoded >>> 31) === 1
        const size = encoded & 0x7fffffff
        pointer += 8
        requireMsgt(raw > 0 && raw <= Math.min(BLOCK_SIZE, rawBytes - offset) && size > 0 &&
          size <= footer - pointer && (compressed ? size < raw : size === raw), 'Invalid MSGT block extent')
        const input = bytes.subarray(pointer, pointer + size)
        const output = chunk.subarray(offset, offset + raw)
        if (compressed) unzipLz4(input, output)
        else output.set(input)
        offset += raw
        pointer += size
      }
    }
    requireMsgt(checksum(chunk) === digest, 'MSGT chunk checksum differs')
    const record = words(chunk)
    let recordFirst = -1
    for (let offset = 0; offset < chunk.length;) {
      requireMsgt(chunk.length - offset >= 12, 'Truncated MSGT record header')
      const kind = record.getUint16(offset)
      const size = record.getUint16(offset + 2)
      const nextFrame = record.getUint32(offset + 4)
      const nextTick = record.getUint32(offset + 8)
      offset += 12
      requireMsgt(kind > 0 && nextFrame >= frame && nextTick >= tick && size <= chunk.length - offset,
        'Invalid MSGT record order or extent')
      if (recordFirst === -1) recordFirst = nextFrame
      if (kind === 1) {
        requireMsgt(size === 64, 'Invalid MSGT settings record size')
        hasSettings = true
      } else if (kind === 2) {
        requireMsgt(size === 32 && stages > 0 && hasSettings, 'MSGT has no initial stage or settings')
        if (requiredFrame !== -1) requireMsgt(provenanceFrame === requiredFrame, 'MSGT frame is missing provenance')
        if (requireProvenance) requiredFrame = nextFrame
        else requiredFrame = -1
        sawFrame = true
      } else if (kind === 22) {
        const phase = (caps & (1 << 23)) !== 0
        const schema = size === 968 ? 3 : phase ? 2 : 1
        requireMsgt((phase ? size === 964 || size === 968 : size === 960) &&
          record.getUint32(offset) === schema && record.getUint32(offset + 4) === 7 &&
          (stages !== 0 || record.getUint32(offset + 8) === scene) &&
          record.getUint32(offset + 28) && record.getUint32(offset + 32) === 896 &&
          record.getUint32(offset + 48) === sourceGame, 'Invalid initial MSGT stage')
        requireProvenance = size === 968 && (record.getUint32(offset + 964) & 2) !== 0
        stages++
      } else if (kind === 27) {
        requireMsgt(size === 48 && record.getUint32(offset) === 1 &&
          record.getUint32(offset + 4) === 0x23, 'Invalid MSGT continuation')
        provenance |= 0x23
      } else if (kind === 28) {
        requireMsgt(size === 8 && record.getUint32(offset) === 1, 'Invalid MSGT provenance')
        const flags = record.getUint32(offset + 4)
        requireMsgt(validRunFlags(flags) && (provenance & ~flags) === 0, 'Invalid or decreasing MSGT provenance')
        provenance = flags
        provenanceFrame = nextFrame
      }
      frame = nextFrame
      tick = nextTick
      offset += size
    }
    requireMsgt(recordFirst === first && frame === last, 'MSGT chunk frame range differs')
  }
  requireMsgt(pointer === footer && sawFrame && frame > 0 && (provenance & ~runFlags) === 0 &&
    (requiredFrame === -1 || provenanceFrame === requiredFrame) &&
    (provenanceFrame === -1 || (provenance & 32) === (runFlags & 32)), 'MSGT body and footer disagree')
  const hex = (n: number) => n.toString(16).padStart(8, '0')
  return { gameId, region, scene, durationQf, frames: frame, stages, runFlags,
    id: hex(nonce) + hex(run), checksum: hex(header.getUint32(60)).toUpperCase() }
}
