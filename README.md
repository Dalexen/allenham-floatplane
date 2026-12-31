# Floatplane Downloader for Jellyfin

Codename Allenham. Downloads videos from the [Floatplane](https://www.floatplane.com)
channels you subscribe to, and names and describes them so
[Jellyfin](https://jellyfin.org) shows each channel as a TV show. You run it
from a web page.

**This is a changed copy (a fork, started in December 2026) of
[Inrixia/Floatplane-Downloader](https://github.com/Inrixia/Floatplane-Downloader)**,
which does the same for Plex, from the command line. The Floatplane side is
Inrixia's work, and so is the [library](https://github.com/Inrixia/floatplaneAPI.ts)
that talks to Floatplane: if this is useful to you, thank them
([sponsor page](https://github.com/sponsors/Inrixia)). Problems with this
version belong [here](https://github.com/Dalexen/allenham-floatplane/issues), not there.

It isn't made by, or connected with, Floatplane, Linus Media Group or Jellyfin.
You need your own Floatplane subscription; keep the videos to yourself.

## What it does

- **Channels**: tick the ones to follow. New videos are downloaded as they come
  out, with older ones too if you like (the latest 5, 25, 100, or everything).
  Nothing is downloaded from a channel until you tick it.
- **Browse videos**: look through or search a creator's videos and download the
  ones you pick, or paste a post's address.
- **Downloads**: progress, speed and time left; pause, stop, try again, or
  delete finished videos.
- Quality up to 4K, a speed limit, captions, and "delete after" a week, month...
- Downloads wait when the server's disk is nearly full.
- **Sign in to Floatplane on Floatplane's own site**, by approving a code. This
  app never sees your password.
- The pages have their own sign-in, for administrators:
  [Accounts](https://github.com/Dalexen/gracechurch-accounts),
  [WebMail](https://github.com/Dalexen/pemberley-webmail), or a password just
  for this app. Only your home network can reach them, unless you change that.
- Updates itself from this project's releases (Updates page).

## Install on ZimaOS / CasaOS

App Store › Custom install › Import, paste [`zimaos/compose.yaml`](zimaos/compose.yaml),
Install. Set `TZ` to your time zone first. Then open `http://<server>:8101`.

Anywhere else with Docker, the same file works with `docker compose up -d`
after changing the folders under `volumes`.

## Add it to Jellyfin

1. In Jellyfin: **Dashboard › Libraries › Add Media Library**.
2. Content type **Shows**; add the `Floatplane` folder.
3. Leave **Nfo** ticked under metadata readers.
4. Untick all metadata and image downloaders: every video comes with its own
   details, and an online lookup could mix a channel up with a TV show.

```
Floatplane/
  Example Channel/
    tvshow.nfo  poster.jpg  backdrop.jpg
    Season 2026/
      Example Channel - S2026E12231830 - The title.mp4
      Example Channel - S2026E12231830 - The title.nfo
      Example Channel - S2026E12231830 - The title-thumb.jpg
      Example Channel - S2026E12231830 - The title.en.vtt
```

The season is the year, and the episode number is the month, day and time the
video came out, so they're always in order. To use your own poster, replace the
file.

## Settings (environment)

| Variable | Default | |
|---|---|---|
| `WEB_PORT` | `8101` | the pages |
| `DATA_DIR` | `/data` | settings, sign-ins, the queue |
| `MEDIA_DIR` | `/media` | the videos |
| `MEDIA_LABEL` | `Media/Floatplane` | what the pages call that folder |
| `TZ` | | time zone, used in episode numbers |
| `PUID`, `PGID` | | give new files to this user and group |
| `ACCOUNTS_URL` | found by itself | the Accounts app |
| `WEBMAIL_URL` | | sign in with WebMail accounts (without Accounts) |
| `ALLOW_PUBLIC` | `false` | `true` lets addresses outside your home network in |

## What changed from the original

- Jellyfin's layout, `tvshow.nfo`, episode `.nfo` with description and date,
  poster, backdrop and captions, instead of Plex's.
- A web page instead of a settings file and prompts.
- Channels start switched off; the original starts with the latest videos of
  every channel.
- A video only gets its final name once it's complete.
- Left out: Plex, Discord and Telegram messages, the Prometheus statistics
  (including the ones sent to the original's dashboard), and running your own
  command after each video.

## Build and test

```
pnpm install
pnpm run check     # types
pnpm run build     # makes app/server.js
pnpm run test      # needs ffmpeg and openssl
```

The tests run the app against a pretend Floatplane with made-up videos. With
`JELLYFIN_IMAGE=jellyfin/jellyfin:10.11.10` they instead start a real Jellyfin
in Docker and check what it shows.

| | |
|---|---|
| `src/Engine.ts` | sign-in to Floatplane, looking for videos, the queue |
| `src/lib/Video.ts` | downloading one video |
| `src/lib/Attachment.ts` | file names and the list of what's been saved |
| `src/lib/jellyfin.ts` | a show's own files; telling Jellyfin |
| `src/web/` | the pages |

## License

[GNU AGPL v3](LICENSE), like the original. If you let others use a changed
version over a network, offer them its source code too.
