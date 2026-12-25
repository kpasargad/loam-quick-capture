const form = document.querySelector('form')
const field = document.querySelector('#thought')
const status = document.querySelector('#status')
const save = document.querySelector('#save')
const box = document.querySelector('#box')
const tray = document.querySelector('#tray')
const addImage = document.querySelector('#add-image')
const choices = document.querySelector('#image-choices')
const pickers = { gallery: '#pick-gallery', camera: '#pick-camera', files: '#pick-files' }
const params = new URLSearchParams(location.search)
let sending = false
let waiting = false
let refreshing = false
let refreshAgain = false
let importing = 0
// The images in the box: { blob, type, name, url }, shown at once, sent with
// the words on Save, and kept on this device with them until Loam confirms.
let pictures = []

function say(state, text = null) {
  status.dataset.state = state
  status.textContent = text ?? {
    added: 'Added to your inbox.',
    waiting: 'Saved on this device. Sends when Loam is reachable.',
    error: 'Couldn’t save on this device. Your thought is still in the box.',
    share: 'Couldn’t add the shared item. Try sharing it again.',
    working: 'Adding the image…',
  }[state]
}

if (params.has('added') || params.has('share_error')) {
  const why = params.get('share_error')
  if (params.has('added')) say('added')
  else say('share', why && why !== '1' ? `Couldn’t add the shared item: ${why.slice(0, 200)}` : null)
  history.replaceState(history.state, '', CAPTURE)
}

const worker = navigator.serviceWorker?.register(`${CAPTURE}worker.js`).catch(() => null)

async function scheduleSync() {
  await worker
  const registration = await navigator.serviceWorker?.getRegistration(CAPTURE)
  await registration?.sync?.register(SYNC)
}

// ---- the images in the box ---------------------------------------------------

function drawTray() {
  tray.replaceChildren(...pictures.map((picture, i) => {
    const item = document.createElement('li')
    const img = Object.assign(document.createElement('img'), { src: picture.url, alt: `Image ${i + 1}`, decoding: 'async' })
    const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'remove', textContent: '✕' })
    remove.setAttribute('aria-label', `Remove image ${i + 1}`)
    remove.addEventListener('click', () => {
      if (sending) return
      URL.revokeObjectURL(picture.url)
      pictures = pictures.filter(p => p !== picture)
      drawTray()
      field.focus({ preventScroll: true })
    })
    item.append(img, remove)
    return item
  }))
  tray.hidden = pictures.length === 0
  box.classList.toggle('has-images', pictures.length > 0)
}

function keep(prepared) {
  if (pictures.length >= IMAGE_MAX_COUNT) {
    say('image-error', `Capture keeps up to ${IMAGE_MAX_COUNT} images at a time.`)
    return false
  }
  if (!imageRoomFor(pictures, prepared)) {
    say('image-error', 'These images are too large to send together. Save this capture first, then add the rest.')
    return false
  }
  pictures.push({ ...prepared, url: URL.createObjectURL(prepared.blob) })
  drawTray()
  return true
}

async function busy(work) {
  importing++
  save.disabled = true
  try { return await work() } finally {
    importing--
    save.disabled = sending || importing > 0
  }
}

async function addFiles(files) {
  const list = [...files]
  if (sending || !list.length) return
  await busy(async () => {
    say('working', list.length > 1 ? 'Adding the images…' : null)
    let problem = null
    for (const file of list) {
      try {
        if (!keep(await imagePrepare(file, file.name))) return
      } catch (err) {
        problem = err instanceof ImageProblem ? err.message : 'That image could not be added.'
      }
    }
    if (problem) say('image-error', problem)
    else say('ready', '')
  })
}

function pastedFiles(event) {
  const clipboard = event.clipboardData
  if (!clipboard || clipboard.getData('text/plain').trim()) return
  const items = [...clipboard.items].filter(item => item.kind === 'file').map(item => item.getAsFile())
  const files = (items.length ? items : [...clipboard.files]).filter(file => file?.type.startsWith('image/'))
  if (!files.length) return
  event.preventDefault()
  addFiles(files)
}

field.addEventListener('paste', pastedFiles)
document.addEventListener('paste', event => {
  if (event.target === document.body || event.target === document.documentElement) pastedFiles(event)
})

document.addEventListener('dragover', event => {
  if (![...event.dataTransfer.types].includes('Files')) return
  event.preventDefault()
  box.classList.add('dropping')
})
document.addEventListener('dragleave', event => { if (!event.relatedTarget) box.classList.remove('dropping') })
document.addEventListener('drop', event => {
  box.classList.remove('dropping')
  const files = [...event.dataTransfer.files]
  if (!files.length) return
  event.preventDefault()
  addFiles(files)
})

function showChoices(open) {
  choices.hidden = !open
  addImage.setAttribute('aria-expanded', String(open))
}
addImage.addEventListener('click', () => showChoices(choices.hidden))
for (const [name, selector] of Object.entries(pickers)) {
  const input = document.querySelector(selector)
  input.addEventListener('change', () => {
    const files = [...input.files]
    input.value = ''
    showChoices(false)
    addFiles(files)
  })
}
choices.addEventListener('click', event => {
  const pick = event.target.closest('button')?.dataset.pick
  if (!pick) return
  document.querySelector(pickers[pick]).click()
})

