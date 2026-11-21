/** One decoder for authorized image bytes. Never interprets filenames, URLs or
 * document formats. Original bytes remain the authority; PNG is a derivative. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ImageMagick, MagickFormat, MagickGeometry, MagickColors, MagickColor, AlphaAction, Gravity, ColorType, ColorSpace, initializeImageMagick } from '../vendor/magick.mjs'

await initializeImageMagick(readFileSync(new URL('../vendor/magick.wasm', import.meta.url)))
export const IMAGE_INPUT_EXTENSIONS = Object.freeze({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif'
})
export const IMAGE_INPUT_MIMES = Object.freeze(Object.keys(IMAGE_INPUT_EXTENSIONS))
export const IMAGE_TRANSFORM_ID = 'magick-wasm-0.0.45-auto-orient-png-v1'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }
const starts = (bytes, signature) => bytes.subarray(0, signature.length).equals(Buffer.from(signature))
export function detectImageInput(bytes) {
  if (!Buffer.isBuffer(bytes)) fail('IMAGE_INPUT_INVALID', '图片文件数据无效')
  if (starts(bytes, [137,80,78,71,13,10,26,10])) return { mime: 'image/png', format: MagickFormat.Png }
  if (starts(bytes, [255,216,255])) return { mime: 'image/jpeg', format: MagickFormat.Jpeg }
  if (['GIF87a','GIF89a'].includes(bytes.subarray(0,6).toString('ascii'))) return { mime: 'image/gif', format: MagickFormat.Gif }
  if (bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP') return { mime: 'image/webp', format: MagickFormat.WebP }
  if (starts(bytes, [66,77])) return { mime: 'image/bmp', format: MagickFormat.Bmp }
  if ([[73,73,42,0],[77,77,0,42],[73,73,43,0],[77,77,0,43]].some(sig => starts(bytes, sig))) return { mime: 'image/tiff', format: MagickFormat.Tiff }
  if (bytes.length >= 16 && bytes.subarray(4,8).toString('ascii') === 'ftyp') {
    const size = bytes.readUInt32BE(0)
    if (size < 16 || size > bytes.length || size % 4) fail('IMAGE_INPUT_INVALID', '图片容器损坏')
    const brands = [bytes.subarray(8,12).toString('ascii')]
    for (let i = 16; i < size; i += 4) brands.push(bytes.subarray(i,i+4).toString('ascii'))
    if (brands.some(x => ['avif','avis'].includes(x))) return { mime: 'image/avif', format: MagickFormat.Avif }
    if (brands.some(x => ['heic','heix','hevc','hevx'].includes(x))) return { mime: 'image/heic', format: MagickFormat.Heic }
    if (brands.some(x => ['mif1','msf1'].includes(x))) return { mime: 'image/heif', format: MagickFormat.Heif }
  }
  fail('IMAGE_FORMAT_UNSUPPORTED', '无法识别图片格式，请提供有效的 JPG、PNG、WebP、GIF、BMP、TIFF、HEIC/HEIF 或 AVIF 图片')
}
// libpng may expose APNG as only its fallback frame. Detect the animation control
// before decoding, so that a successful fallback cannot silently lose frames.
function assertStaticPng(bytes) {
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    if (length > bytes.length - offset - 12) fail('IMAGE_INPUT_INVALID', 'PNG 图片损坏')
    const type = bytes.subarray(offset+4, offset+8).toString('ascii')
    if (type === 'acTL') fail('IMAGE_MULTIFRAME_REQUIRES_SELECTION', '此图片包含动画帧，请先选择需要处理的静态帧')
    offset += length + 12
  }
}
export function normalizeImageInput(bytes, declaredMime) {
  const detected = detectImageInput(bytes)
  const heif = mime => ['image/heic', 'image/heif'].includes(mime)
  if (declaredMime && detected.mime !== declaredMime && !(heif(declaredMime) && heif(detected.mime)))
    fail('IMAGE_MIME_MISMATCH', '图片实际格式与资料声明不一致，请重新上传原文件')
  if (detected.mime === 'image/png') assertStaticPng(bytes)
  try {
    return ImageMagick.readCollection(bytes, detected.format, images => {
      if (images.length !== 1) fail('IMAGE_MULTIFRAME_REQUIRES_SELECTION', '此图片包含多帧或多页，请先选择需要处理的静态帧或页面')
      const image = images[0]
      image.autoOrient()
      // Derived identities must survive retries/restarts; retain colour profiles
      // but exclude wall-clock metadata produced by the codec itself.
      for (const name of ['date:create', 'date:modify', 'date:timestamp']) image.removeAttribute(name)
      image.settings.setDefine(MagickFormat.Png, 'exclude-chunks', 'date,time')
      const width = image.width, height = image.height
      const output = image.write(MagickFormat.Png, data => Buffer.from(data))
      return { bytes: output, mimeType: 'image/png', width, height,
        provenance: { transform: IMAGE_TRANSFORM_ID, sourceSha256: hash(bytes), sourceMimeType: detected.mime,
          sha256: hash(output), byteLength: String(output.length), mimeType: 'image/png' } }
    })
  } catch (error) {
    if (error.code?.startsWith('IMAGE_')) throw error
    fail('IMAGE_DECODE_FAILED', '已收到图片，但文件损坏或当前解码器无法读取，请转换为 PNG 或 JPG 后重试')
  }
}

// Output-only normalization: preserve the source/effect PNG and input identities.
export const IMAGE_OUTPUT_TRANSFORM_ID = 'magick-wasm-0.0.45-explicit-edge-background-png-v3'
export function parseImageOutputSize(size) {
  if (size === undefined) return null
  if (typeof size !== 'string' || !/^[1-9][0-9]*x[1-9][0-9]*(?![\s\S])/.test(size))
    fail('SKILL_IMAGE_SIZE_INVALID', '图片尺寸须为正整数宽x高，例如800x600')
  const [width, height] = size.split('x').map(Number)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height))
    fail('SKILL_IMAGE_SIZE_INVALID', '图片尺寸超出可准确表示的整数范围')
  return { width, height }
}
// Validate before a potentially paid request; never infer these choices from prompt text.
export function parseImageOutputOptions(size, fit, background, tolerance) {
  if (size === undefined && (fit !== undefined || background !== undefined || tolerance !== undefined))
    fail('IMAGE_ARGUMENT_INVALID', '尺寸处理方式和背景须与 --size 一起使用')
  fit ??= 'contain'
  background ??= 'transparent'
  if (!['contain', 'cover', 'stretch'].includes(fit))
    fail('SKILL_IMAGE_FIT_INVALID', '尺寸处理方式须为 contain、cover 或 stretch')
  background = ({ white: '#ffffff', black: '#000000' })[background] || background
  if (background !== 'transparent' && !/^#[0-9a-fA-F]{6}(?![\s\S])/.test(background))
    fail('SKILL_IMAGE_BACKGROUND_INVALID', '背景须为 transparent、white、black 或 #RRGGBB')
  if (tolerance !== undefined && (background === 'transparent' || !/^(0|[1-9][0-9]{0,2})$/.test(String(tolerance)) || Number(tolerance) > 255))
    fail('SKILL_IMAGE_BACKGROUND_INVALID', '背景容差须为0至255的整数，且须显式指定实色背景与尺寸')
  return { fit, background, ...(tolerance === undefined ? {} : { backgroundTolerance: Number(tolerance) }) }
}
// Opt-in connected-colour cleanup, NOT semantic segmentation. Only pixels
// within the caller's exact channel tolerance and connected to an image edge
// are changed. Enclosed highlights and every non-mask pixel remain untouched.
function normalizeEdgeBackground(image, background, tolerance) {
  image.colorSpace = ColorSpace.sRGB
  image.colorType = ColorType.TrueColor
  const target = [1, 3, 5].map(offset => parseInt(background.slice(offset, offset + 2), 16))
  image.getPixels(pixels => {
    const { width, height, channelCount: channels } = image
    const raw = new Uint8Array(pixels.getArea(0, 0, width, height))
    const visited = new Uint8Array(width * height), queue = new Uint32Array(width * height)
    let head = 0, tail = 0
    const enqueue = index => {
      if (visited[index]) return
      visited[index] = 1
      const offset = index * channels
      if (target.some((value, channel) => Math.abs(raw[offset + channel] - value) > tolerance)) return
      for (let channel = 0; channel < 3; channel++) raw[offset + channel] = target[channel]
      queue[tail++] = index
    }
    for (let x = 0; x < width; x++) { enqueue(x); enqueue((height - 1) * width + x) }
    for (let y = 0; y < height; y++) { enqueue(y * width); enqueue(y * width + width - 1) }
    while (head < tail) {
      const index = queue[head++], x = index % width
      if (x > 0) enqueue(index - 1)
      if (x + 1 < width) enqueue(index + 1)
      if (index >= width) enqueue(index - width)
      if (index + width < visited.length) enqueue(index + width)
    }
    pixels.setArea(0, 0, width, height, raw)
  })
}
export function resizeImageOutput(bytes, size, { fit = 'contain', background = 'transparent', backgroundTolerance } = {}) {
  if (!size) return bytes
  try {
    return ImageMagick.read(bytes, MagickFormat.Png, image => {
      image.autoOrient()
      const geometry = new MagickGeometry(size.width, size.height)
      geometry.fillArea = fit === 'cover'
      geometry.ignoreAspectRatio = fit === 'stretch'
      image.resize(geometry)
      const color = background === 'transparent' ? MagickColors.Transparent : new MagickColor(background)
      image.extent(new MagickGeometry(size.width, size.height), Gravity.Center, color)
      // A requested solid background covers both padding and existing transparent pixels.
      if (background !== 'transparent') {
        image.backgroundColor = color
        image.alpha(AlphaAction.Remove)
      }
      if (backgroundTolerance !== undefined) normalizeEdgeBackground(image, background, backgroundTolerance)
      for (const name of ['date:create', 'date:modify', 'date:timestamp']) image.removeAttribute(name)
      image.settings.setDefine(MagickFormat.Png, 'exclude-chunks', 'date,time')
      return image.write(MagickFormat.Png, data => Buffer.from(data))
    })
  } catch (cause) {
    throw Object.assign(new Error('图片已生成，但指定尺寸处理失败；保留原始生成结果，不重新调用服务商'),
      { code: 'SKILL_IMAGE_OUTPUT_RESIZE_FAILED', cause })
  }
}
