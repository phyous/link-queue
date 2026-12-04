# Link Queue

A reading queue for links you email yourself.

Sharing a link to your own address is the one "save for later" button every phone app has. Link Queue turns that habit into a list: a small server sweeps your Gmail every ten minutes for self-sent links, fetches a title and summary for each, and serves a phone-friendly page where every link is unread, reading or read.

It is two files: `main.ts` (a Deno 2 server) and `index.html` (the page). The data is one JSON file.

## How it works

**`main.ts`**

- `Deno.serve` listens on `127.0.0.1:8804` and serves `index.html`, `apple-touch-icon.png` and a JSON API.
- `Deno.cron` runs `sweep()` every ten minutes, and once at start-up. The sweep searches Gmail for `from:me to:me newer_than:2d`, reads each message it has not seen, and pulls out the URLs. A message counts as a link share only if what is left after removing the URLs is 600 characters or less; longer mail is treated as a note to yourself and skipped.
- Each URL is normalized (tracking parameters dropped, `twitter.com` mapped to `x.com`), de-duplicated against the queue, and enriched:
  - X posts go through `api.fxtwitter.com` for the author, text, like count, photos, video and any links inside the post. A post with video gets an inline player.
  - Everything else is fetched once and its `og:`/`twitter:` meta tags and `<title>` are read.
  - If the source cannot be reached the link is kept anyway, with the error recorded.
- The queue is stored in `data/links.json`, written with a temp file and rename.

**`index.html`**

One page, no build step, no dependencies beyond two web fonts. Links are grouped by the day you sent them, with a contents list (a bottom sheet on phones), an unread/reading/read switch on each card, a notes field, light and dark themes, and a paste-a-link box. Opening a link marks it "reading". Videos remember where you stopped and how fast you like to watch. The page polls the API every 20 seconds.

**API**

```
GET    /api/links               -> {links, meta}
POST   /api/links               {url, subject?, sent_at?, msg_id?, note?, status?}
PATCH  /api/links/<id>          {status?, note?, progress?, title?, summary?}
DELETE /api/links/<id>
POST   /api/links/<id>/refresh  re-run enrichment
POST   /api/sweep               run the Gmail sweep now
```

`status` is `unread`, `reading` or `read`.

## Requirements

- [Deno](https://deno.com) 2.
- For the Gmail sweep: a Google OAuth token file with the `gmail.readonly` scope, in the "authorized user" JSON format that Google's client libraries write (`token`, `expiry`, `refresh_token`, `client_id`, `client_secret`, `token_uri`). The server only reads this file. It refreshes access tokens in memory and never writes them back.

Without a token file everything else still works; the sweep records an error and you add links by pasting them or through the API.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8804` | Port to listen on (always on `127.0.0.1`). |
| `GOOGLE_TOKEN_FILE` | `./google_token.json` next to `main.ts` | The OAuth token file. |
| `SWEEP_QUERY` | `from:me to:me newer_than:2d` | Gmail search used by the sweep. Add `-subject:(...)` terms to skip automated mail you send yourself. |

## Running it

```sh
cp data/links.example.json data/links.json    # optional: two made-up entries to look at
deno run --unstable-cron --allow-net --allow-env=PORT,SWEEP_QUERY,GOOGLE_TOKEN_FILE \
  --allow-read=. --allow-write=./data main.ts
```

Open http://127.0.0.1:8804/.

To keep it running on a Mac, `launchd/com.example.link-queue.plist` is a LaunchAgent template; the comment at its top says what to change.

The page sets `<base href="/links/">`, and the server ignores a leading `/links` in request paths, so the same files work at the root of `127.0.0.1:8804` and behind a reverse proxy that mounts them at `/links`. To mount it anywhere else, change the `<base>` tag.

## What is not included

- `data/links.json`, the actual reading list. `data/links.example.json` is made-up sample data in the same shape.
- The Google token file, and any tooling for creating one.
- Whatever you put in front of it for remote access.

## Notes

- **There is no login.** The server binds to localhost and trusts every request, including `DELETE`. To reach it from a phone, put it behind something that does the authenticating, such as a private VPN or an authenticating proxy. Do not expose the port directly.
- **Deleting a recent link does not stick.** The sweep only remembers a message through the link it created. Delete a link whose email is less than two days old and the next sweep adds it back. Mark it read instead.
- **Skipped mail is re-read every sweep.** For the same reason, a self-sent message with no URL, or with too much prose, is fetched again every ten minutes until it ages out of the two-day window. At one person's volume this does not matter.
- **URL clean-up is blunt.** `normalize()` drops `utm_*` plus `s`, `t`, `si`, `ref` and `ref_src` from every URL. That removes share-tracking from X and YouTube links, and also removes a YouTube `t=` timestamp.
- **X enrichment leans on a third-party service.** `api.fxtwitter.com` is unofficial and unauthenticated. If it changes or goes away, X links fall back to a bare URL with an `enrich_error`; the rest keeps working.
- **One JSON file is the database.** Every write re-reads the file, changes it and renames a temp file into place, all synchronously, so requests cannot interleave. That is fine for one user and a few hundred links and would not be for more.