const refusals = document.querySelector('#refusals')

function showRefusals(entries) {
  refusals.replaceChildren(...entries.map(entry => {
    const item = document.createElement('li')
    const restore = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Restore draft' })
    item.append(`Not added: ${entry.refused} `, restore)
    restore.addEventListener('click', async () => {
      if (sending || importing || field.value || pictures.length) {
        say('image-error', 'Empty this draft before you restore another one.')
        return
      }
      field.value = entry.text
      for (const image of entry.images ?? []) keep(image)
      try {
        await queue('readwrite', store => store.delete(entry.id))
        item.remove()
      } catch {
        say('image-error', 'Could not remove the saved draft from the queue.')
      }
      field.focus()
    })
    return item
  }))
  refusals.hidden = !entries.length
}

async function refresh() {
  if (refreshing) {
    refreshAgain = true
    return
  }
  refreshing = true
  try {
    let added = 0
    if (navigator.onLine) {
      try { added = await sendQueued() } catch { /* keep the outbox for the next retry */ }
    }
    const entries = await pending()
    const refused = entries.filter(entry => entry.refused)
    showRefusals(refused)
    const remaining = entries.length - refused.length
    if (remaining) say('waiting')
    else if (refused.length) say('image-error', 'Loam refused a capture. You can restore it below.')
    else if (waiting || added) say('added')
    if (added && inboxPanel.open) loadInbox()
    waiting = Boolean(remaining)
  } finally {
    refreshing = false
    if (refreshAgain) {
      refreshAgain = false
      queueMicrotask(retry)
    }
  }
}

const retry = () => refresh().catch(() => {})

form.addEventListener('submit', async event => {
  event.preventDefault()
  const text = field.value.trim()
  if ((!text && !pictures.length) || sending || importing) return
  sending = save.disabled = field.readOnly = true
  // Keep the keyboard's own mic available for another thought.
  field.focus()
  const sent = pictures
  try {
    const entry = { id: crypto.randomUUID(), text, created: Date.now() }
    if (sent.length) entry.images = sent.map(({ blob, type, name }) => ({ blob, type, name }))
    await queue('readwrite', store => store.add(entry))
    if (field.value.trim() === text) field.value = ''
    if (pictures === sent) {
      for (const picture of sent) URL.revokeObjectURL(picture.url)
      pictures = []
      drawTray()
    }
    showChoices(false)
    waiting = true
    say('waiting')
    scheduleSync().catch(() => {})
    retry()
  } catch {
    say('error', sent.length ? 'Couldn’t keep the images on this device. Your thought and images are still in the box.' : null)
  } finally {
    sending = field.readOnly = false
    save.disabled = importing > 0
  }
})

field.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    form.requestSubmit()
  }
})
window.addEventListener('online', retry)
window.addEventListener('pageshow', retry)
document.addEventListener('visibilitychange', () => { if (!document.hidden) retry() })
navigator.serviceWorker?.addEventListener('message', event => { if (event.data === SYNC) retry() })
setInterval(() => { if (waiting && !document.hidden) retry() }, 5000)
field.focus({ preventScroll: true })
save.disabled = false
performance.mark('capture-ready')

const inboxPanel = document.querySelector('#inbox')
const entries = document.querySelector('#entries')
const inboxStatus = document.querySelector('#inbox-status')
const older = document.querySelector('#older')
let before = null
let loadingInbox = false

async function loadInbox(append = false) {
  if (loadingInbox) return
  loadingInbox = older.disabled = true
  try {
    const response = await fetch(`/x/quick-capture/inbox${append ? `?before=${before}` : ''}`, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error('Inbox unavailable')
    const result = await response.json()
    if (!append) entries.replaceChildren()
    for (const entry of result.entries) {
      const row = document.createElement('li')
      const time = document.createElement('time')
      time.dateTime = entry.created
      time.textContent = new Date(entry.created).toLocaleString()
      row.append(time)
      if (entry.text) {
        const text = document.createElement('p')
        text.dir = 'auto'
        text.textContent = entry.text
        row.append(text)
      }
      for (let number = 1; number <= entry.images; number++) {
        const photo = document.createElement('a')
        photo.textContent = `Image ${number}`
        photo.href = `/x/quick-capture/photo/${entry.id}/${number}`
        photo.target = '_blank'
        photo.rel = 'noopener'
        row.append(photo)
      }
      entries.append(row)
    }
    inboxStatus.textContent = entries.childElementCount ? '' : 'No captures yet.'
    before = result.before
    older.hidden = before === null
  } catch {
    inboxStatus.textContent = 'Cannot reach your inbox. Reopen it when Loam is reachable.'
  } finally {
    loadingInbox = older.disabled = false
  }
}

inboxPanel.addEventListener('toggle', () => { if (inboxPanel.open) loadInbox() })
older.addEventListener('click', () => loadInbox(true))
window.addEventListener('online', () => { if (inboxPanel.open) loadInbox() })
