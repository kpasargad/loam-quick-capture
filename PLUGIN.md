---
id: quick-capture
name: Quick Capture
version: 0.1.2
market: true
author: Loam community
api: 0
kind: [app]
default_on: false
description: Save a thought or photo from your phone or desktop, even if the connection drops.
icon: assets/icon.svg
server:
  run: python3 server/main.py
contributes:
  web.shortcut:
    - id: capture
      name: Capture
      description: Save a thought or photo
      url: /x/quick-capture/capture/
  web.share_target:
    - label: Capture
      description: Add text or uploaded images to your inbox
      endpoint: /share
      field: image
      accept: [image/*]
      multiple: true
      accepts_text: true
      redirect: /capture/?added=1
      error_redirect: /capture/?share_error={error}
touches:
  network: []
  record: none
  memory: none
  server: true
---

Open **Quick Capture** in Apps. Type a thought, add an image, or do both.
Press **Save**. Open **Inbox** to see your saved captures.

On a phone, use the **Capture** shortcut on Loam’s installed icon. You can also
share text or images to Loam from an app that supports sharing. Pasted links stay as text.

Open Capture once while online to make the page available offline.
**Saved on this device** means the browser kept the capture for retry.
**Added to your inbox** means Loam saved it. If the connection drops, reopen Capture when online.

---

## Technical details

Capture stores saved items in its private database on the Loam server. The browser keeps
unsent items until Loam confirms the save. The inbox needs a connection to Loam.
Sharing from another app also needs a connection to Loam.

No keys or extra plugins are required. Use your keyboard’s microphone if it has one.
Capture sends nothing to an external service.
