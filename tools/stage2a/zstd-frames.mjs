// Minimal zstd multi-frame reader for DSH session logs (test utility only).
// Node's zstd decompressor stops after the first frame; DSH session files can
// contain several concatenated frames, so we split frames by walking the
// documented frame/block layout and decompress each separately.
import fs from 'node:fs'
import zlib from 'node:zlib'

const MAGIC = 0xfd2fb528

function frameLength(buffer, offset) {
  if (buffer.readUInt32LE(offset) !== MAGIC) throw new Error('bad zstd magic at ' + offset)
  let cursor = offset + 4
  const descriptor = buffer[cursor]
  cursor += 1
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const checksum = (descriptor >> 2) & 1
  const dictFlag = descriptor & 3
  if (!singleSegment) cursor += 1 // window descriptor
  cursor += dictFlag === 3 ? 4 : dictFlag // dictionary id
  cursor += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  for (;;) {
    const header = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16)
    cursor += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    cursor += type === 1 ? 1 : size
    if (last) break
  }
  if (checksum) cursor += 4
  return cursor - offset
}

export function readSessionFile(file) {
  const buffer = fs.readFileSync(file)
  let cursor = 0
  const lines = []
  const frames = []
  while (cursor < buffer.length) {
    const length = frameLength(buffer, cursor)
    const frame = buffer.subarray(cursor, cursor + length)
    const decoded = zlib.zstdDecompressSync(frame).toString('utf8')
    frames.push({ offset: cursor, compressed: length, decodedBytes: decoded.length })
    lines.push(decoded)
    cursor += length
  }
  const text = lines.join('')
  return {
    file,
    compressedBytes: buffer.length,
    frames,
    events: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  }
}

if (process.argv[1] && process.argv[1].endsWith('zstd-frames.mjs')) {
  const result = readSessionFile(process.argv[2])
  console.log(JSON.stringify({ frames: result.frames, events: result.events.length }, null, 1))
  for (const event of result.events.slice(0, 6)) {
    console.log(JSON.stringify(event).slice(0, 400))
  }
}
