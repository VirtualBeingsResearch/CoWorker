/**
 * Minimal zero-dependency QR Code (Byte mode, ECC Level L, Versions 1..10) SVG generator.
 * Used to render Weixin iLink login URLs as inline `data:image/svg+xml;base64,...` images.
 */

// ECC Level L parameters per version (1..10): [totalCodewords, ecCodewordsPerBlock, numBlocks]
const VERSION_L: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0], // dummy 0
  [26, 7, 1], // v1: 19 data bytes
  [44, 10, 1], // v2: 34 data bytes
  [70, 15, 1], // v3: 55 data bytes
  [100, 20, 1], // v4: 80 data bytes
  [134, 26, 1], // v5: 108 data bytes
  [172, 18, 2], // v6: 136 data bytes
  [196, 20, 2], // v7: 156 data bytes
  [242, 24, 2], // v8: 194 data bytes
  [292, 30, 2], // v9: 232 data bytes
  [346, 18, 4], // v10: 274 data bytes
]

const ALIGN_POS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

// GF(256) tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEcc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const res = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ res[0]!
    res.copyWithin(0, 1)
    res[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        res[j] = res[j]! ^ gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return res
}

function chooseVersion(byteLen: number): number {
  for (let v = 1; v <= 10; v += 1) {
    const [total, ecPerBlock, blocks] = VERSION_L[v]!
    const dataCap = total - ecPerBlock * blocks
    const headerBits = 4 + (v <= 9 ? 8 : 16)
    const maxBytes = Math.floor((dataCap * 8 - headerBits) / 8)
    if (byteLen <= maxBytes) return v
  }
  throw new Error(`QR payload too long (${byteLen} bytes)`)
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [total, ecPerBlock, blocks] = VERSION_L[version]!
  const dataCap = total - ecPerBlock * blocks
  const bits: number[] = []
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1)
  }

  // Mode: Byte (0100)
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)

  // Terminator + zero-pad to byte boundary
  const maxBits = dataCap * 8
  const term = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < term; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const data = new Uint8Array(dataCap)
  let byteIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j]!
    data[byteIdx++] = val
  }
  let padToggle = true
  while (byteIdx < dataCap) {
    data[byteIdx++] = padToggle ? 0xec : 0x11
    padToggle = !padToggle
  }

  // Split into blocks & interleave
  const shortLen = Math.floor(dataCap / blocks)
  const numLong = dataCap % blocks
  const numShort = blocks - numLong
  const dataBlocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (let b = 0; b < blocks; b += 1) {
    const len = shortLen + (b >= numShort ? 1 : 0)
    const slice = data.subarray(offset, offset + len)
    offset += len
    dataBlocks.push(slice)
    eccBlocks.push(rsComputeEcc(slice, ecPerBlock))
  }

  const out = new Uint8Array(total)
  let outIdx = 0
  const maxBlockLen = shortLen + (numLong > 0 ? 1 : 0)
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out[outIdx++] = blk[i]!
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const blk of eccBlocks) {
      out[outIdx++] = blk[i]!
    }
  }
  return out
}

function computeFormatBits(mask: number): number {
  // ECC level L = 01
  const data = (0b01 << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

function computeVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  return (version << 12) | rem
}

export function renderQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const version = chooseVersion(bytes.length)
  const size = version * 4 + 17
  const codewords = buildCodewords(bytes, version)

  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunc = (r: number, c: number, val: boolean) => {
    modules[r]![c] = val
    isFunc[r]![c] = true
  }

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Finder patterns + separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr
        const c = c0 + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFunc(r, c, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Alignment patterns
  const pos = ALIGN_POS[version]!
  for (let i = 0; i < pos.length; i += 1) {
    for (let j = 0; j < pos.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === pos.length - 1) ||
        (i === pos.length - 1 && j === 0)
      ) {
        continue
      }
      const cr = pos[i]!
      const cc = pos[j]!
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFunc(cr + dr, cc + dc, dist !== 1)
        }
      }
    }
  }

  // Reserve format info & dark module
  const drawFormat = (mask: number) => {
    const bits = computeFormatBits(mask)
    for (let i = 0; i <= 5; i += 1) setFunc(8, i, ((bits >>> i) & 1) !== 0)
    setFunc(8, 7, ((bits >>> 6) & 1) !== 0)
    setFunc(8, 8, ((bits >>> 7) & 1) !== 0)
    setFunc(7, 8, ((bits >>> 8) & 1) !== 0)
    for (let i = 9; i < 15; i += 1) setFunc(14 - i, 8, ((bits >>> i) & 1) !== 0)
    for (let i = 0; i < 8; i += 1) setFunc(size - 1 - i, 8, ((bits >>> i) & 1) !== 0)
    for (let i = 8; i < 15; i += 1) setFunc(8, size - 15 + i, ((bits >>> i) & 1) !== 0)
    setFunc(size - 8, 8, true)
  }
  drawFormat(0)

  if (version >= 7) {
    const vbits = computeVersionBits(version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vbits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (isFunc[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) !== 0
        }
        bitIndex += 1
        if ((r + c) % 2 === 0) dark = !dark
        modules[r]![c] = dark
      }
    }
  }

  return modules
}

export function renderQrSvgDataUrl(text: string): string {
  if (text.startsWith('data:image/')) return text
  const matrix = renderQrMatrix(text)
  const size = matrix.length
  const margin = 4
  const full = size + margin * 2
  const paths: string[] = []
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (matrix[r]![c]) {
        paths.push(`M${c + margin},${r + margin}h1v1h-1z`)
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${paths.join('')}" fill="#000000"/></svg>`
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}
