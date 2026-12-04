// Link queue: links you email yourself, with read tracking.
//
// Serves index.html + a small JSON API on 127.0.0.1:8804 (also works mounted
// under /links behind a reverse proxy)
// and sweeps Gmail every 10 minutes for new self-sent links via Deno.cron.
//
//   GET    /api/links               -> {links, meta}
//   POST   /api/links               {url, subject?, sent_at?, msg_id?, note?, status?}
//                                   dedupes on msg_id or normalized url; enriches
//   PATCH  /api/links/<id>          {status?, note?, progress?, title?, summary?}
//   DELETE /api/links/<id>
//   POST   /api/links/<id>/refresh  re-run enrichment
//   POST   /api/sweep               run the Gmail sweep now
//
// Gmail access uses a Google OAuth token file in the "authorized user" format
// (GOOGLE_TOKEN_FILE, default ./google_token.json). It is read-only here: access
// tokens are refreshed in memory and never written back, so the file can be
// shared with whatever tool created it and that tool stays its sole owner.

const ROOT = new URL(".", import.meta.url).pathname;
const DATA = `${ROOT}data/links.json`;
const TOKEN_FILE = Deno.env.get("GOOGLE_TOKEN_FILE") ?? `${ROOT}google_token.json`;
const PORT = Number(Deno.env.get("PORT") ?? 8804);
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36";
const STATUSES = new Set(["unread", "reading", "read"]);
// Gmail search for self-sent mail. Add exclusions for automated mail you send yourself,
// e.g. SWEEP_QUERY='from:me to:me newer_than:2d -subject:("Daily digest" OR "Backup report")'
const SWEEP_QUERY = Deno.env.get("SWEEP_QUERY") ?? "from:me to:me newer_than:2d";
// Self-sent link shares are a URL and a few words; longer bodies are reports/notes.
const MAX_PROSE_CHARS = 600;

type Link = Record<string, any> & { id: string; url: string; status: string; sent_at: string };
type DB = { links: Link[]; meta?: Record<string, any> };

// --- storage (sync read-modify-write, so concurrent requests can't interleave) ---

function load(): DB {
  try {
    return JSON.parse(Deno.readTextFileSync(DATA));
  } catch {
    return { links: [] };
  }
}

function save(db: DB) {
  const tmp = DATA + ".tmp";
  Deno.writeTextFileSync(tmp, JSON.stringify(db, null, 2));
  Deno.renameSync(tmp, DATA);
}

function update(fn: (db: DB) => void): DB {
  const db = load();
  fn(db);
  save(db);
  return db;
}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

// --- urls ---

const DROP_PARAMS = new Set(["s", "t", "si", "ref", "ref_src"]);

function normalize(raw: string): string {
  const u = new URL(raw.trim());
  let host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (["twitter.com", "mobile.twitter.com", "mobile.x.com"].includes(host)) host = "x.com";
  const params = [...u.searchParams].filter(([k]) => !(k.startsWith("utm_") || DROP_PARAMS.has(k)));
  const q = new URLSearchParams(params).toString();
  return `https://${host}${u.port ? ":" + u.port : ""}${u.pathname.replace(/\/+$/, "")}${q ? "?" + q : ""}`;
}

function extractUrls(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"'()\[\]]+/g) ?? [];
  return [...new Set(found.map((u) => u.replace(/[.,;:!?]+$/, "")))];
}

// --- enrichment ---

async function fetchText(url: string, timeoutMs = 12000): Promise<string> {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Accept-Language": "en" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.text()).slice(0, 600_000);
}

const unescapeHtml = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

