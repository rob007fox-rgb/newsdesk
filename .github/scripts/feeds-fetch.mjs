// Saves every Google News feed in newsdesk.html, plus any source marked `save: true`, into feeds/<id>.json,
// because those sites turn away the free relays the page would otherwise use (HTTP 429).
// feeds/index.json lists the saved addresses so the page knows to read them here. Node 20+, no packages.
// The file name is an FNV-1a hash of the feed address; newsdesk.html computes the same hash.
import { readFile, writeFile, readdir, rm, mkdir } from "node:fs/promises";
const OUT = "feeds";
const sleep = ms => new Promise(s => setTimeout(s, ms));
export const feedId = url => { let h = 0x811c9dc5; for (let i = 0; i < url.length; i++){ h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, "0"); };
const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
const pick = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`)); return m ? decode(m[1]) : ""; };
const text = s => decode(decode(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const attr = (xml, tag, name) => { const m = xml.match(new RegExp(`<${tag}\\b[^>]*\\b${name}="([^"]*)"`)); return m ? decode(m[1]) : ""; };
// Any RSS or Atom feed, in the same shape the page's own parser produces.
function parseAny(xml){
  let nodes = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(m => m[1]), atom = false;
  if (!nodes.length){ nodes = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)].map(m => m[1]); atom = true; }
  return nodes.slice(0, 40).map(it => {
    let link = "";
    if (atom){ const ls = [...it.matchAll(/<link\b([^>]*)\/?>/g)].map(m => m[1]); const alt = ls.find(l => !/rel="/.test(l) || /rel="alternate"/.test(l)) || ls[0] || ""; const m = alt.match(/href="([^"]*)"/); link = m ? decode(m[1]) : ""; }
    else link = pick(it, "link") || pick(it, "guid");
    const raw = pick(it, "description") || pick(it, "summary") || pick(it, "content"), enc = pick(it, "content:encoded");
    let img = attr(it, "media:content", "url") || attr(it, "media:thumbnail", "url");
    if (!img && /<enclosure\b[^>]*type="image/.test(it)) img = attr(it, "enclosure", "url");
    if (!img){ const m = (enc + raw).match(/<img[^>]+src=["']([^"']+)["']/i); if (m) img = decode(m[1]); }
    const cats = [...it.matchAll(/<category\b([^>]*)(?:\/>|>([\s\S]*?)<\/category>)/g)].map(m => (m[2] ? decode(m[2]) : (m[1].match(/term="([^"]*)"/) || [])[1] || "").trim()).filter(Boolean).slice(0, 12);
    const date = pick(it, "pubDate") || pick(it, "dc:date") || pick(it, "published") || pick(it, "updated");
    return { title: text(pick(it, "title")), link: link.trim(), desc: text(raw).slice(0, 320), img, t: Date.parse(date) || 0, via: "", viaUrl: "", cats };
  }).filter(i => i.title && /^https?:\/\//.test(i.link));
}
function parse(xml){
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 30).map(([, it]) => {
    const src = it.match(/<source(?:\s+url="([^"]*)")?[^>]*>([\s\S]*?)<\/source>/);
    const via = src ? decode(src[2]) : "", viaUrl = src ? decode(src[1] || "") : "";
    let title = pick(it, "title");
    if (via && title.endsWith(" - " + via)) title = title.slice(0, -(via.length + 3));
    return { title, link: pick(it, "link"), desc: "", img: "", t: Date.parse(pick(it, "pubDate")) || 0, via, viaUrl, cats: [] };
  }).filter(i => i.title && /^https?:\/\//.test(i.link));
}
// Google News items link to news.google.com/rss/articles/<id>, which only redirects to the publisher and
// sometimes shows Google's "unusual traffic" page instead. Resolve each to the publisher's own address once,
// keep the answers in feeds/links.json, and reuse them on later runs.
const LINKS = `${OUT}/links.json`;
let links = {};
try { links = JSON.parse(await readFile(LINKS, "utf8")); } catch {}
const articleId = link => { const m = link.match(/^https:\/\/news\.google\.com\/(?:rss\/)?articles\/([^?#/]+)/); return m ? m[1] : ""; };
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
// Older ids carry the address inside the base64 text itself.
function decodeOld(id){
  try {
    const bin = Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
    const m = bin.match(/https?:\/\/[\x21-\x7e]+/);
    if (m && !/news\.google\.com/.test(m[0])) return m[0].replace(/[\x00-\x20\x7f-\xff].*$/, "");
  } catch {}
  return "";
}
// Newer ids need Google's own lookup: read the article page's signature and timestamp, then ask batchexecute.
async function decodeNew(id){
  const page = await fetch(`https://news.google.com/rss/articles/${id}`, { headers: { "user-agent": UA } });
  if (!page.ok) throw new Error("HTTP " + page.status);
  const h = await page.text();
  const sg = (h.match(/data-n-a-sg="([^"]+)"/) || [])[1], ts = (h.match(/data-n-a-ts="([^"]+)"/) || [])[1];
  if (!sg || !ts) throw new Error("no signature");
  const inner = JSON.stringify(["garturlreq", [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts), sg]);
  const body = "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", inner, null, "generic"]]]));
  const r = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", { method: "POST", headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" }, body });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const out = await r.text();
  const chunk = out.split("\n\n")[1];
  const url = JSON.parse(JSON.parse(chunk)[0][2])[1];
  if (!/^https?:\/\//.test(url) || /news\.google\.com/.test(url)) throw new Error("no url");
  return url;
}
let resolvedNow = 0, lookups = 0, misses = 0;
const MAX_LOOKUPS = 40;   // per run: Google starts refusing after a burst, so a backlog clears over several runs
async function resolveLinks(items){
  for (const it of items){
    const id = articleId(it.link); if (!id) continue;
    if (links[id]){ it.link = links[id]; continue; }
    let url = decodeOld(id);
    if (!url && lookups < MAX_LOOKUPS){
      lookups++;
      try { url = await decodeNew(id); misses = 0; } catch (e){ if (/HTTP 429/.test(e.message) || ++misses >= 4) lookups = MAX_LOOKUPS; }   // refused: stop until next run
      await sleep(1200);
    }
    if (url){ links[id] = url; it.link = url; resolvedNow++; }
  }
}
const html = await readFile("newsdesk.html", "utf8");
const google = [...new Set([...html.matchAll(/url: "(https:\/\/news\.google\.com\/rss\/[^"]+)"/g)].map(m => m[1]))];
const marked = [...new Set([...html.matchAll(/url: "([^"]+)"[^}\n]*\bsave: true\b/g)].map(m => m[1]))].filter(u => !google.includes(u));
const urls = [...google, ...marked];
await mkdir(OUT, { recursive: true });
const keep = new Set(); let ok = 0;
const have = new Set(await readdir(OUT));
urls.sort((a, b) => have.has(feedId(a) + ".json") - have.has(feedId(b) + ".json"));   // feeds with no saved copy go first
for (const url of urls){
  const file = feedId(url) + ".json"; keep.add(file);
  for (const wait of [0, 15000, 40000]){        // Google News answers HTTP 429 when asked too fast: back off and retry
    if (wait) await sleep(wait);
    try {
      const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 newsdesk-feed-cache", "accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const body = await r.text();
      const items = google.includes(url) ? parse(body) : parseAny(body);
      if (!items.length) throw new Error("no items");
      if (google.includes(url)) await resolveLinks(items);
      await writeFile(`${OUT}/${file}`, JSON.stringify({ url, items }));
      ok++; break;
    } catch (e){
      console.log("retry", url.slice(0, 80), e.message);   // after the last try, the previous copy stays
      if (!google.includes(url) && !/HTTP 429/.test(e.message)) break;   // other sites: only a rate limit is worth waiting for
    }
  }
  await sleep(google.includes(url) ? 4000 : 500);
}
keep.add("index.json"); keep.add("links.json");
// Keep only answers for articles still in some saved feed, so links.json stays small.
const live = new Set();
for (const f of await readdir(OUT)){
  if (!/^[0-9a-f]{8}\.json$/.test(f) || !keep.has(f)) continue;
  try { for (const it of JSON.parse(await readFile(`${OUT}/${f}`, "utf8")).items || []){ for (const [id, u] of Object.entries(links)) if (u === it.link) live.add(id); } } catch {}
}
for (const id of Object.keys(links)) if (!live.has(id)) delete links[id];
await writeFile(LINKS, JSON.stringify(links));
for (const f of await readdir(OUT)) if (!keep.has(f)) await rm(`${OUT}/${f}`);
const saved = new Set(await readdir(OUT));
await writeFile(`${OUT}/index.json`, JSON.stringify({ urls: urls.filter(u => saved.has(feedId(u) + ".json")) }));
console.log(`saved ${ok} of ${urls.length} feeds (${google.length} Google News, ${marked.length} marked); resolved ${resolvedNow} new article links (${lookups} lookups), ${Object.keys(links).length} known`);
