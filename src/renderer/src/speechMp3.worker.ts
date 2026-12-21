/*! MP3 encoding by LAME (https://lame.sourceforge.net), @breezystack/lamejs 1.2.7
 * https://github.com/shijinyu/lamejs — LGPL-3.0 */
import { Mp3Encoder } from '@breezystack/lamejs'

// One encoder for the entire recording. Flushing between passages adds gaps.
const encoder = new Mp3Encoder(1, 24000, 96)
const frames: Uint8Array[] = []
self.onmessage = ({ data }: MessageEvent<Float32Array | null>) => {
  if (data) {
    for (let start = 0; start < data.length; start += 1152) {
      const pcm = new Int16Array(Math.min(1152, data.length - start))
      for (let i = 0; i < pcm.length; i++) {
        pcm[i] = Math.round(Math.max(-1, Math.min(1, data[start + i])) * 32767)
      }
      const frame = encoder.encodeBuffer(pcm)
      if (frame.length) frames.push(frame)
    }
    self.postMessage(null)
    return
  }
  frames.push(encoder.flush())
  const output = new Uint8Array(frames.reduce((sum, frame) => sum + frame.length, 0))
  let offset = 0
  for (const frame of frames) {
    output.set(frame, offset)
    offset += frame.length
  }
  self.postMessage(output.buffer, { transfer: [output.buffer] })
}
