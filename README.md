# BookGrab

> **Disclaimer:** BookGrab is a personal project I built for myself. Support is limited to MyAnonyMouse (MAM) with Transmission or Deluge.

BookGrab is a simple, streamlined web app: search MyAnonyMouse for ebooks and audiobooks and send them to Transmission or Deluge with one click. Optionally, once a download finishes, BookGrab copies it into your library (e.g. ebooks into Grimmory, audiobooks into Audiobookshelf) while the original keeps seeding.

![](public/bookgrab.png)

## Why BookGrab?

Most people looking for book automation probably want [Readarr](https://readarr.com/). I built BookGrab because:

1. Readarr requires separate instances for audiobooks and ebooks, which is cumbersome
2. Readarr's author-based interface is too complicated to share with friends and family
3. I wanted a simpler, more direct search-and-download experience

BookGrab does one thing well: search MAM, download with a single click.

## Features

- Search MAM by title, author, narrator, series or tags; results stream in as they load, with a real progress bar
- **English only** by default (one tap to include every language); non-English results carry a language badge
- Filter by ebook / audiobook and sort by seeders, newest, size, title or downloads, instantly, without refetching
- One-click send to **Transmission or Deluge** with separate download paths for audiobooks and ebooks; the app remembers what you already grabbed and tells you when the client already has it
- **Library import**: when a download finishes, BookGrab copies it from your seeding folder into a library folder, per category (e.g. ebooks into Grimmory's bookdrop, audiobooks into an Audiobookshelf library). The original stays put, so MAM seeding is never interrupted
- Shareable URLs: every search, filter, sort and page is in the address bar, so refresh, back/forward and deep links just work
- Optional per-user MAM token with live session status; otherwise the server's session is used and kept alive automatically
- Dark / light / system theme, installable PWA, mobile-first layout that scales to three columns on desktop

## Getting started

### Prerequisites

- A MyAnonyMouse account and a **dynamic seedbox** session token (MAM → Preferences → Security → create session with "Allow dynamic seedbox IP")
- A running Transmission or Deluge (Web UI enabled) client

### Option 1: Docker Compose (recommended)

```yaml
services:
  bookgrab:
    image: ghcr.io/figa12/bookgrab:latest
    container_name: bookgrab
    ports:
      - "3000:3000"
    environment:
      - MAM_TOKEN=your_mam_token_here            # seed only; rotations persist in /data
      - TRANSMISSION_URL=http://your-transmission-server:9091/transmission/rpc
      - AUDIOBOOK_DESTINATION_PATH=/path/to/audiobooks
      - EBOOK_DESTINATION_PATH=/path/to/ebooks
    volumes:
      - bookgrab_data:/data                      # keeps the rotated MAM session across restarts
    restart: unless-stopped
volumes:
  bookgrab_data:
```

```bash
docker compose up -d
```

Open http://localhost:3000. `GET /api/status` reports whether MAM and the download client are configured.

### Deluge + library import (e.g. Unraid with binhex-delugevpn, Grimmory and Audiobookshelf)

[`docker-compose.unraid.yml`](docker-compose.unraid.yml) is a complete example. The moving parts:

1. **Deluge**: `DOWNLOAD_CLIENT=deluge`, `DELUGE_URL` (the Web UI, port 8112) and `DELUGE_PASSWORD` (the Web UI password). BookGrab downloads the `.torrent` from MAM itself and uploads it to Deluge, so Deluge's VPN never has to reach MAM's website. If the Web UI is connected to no daemon (e.g. after binhex restarts it on a VPN reconnect), BookGrab connects it to the first host in the Connection Manager (`DELUGE_HOST_ID` picks another).
2. **Download folders**: leave `EBOOK_DESTINATION_PATH` / `AUDIOBOOK_DESTINATION_PATH` unset and Deluge treats books like any other torrent: its "Download to" folder, then "Move completed to" if that is on (e.g. `/data/incomplete` → `/data/completed`, shared with Radarr/Sonarr). BookGrab waits until Deluge has finished *and* moved the torrent before copying. Set them (paths *as Deluge sees them*) to pin books to their own folders instead; pinned torrents skip "Move completed to".
3. **Import folders**: `EBOOK_IMPORT_PATH` / `AUDIOBOOK_IMPORT_PATH` are paths *inside the BookGrab container* where finished downloads are copied, one per category. Mount each library's folder there: for ebooks, Grimmory's bookdrop folder; for audiobooks, one of the folders of an Audiobookshelf library. For ebooks only the book files (`.epub`, `.kepub`, `.pdf`, `.mobi`, `.azw`, `.azw3`, `.fb2`, `.djvu`, `.cbz`, `.cbr`, `.cb7`) are copied, flat into the folder; covers, `.nfo` files and subfolders stay behind. Audiobooks are copied whole (file or folder). Audiobookshelf has no drop folder; it picks new items up from its library folders, through its folder watcher ("Watch for changes" in the library settings) or the next scan.
4. **Seeing the downloads**: mount the folder Deluge downloads into (e.g. the share binhex maps to `/data`) into BookGrab too (read-only is fine). If it is mounted at a different path than in the Deluge container, set `DOWNLOAD_PATH_MAP=/deluge/path=/bookgrab/path`.

BookGrab checks the client every `IMPORT_POLL_INTERVAL_SECONDS` (default 60). A finished download is copied into a hidden `.bookgrab-<hash>.partial` folder inside the import folder and renamed into place only when complete, so the library never picks up half a book (Audiobookshelf's folder watcher skips dot-folders). Items already present are left alone, and each torrent is copied at most once. The queue lives in `/data/import-queue.json`, so restarts are safe. Settings → Server shows what is waiting, copied or failed; `GET /api/imports` lists every job, `POST /api/imports` checks now.

On Unraid, run the container as `user: "99:100"` (nobody:users) with `/data` bind-mounted from appdata. Then the copies have the same owner as your other files, and the library can move or delete them.

### Option 2: Docker

```bash
docker run -d --name bookgrab -p 3000:3000 -v bookgrab_data:/data \
  -e MAM_TOKEN=your_mam_token_here \
  -e TRANSMISSION_URL=http://your-transmission-server:9091/transmission/rpc \
  -e AUDIOBOOK_DESTINATION_PATH=/path/to/audiobooks \
  -e EBOOK_DESTINATION_PATH=/path/to/ebooks \
  ghcr.io/figa12/bookgrab:latest
```

### Option 3: Run from source

Node 22.12+ (Node 26 recommended, see `.nvmrc`).

```bash
npm install
cp .env.local.example .env.local   # fill in MAM_TOKEN, download client, paths
npm run dev                        # http://localhost:3000
```

No MAM account handy? `npm run dev:mock` runs the app against a built-in fake MAM + Transmission + Deluge (see below).

### Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `MAM_TOKEN` | yes* | MAM `mam_id` session cookie. *Optional if every user supplies their own token in Settings. |
| `MAM_TOKEN_FILE` | no | File where rotated tokens are persisted. The Docker image sets `/data/mam_token`. |
| `DOWNLOAD_CLIENT` | no | `transmission` (default) or `deluge`. |
| `TRANSMISSION_URL` | for Transmission | Transmission RPC URL. |
| `DELUGE_URL` | for Deluge | Deluge Web UI origin, e.g. `http://192.168.1.10:8112`. |
| `DELUGE_PASSWORD` | for Deluge | Deluge Web UI password. |
| `DELUGE_HOST_ID` | no | Daemon to connect the Web UI to when it is disconnected (default: the first host). |
| `AUDIOBOOK_DESTINATION_PATH` | no | Download directory for audiobooks, as the download client sees it. Unset: the client's default folder. |
| `EBOOK_DESTINATION_PATH` | no | Download directory for ebooks, as the download client sees it. Unset: the client's default folder. |
| `AUDIOBOOK_IMPORT_PATH` | no | Copy finished audiobooks here (path inside BookGrab). Enables library import. |
| `EBOOK_IMPORT_PATH` | no | Copy finished ebooks here (path inside BookGrab). Enables library import. |
| `DOWNLOAD_PATH_MAP` | no | `clientPrefix=bookgrabPrefix` when the download folder is mounted at a different path in BookGrab. |
| `IMPORT_POLL_INTERVAL_SECONDS` | no | How often to check for finished downloads (default `60`, `0` disables polling). |
| `IMPORT_QUEUE_FILE` | no | Where the import queue is persisted. The Docker image sets `/data/import-queue.json`. |
| `MAM_BASE_URL`, `MAM_SEEDBOX_URL` | no | Override MAM endpoints (used by tests). |
| `MAM_KEEPALIVE_DISABLED` | no | `true` disables the twice-daily server-side session refresh. |

### API

| Endpoint | Description |
| --- | --- |
| `GET /api/search?q=…&start=0&sort=seeds&lang=en&category=audiobook` | One MAM page: `{ books, hasMore, totalResults }` |
| `POST /api/grab` `{ torrentUrl, category }` | Send a MAM download link to the download client: `{ success, message, duplicate, importQueued }` |
| `GET /api/imports` / `POST /api/imports` | Library import queue; `POST` checks the client now and copies finished downloads |
| `POST /api/mam-keepalive` | Refresh the MAM session (header `x-mam-token` to check your own) |
| `GET /api/status` | Readiness and configuration summary (never includes secrets) |

Errors are always `{ error, code, hint? }`.

## Development

```bash
npm run lint        # ESLint
npm run typecheck   # tsc --noEmit
npm test            # unit tests (Vitest)
npm run build       # production build
npm run test:e2e    # Playwright e2e against the production build + mock backend
npm run check       # all of the above, in CI order
```

### Testing philosophy

**There is no such thing as a flaky test.** Tests in CI must pass reliably; if one fails intermittently, it has a race, and the race gets fixed. Retries are disabled everywhere and must stay disabled. Tests never need network access or credentials.

### Mock backend

`tests/mock/mock-backend.mjs` is a dependency-free fake of MAM's search, keepalive and torrent-download endpoints, Transmission's RPC and Deluge's Web UI JSON-RPC, built from real (sanitised) MAM responses. It is what CI runs against, and what `npm run dev:mock` / `npm run start:mock` use. Query behaviours (`project hail mary`, `dune`, `nothing here`, `slow …`, `gated …`, `boom …`) are documented in [AGENTS.md](AGENTS.md).

### CI

`.github/workflows/ci.yml` runs lint, typecheck, unit tests, the production build and the Playwright suite on every push and pull request, then builds and publishes the multi-arch Docker image to `ghcr.io/<owner>/bookgrab` on `main` and tags. The image only publishes if every test passed.

See [AGENTS.md](AGENTS.md) for the architecture, the explicit state machines, and the rules for changing this codebase.

## Technologies

- Next.js 16 (App Router, Turbopack), React 19, TypeScript
- MyAnonyMouse JSON search API, Transmission RPC, Deluge Web UI JSON-RPC
- Vitest, Playwright

## Limitations

- Only works with MyAnonyMouse as the content source
- Requires a Transmission or Deluge client for downloads
- No library management, just search, download and (optionally) copy into a library import folder
- A single search loads at most 500 results; refine the query to see more
