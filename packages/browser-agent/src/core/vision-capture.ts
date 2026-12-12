import { decode } from 'jpeg-js'
import { AgentError, type VisionPolicy } from '../contracts'

export interface Rect { x: number; y: number; width: number; height: number }
function valid(rect: Rect) {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
    rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0
}
export function chooseRegion(videos: Rect[], policy: VisionPolicy, safe?: Rect) {
  const eligible = videos.filter(r => valid(r) && r.width >= policy.minWidth && r.height >= policy.minHeight)
  return eligible.sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? (safe && valid(safe) ? safe : undefined)
}
export function screenshotArgs(rect: Rect, policy: VisionPolicy, pixelRatio: number) {
  if (!valid(rect) || !Number.isFinite(pixelRatio) || pixelRatio <= 0) throw new AgentError('INVALID_CROP')
  const scale = Math.min(1, policy.maxWidth / (pixelRatio * rect.width))
  return { format: 'jpeg', quality: policy.jpegQuality, captureBeyondViewport: false, clip: { ...rect, scale } }
}
export function hashFrame(jpeg: string, policy: VisionPolicy) {
  const { data, width, height } = decode(Buffer.from(jpeg, 'base64'), {
    useTArray: true, tolerantDecoding: false, maxResolutionInMP: 8, maxMemoryUsageInMB: 96
  })
  if (width > policy.maxWidth) throw new AgentError('FRAME_TOO_WIDE')
  const cells = new Float64Array(72)
  const count = new Uint32Array(72)
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y * 8 / height) * 9
    for (let x = 0; x < width; x++) {
      const cell = row + Math.floor(x * 9 / width)
      const i = (y * width + x) * 4
      cells[cell] += data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114
      count[cell]++
    }
  }
  let hash = 0n
  for (let i = 0; i < cells.length; i++) {
    if (i % 9 === 8) continue
    hash <<= 1n
    if (cells[i] * count[i + 1] > cells[i + 1] * count[i]) hash |= 1n
  }
  return hash
}
export function compareFrames(previous: bigint | undefined, current: bigint, threshold: number) {
  if (previous === undefined) return { frameChanged: true, frameDiffScore: 64 }
  let frameDiffScore = 0
  for (let bits = BigInt.asUintN(64, previous ^ current); bits; bits &= bits - 1n) frameDiffScore++
  return { frameChanged: frameDiffScore > threshold, frameDiffScore }
}