function meta(doc: string, ...names: string[]): string | undefined {
  for (const n of names) {
    const e = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = doc.match(new RegExp(`<meta[^>]+(?:property|name)=["']${e}["'][^>]+content=["']([^"']*)`, "i")) ??
      doc.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${e}["']`, "i"));
    if (m) return unescapeHtml(m[1]).trim();
  }
}

async function enrichX(link: Link) {
  const m = link.url.match(/^https:\/\/x\.com\/([^/]+)\/status\/(\d+)/);
  if (!m) return;
  const t = JSON.parse(await fetchText(`https://api.fxtwitter.com/${m[1]}/status/${m[2]}`)).tweet;
  const a = t.author ?? {};
  Object.assign(link, {
    kind: "x",
    author: a.name,
    handle: a.screen_name,
    avatar: a.avatar_url,
    posted_at: t.created_at,
    text: t.text ?? "",
    likes: t.likes,
  });
  if (t.article) {
    link.title = t.article.title;
    link.summary = t.article.preview_text;
  }
  if (!link.title) {
    const first = (t.text ?? "").trim().split("\n")[0];
    link.title = first.length > 110 ? first.slice(0, 110) + "…" : first;
  }
  const vids = t.media?.videos ?? [];
  if (vids.length) {
    const v = vids[0];
    // ~720p is plenty for a talk and streams quickly to a phone
    const mp4s = (v.formats ?? []).filter((f: any) => f.container === "mp4")
      .sort((x: any, y: any) => Math.abs((x.bitrate ?? 0) - 2_200_000) - Math.abs((y.bitrate ?? 0) - 2_200_000));
    link.video = { src: mp4s[0]?.url ?? v.url, poster: v.thumbnail_url, duration: v.duration };
    link.kind = "video";
  }
  const photos = t.media?.photos ?? [];
  if (photos.length) link.image = photos[0].url;
  // outbound links inside the tweet (e.g. a blog post) are often the real content
  const outs = extractUrls(t.text ?? "").filter((u) => !u.includes("x.com") && !u.includes("t.co"));
  if (outs.length) link.outlinks = outs;
}

async function enrichPage(link: Link) {
  const doc = await fetchText(link.url);
  let title = meta(doc, "og:title", "twitter:title");
  if (!title) {
    const m = doc.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    title = m ? unescapeHtml(m[1]).trim() : undefined;
  }
  link.kind ??= "page";
  if (title && !link.title) link.title = title.replace(/\s+/g, " ");
  link.summary ||= meta(doc, "og:description", "description", "twitter:description");
  link.image ||= meta(doc, "og:image", "twitter:image");
  link.site = meta(doc, "og:site_name");
}

async function enrich(link: Link) {
  const host = new URL(link.url).hostname;
  link.host = host;
  try {
    if (host === "x.com") await enrichX(link);
    else {
      if (host.endsWith("youtube.com") || host === "youtu.be") link.kind = "youtube";
      await enrichPage(link);
    }
    delete link.enrich_error;
  } catch (e) {
    // keep the link even if the source is unreachable
    link.enrich_error = String(e).slice(0, 200);
  }
  link.kind ??= "page";
  link.title ||= link.subject || link.url;
  link.enriched_at = now();
}

async function addLink(b: Record<string, any>): Promise<{ link: Link; duplicate: boolean }> {
  const url = normalize(b.url);
  const existing = load().links.find((l) => l.url === url || (b.msg_id && l.msg_id === b.msg_id));
  if (existing) return { link: existing, duplicate: true };
  const link: Link = {
    id: crypto.randomUUID().replaceAll("-", "").slice(0, 10),
    url,
    subject: b.subject,
    sent_at: b.sent_at || now(),
    msg_id: b.msg_id,
    note: b.note || "",
    status: STATUSES.has(b.status) ? b.status : "unread",
    added_at: now(),
  };
  await enrich(link);
  if (link.status === "read") link.read_at = now();
  let dup: Link | undefined;
  update((db) => {
    // re-check: a concurrent add may have landed while we were enriching
    dup = db.links.find((l) => l.url === url || (link.msg_id && l.msg_id === link.msg_id));
    if (!dup) db.links.push(link);
  });
  return dup ? { link: dup, duplicate: true } : { link, duplicate: false };
}

// --- gmail sweep ---

let cachedToken: { token: string; expires: number } | undefined;

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.token;
  const t = JSON.parse(await Deno.readTextFile(TOKEN_FILE));
  // the tool that owns this file may refresh it itself; use its token while it's still fresh
  const fileExpiry = t.expiry ? Date.parse(t.expiry) : 0;
  if (t.token && fileExpiry > Date.now() + 60_000) {
    cachedToken = { token: t.token, expires: fileExpiry };
    return t.token;
  }
  const r = await fetch(t.token_uri ?? "https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: t.client_id,
      client_secret: t.client_secret,
      refresh_token: t.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`token refresh failed: ${j.error ?? r.status}`);
  cachedToken = { token: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

async function gmail(path: string): Promise<any> {
  const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { Authorization: `Bearer ${await accessToken()}` },
  });
  if (!r.ok) throw new Error(`gmail ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const b64url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

function bodyText(part: any): { plain: string; html: string } {
  let plain = "", html = "";
  const walk = (p: any) => {
    if (p.body?.data) {
      if (p.mimeType === "text/plain") plain += b64url(p.body.data);
      else if (p.mimeType === "text/html") html += b64url(p.body.data);
    }
    (p.parts ?? []).forEach(walk);
  };
  walk(part);
  return { plain, html };
}

let sweeping = false;

async function sweep(): Promise<{ added: string[]; checked: number }> {
  if (sweeping) return { added: [], checked: 0 };
  sweeping = true;
  const added: string[] = [];
  let checked = 0;
  try {
    const list = await gmail(`messages?maxResults=50&q=${encodeURIComponent(SWEEP_QUERY)}`);
    const known = new Set(load().links.map((l) => l.msg_id).filter(Boolean));
    for (const { id } of list.messages ?? []) {
      if (known.has(id)) continue;
      checked++;
      const msg = await gmail(`messages/${id}?format=full`);
      const headers = Object.fromEntries((msg.payload?.headers ?? []).map((h: any) => [h.name.toLowerCase(), h.value]));
      const { plain, html } = bodyText(msg.payload ?? {});
      const text = plain || html.replace(/<[^>]+>/g, " ") || msg.snippet || "";
      const urls = extractUrls(text);
      if (!urls.length) continue;
      const prose = urls.reduce((s, u) => s.replaceAll(u, ""), text).replace(/\s+/g, " ").trim();
      if (prose.length > MAX_PROSE_CHARS) continue; // a report or note, not a link share
      const sent_at = new Date(Number(msg.internalDate)).toISOString().replace(/\.\d+Z$/, "Z");
      for (const [i, url] of urls.entries()) {
        const r = await addLink({ url, subject: headers.subject, sent_at, msg_id: i === 0 ? id : undefined });
        if (!r.duplicate) added.push(r.link.title);
      }
    }
    update((db) => (db.meta = { ...db.meta, last_sweep: { at: now(), added: added.length, checked } }));
    console.log(`${now()} sweep: checked ${checked}, added ${added.length}`);
  } catch (e) {
    update((db) => (db.meta = { ...db.meta, last_sweep: { at: now(), error: String(e).slice(0, 300) } }));
    console.error(`${now()} sweep failed:`, e);
  } finally {
    sweeping = false;
  }
  return { added, checked };
}

// --- http ---

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

async function handle(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/links(?=\/|$)/, ""); // tolerate an unstripped mount prefix
  const parts = path.split("/").filter(Boolean);
  const m = req.method;

  if (m === "GET" && (parts.length === 0 || (parts.length === 1 && parts[0] === "index.html"))) {
    return new Response(await Deno.readFile(`${ROOT}index.html`), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if (m === "GET" && parts.length === 1 && parts[0] === "apple-touch-icon.png") {
    return new Response(await Deno.readFile(`${ROOT}apple-touch-icon.png`), {
      headers: { "Content-Type": "image/png", "Cache-Control": "max-age=86400" },
    });
  }
  if (parts[0] !== "api") return json({ error: "not found" }, 404);

  if (parts[1] === "sweep" && m === "POST") return json(await sweep());
  if (parts[1] !== "links") return json({ error: "not found" }, 404);
  const id = parts[2];

  if (!id && m === "GET") return json(load());
  if (!id && m === "POST") {
    const b = await req.json().catch(() => ({}));
    if (!b.url) return json({ error: "url required" }, 400);
    try {
      const r = await addLink(b);
      return json(r, r.duplicate ? 200 : 201);
    } catch (e) {
      return json({ error: String(e) }, 400);
    }
  }
  if (id && parts[3] === "refresh" && m === "POST") {
    const link = load().links.find((l) => l.id === id);
    if (!link) return json({ error: "no such link" }, 404);
    await enrich(link);
    update((db) => (db.links = db.links.map((l) => (l.id === id ? link : l))));
    return json({ link });
  }
  if (id && m === "PATCH") {
    const b = await req.json().catch(() => ({}));
    let found: Link | undefined;
    update((db) => {
      found = db.links.find((l) => l.id === id);
      if (!found) return;
      if (STATUSES.has(b.status) && b.status !== found.status) {
        found.status = b.status;
        found.read_at = b.status === "read" ? now() : null;
      }
      for (const k of ["note", "progress", "title", "summary"]) if (k in b) found[k] = b[k];
    });
    return found ? json({ link: found }) : json({ error: "no such link" }, 404);
  }
  if (id && m === "DELETE") {
    update((db) => (db.links = db.links.filter((l) => l.id !== id)));
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

Deno.mkdirSync(`${ROOT}data`, { recursive: true });
try {
  Deno.statSync(DATA);
} catch {
  save({ links: [] });
}

Deno.cron("inbox sweep", "*/10 * * * *", async () => { await sweep(); });
Deno.serve({ hostname: "127.0.0.1", port: PORT, onListen: () => console.log(`${now()} listening on :${PORT}`) }, handle);
sweep(); // catch up on anything sent while the service was down
