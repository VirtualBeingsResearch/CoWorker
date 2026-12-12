/**
 * A tar archive of plain files, written and read one piece at a time.
 *
 * Only what a bundle is written with is read back: regular files with a
 * name short enough to be kept whole, and nothing else — no directories, no
 * links of any kind, no extension headers. An archive with any of those is
 * refused as it is read and before a byte of it is written anywhere, because
 * a link or an extension header is how an archive says that a file is
 * somewhere other than where it appears to be.
 *
 * Nothing here says where a file goes. The archive gives a name; whether the
 * name is one a bundle may have is for the bundle to say (`bundle.ts`).
 */
import { BundleFault } from './records.js'

const BLOCK = 512
const EMPTY = new Uint8Array(BLOCK)
const REGULAR = ['0'.charCodeAt(0), 0]
/** An archive is padded to whole records of this many bytes. */
const RECORD = 10 * 1024

/** Reads a name as the text it is, and refuses one that is not text. */
const TEXT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** How much of a file is held at once while it is read. */
const PIECE = 64 * 1024

/** A file as it is written into an archive: its name, how long it is, and its bytes as they come. */
export interface TarFile {
  path: string
  size: number
  chunks: AsyncIterable<Uint8Array>
}

const octal = (block: Buffer, at: number, length: number, value: number): void => {
  const text = value.toString(8).padStart(length - 1, '0')
  if (text.length > length - 1) throw new RangeError('A number too large for the archive')
  block.write(`${text}\0`, at, 'ascii')
}

/** The header of one regular file. Its time is always the epoch, so the same files give the same archive. */
function headerOf(path: string, size: number): Uint8Array {
  const name = Buffer.from(path, 'utf8')
  // A name that needs the prefix field is one this archive was not written with.
  if (name.length === 0 || name.length > 100 || name.includes(0))
    throw new TypeError('Not a name an archive keeps whole')
  const block = Buffer.alloc(BLOCK)
  name.copy(block, 0)
  octal(block, 100, 8, 0o644)
  octal(block, 108, 8, 0)
  octal(block, 116, 8, 0)
  octal(block, 124, 12, size)
  octal(block, 136, 12, 0)
  block[156] = REGULAR[0]!
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  // The checksum is of the whole block as if the checksum itself were eight spaces.
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return new Uint8Array(block.buffer, block.byteOffset, block.byteLength)
}

/**
 * The archive of the files, as bytes that come one piece at a time. Each
 * file is read once, while it is being written, and none is kept.
 */
export async function* tarOf(
  files: AsyncIterable<TarFile> | Iterable<TarFile>,
): AsyncGenerator<Uint8Array> {
  for await (const file of files) {
    yield headerOf(file.path, file.size)
    let written = 0
    for await (const chunk of file.chunks) {
      written += chunk.byteLength
      if (written > file.size) throw new RangeError('More bytes than the file was said to have')
      yield chunk
    }
    if (written !== file.size) throw new RangeError('Fewer bytes than the file was said to have')
    const padding = (BLOCK - (file.size % BLOCK)) % BLOCK
    if (padding) yield EMPTY.subarray(0, padding)
  }
  // The end of an archive is two empty blocks.
  yield EMPTY
  yield EMPTY
}

/** A file of an archive as its header names it. */
export interface TarHead {
  path: string
  size: number
}

const isZero = (block: Uint8Array): boolean => block.every((byte) => byte === 0)

/** A number of the header, written in octal. A number written any other way is not one of ours. */
function numberAt(block: Buffer, at: number, length: number): number {
  if (block[at]! & 0x80) throw new BundleFault('archive_not_plain')
  const text = block.subarray(at, at + length).toString('ascii')
  const digits = text.replace(/\0.*$/s, '').trim()
  if (!/^[0-7]{1,}$/.test(digits)) throw new BundleFault('archive_not_plain')
  const value = Number.parseInt(digits, 8)
  if (!Number.isSafeInteger(value)) throw new BundleFault('archive_not_plain')
  return value
}

function headOf(block: Uint8Array): TarHead {
  const raw = Buffer.from(block.buffer, block.byteOffset, block.byteLength)
  // What the header says of itself must be what the header is.
  const said = numberAt(raw, 148, 8)
  let sum = 0
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : raw[at]!
  if (sum !== said) throw new BundleFault('archive_not_plain')
  if (raw.subarray(257, 262).toString('ascii') !== 'ustar')
    throw new BundleFault('archive_not_plain')
  if (!REGULAR.includes(raw[156]!)) throw new BundleFault('archive_link_or_directory')
  // A link name, whoever it is for, says this entry is not the file it appears to be.
  if (raw.subarray(157, 257).some((byte) => byte !== 0))
    throw new BundleFault('archive_link_or_directory')
  const nameAt = (from: number, to: number): string => {
    const bytes = raw.subarray(from, to)
    const end = bytes.indexOf(0)
    // Decoded strictly: a name that is not text is not read as some text that looks like it.
    try {
      return TEXT.decode(end === -1 ? bytes : bytes.subarray(0, end))
    } catch {
      throw new BundleFault('archive_not_plain')
    }
  }
  const prefix = nameAt(345, 500)
  const name = nameAt(0, 100)
  const path = prefix ? `${prefix}/${name}` : name
  // A name that is none cannot be matched whole against the few a bundle has.
  if (!path) throw new BundleFault('archive_not_plain')
  return { path, size: numberAt(raw, 124, 12) }
}

