# Mosaic Wall Studio

Interactive photo mosaic wall for weddings and events.

- `/` — admin & booth (needs `ADMIN_KEY`)
- `/e/<event>` — guest upload page (the QR code points here)
- `/w/<event>` — live wall for the TV/projector

No dependencies. Data lives in `DATA_DIR` (mount a persistent disk there).

```
ADMIN_KEY=secret node server.js
```
