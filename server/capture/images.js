// Image preparation for uploaded files.

const IMAGE_MAX_COUNT = 10
const IMAGE_KEEP_BYTES = 3 * 1024 * 1024
const IMAGE_SEND_BYTES = 12 * 1024 * 1024
const IMAGE_READ_BYTES = 40 * 1024 * 1024
const IMAGE_EDGE = 2560

class ImageProblem extends Error {
  constructor(message, kind = 'unsupported') { super(message); this.kind = kind }
}

function imageKindOf(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png'
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12)
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic'
  }
  return null
}

async function imageSniff(blob) {
  return imageKindOf(new Uint8Array(await blob.slice(0, 32).arrayBuffer()))
}

const IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' }

async function imageDecode(blob) {
  try { return await createImageBitmap(blob) } catch { return null }
}

async function imageAsJpeg(bitmap) {
  const scale = Math.min(1, IMAGE_EDGE / Math.max(bitmap.width, bitmap.height))
  const width = Math.max(1, Math.round(bitmap.width * scale)), height = Math.max(1, Math.round(bitmap.height * scale))
  let canvas, ctx
  if (typeof OffscreenCanvas === 'function') { canvas = new OffscreenCanvas(width, height); ctx = canvas.getContext('2d') }
  else { canvas = Object.assign(document.createElement('canvas'), { width, height }); ctx = canvas.getContext('2d') }
  ctx.fillStyle = '#fff' // a transparent PNG goes on white, as JPEG has no alpha
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(bitmap, 0, 0, width, height)
  const blob = canvas.convertToBlob
    ? await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 })
    : await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.86))
  if (!blob) throw new ImageProblem('This image could not be prepared.')
  return blob
}

// A selected, pasted or dropped image: ready to send, as
// { blob, type, name }, or an ImageProblem whose message is for the owner.
async function imagePrepare(source, name = '') {
  if (!source || source.size === 0) throw new ImageProblem('That image is empty.')
  if (source.size > IMAGE_READ_BYTES) throw new ImageProblem('That image is over 40 MB.')
  const type = await imageSniff(source)
  if (!type) throw new ImageProblem('That isn’t an image Capture can keep (JPEG, PNG, WebP, GIF, AVIF or HEIC).')
  const bitmap = await imageDecode(source)
  if (!bitmap && type === 'image/heic') throw new ImageProblem('This browser can’t open HEIC photos. Save or share the photo as a JPEG, or set the camera to JPEG (“Most compatible”).', 'heic')
  if (!bitmap && type !== 'image/avif') throw new ImageProblem('That image could not be read; it may be damaged.')
  try {
    const small = bitmap ? Math.max(bitmap.width, bitmap.height) <= 4096 : true
    const keep = type !== 'image/heic' && ((type === 'image/gif' && source.size <= IMAGE_SEND_BYTES) || (source.size <= IMAGE_KEEP_BYTES && small))
    const blob = keep ? source.slice(0, source.size, type) : bitmap ? await imageAsJpeg(bitmap) : null
    if (!blob) throw new ImageProblem('That image is too large for this browser to shrink.')
    if (blob.size > IMAGE_SEND_BYTES) throw new ImageProblem('That image is still too large after shrinking.')
    const outType = keep ? type : 'image/jpeg'
    const base = String(name || 'image').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\p{L}\p{N} _.-]+/gu, '').slice(0, 60) || 'image'
    return { blob, type: outType, name: `${base}.${IMAGE_EXT[outType]}` }
  } finally {
    bitmap?.close?.()
  }
}

// The form a capture is sent as when it carries images.
function imageForm(id, text, list) {
  const form = new FormData()
  if (id) form.append('id', id)
  form.append('text', text)
  list.forEach((image, i) => form.append('image', image.blob, image.name || `image-${i + 1}.${IMAGE_EXT[image.type] || 'jpg'}`))
  return form
}

// All the images of one capture together, within what Loam takes in one go.
const IMAGE_TOTAL_BYTES = 40 * 1024 * 1024
function imageRoomFor(list, prepared) {
  return list.reduce((n, image) => n + (image.blob?.size || 0), 0) + prepared.blob.size <= IMAGE_TOTAL_BYTES
}

// Generous for a slow phone connection: 8 s, and 1 s more for each 64 KB.
function imageUploadTimeout(list) {
  const bytes = list.reduce((n, image) => n + (image.blob?.size || 0), 0)
  return Math.min(180000, 8000 + Math.ceil(bytes / 65536) * 1000)
}