/**
 * Reads an archive from the bytes as they arrive. Each file's bytes are read
 * with `read` before the next file is asked for; the source is pulled only
 * when more bytes are needed, so nothing upstream runs ahead of what is
 * written.
 */
export class TarReader {
  private readonly source: AsyncIterator<Uint8Array>
  private readonly held: Uint8Array[] = []
  private have = 0
  private ended = false
  /** What is left of the file being read, and the empty blocks that follow it. */
  private left = 0
  private padding = 0
  private done = false

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source[Symbol.asyncIterator]()
  }

  /** The next file, or `null` after the end of the archive. The file before it was read whole. */
  async next(): Promise<TarHead | null> {
    if (this.done) return null
    if (this.left > 0) throw new TypeError('The file before was not read whole')
    await this.fill()
    const head = await this.take(BLOCK)
    // An archive that stops without its end was cut short.
    if (head === null) throw new BundleFault('archive_truncated')
    if (isZero(head)) {
      // The end is two empty blocks, and nothing that is not empty may follow them. An archive is
      // padded to whole records of 10 KiB at most; past that, what follows the end is not padding.
      const after = await this.take(BLOCK)
      if (after === null || !isZero(after)) throw new BundleFault('archive_truncated')
      let trailing = 0
      for (;;) {
        const rest = await this.piece(PIECE)
        if (rest === null) break
        trailing += rest.byteLength
        if (!isZero(rest) || trailing > RECORD * 2) throw new BundleFault('archive_trailing')
      }
      this.done = true
      return null
    }
    const head_ = headOf(head)
    this.left = head_.size
    this.padding = (BLOCK - (head_.size % BLOCK)) % BLOCK
    return head_
  }

  /**
   * The next piece of the file being read, or `null` after its last byte.
   * No piece is longer than `max` bytes.
   */
  async read(max = PIECE): Promise<Uint8Array | null> {
    if (this.left === 0) {
      await this.fill()
      return null
    }
    const piece = await this.piece(Math.min(max, this.left))
    // Fewer bytes than the header said: the archive was cut short.
    if (piece === null) throw new BundleFault('archive_truncated')
    this.left -= piece.byteLength
    if (this.left === 0) await this.fill()
    return piece
  }

  /** Reads past the rest of the file being read. */
  async skip(): Promise<void> {
    while (this.left > 0) await this.read(PIECE)
  }

  private async fill(): Promise<void> {
    if (this.left > 0) return
    if (this.padding > 0) {
      const pad = await this.take(this.padding)
      // Padding that is not empty is a file of a length other than the one its header gave.
      if (pad === null || !isZero(pad)) throw new BundleFault('archive_truncated')
      this.padding = 0
    }
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false
    const next = await this.source.next()
    if (next.done) {
      this.ended = true
      return false
    }
    if (next.value.byteLength > 0) {
      this.held.push(next.value)
      this.have += next.value.byteLength
    }
    return true
  }

  private async until(have: number): Promise<void> {
    while (this.have < have && (await this.pull()));
  }

  private shift(count: number): Uint8Array {
    const out = new Uint8Array(count)
    let at = 0
    while (at < count) {
      const first = this.held[0]!
      const taken = Math.min(first.byteLength, count - at)
      out.set(first.subarray(0, taken), at)
      at += taken
      // `held` is short, and what is taken is almost always the whole of what is held.
      if (taken === first.byteLength) this.held.shift()
      else this.held[0] = first.subarray(taken)
    }
    this.have -= count
    return out
  }

  /** Exactly `count` bytes, or `null` when the source has nothing more. */
  private async take(count: number): Promise<Uint8Array | null> {
    await this.until(count)
    if (this.have === 0) return null
    if (this.have < count) throw new BundleFault('archive_truncated')
    return this.shift(count)
  }

  /** Up to `max` bytes that are already here, pulling once if none are; `null` at the end of the source. */
  private async piece(max: number): Promise<Uint8Array | null> {
    await this.until(1)
    if (this.have === 0) return null
    return this.shift(Math.min(max, this.have))
  }
}
