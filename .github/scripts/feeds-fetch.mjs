// Saves every Google News feed in newsdesk.html, plus any source marked `save: true`, into feeds/<id>.json,
// because those sites turn away the free relays the page would otherwise use (HTTP 429).
// feeds/index.json lists the saved addresses so the page knows to read them here. Node 20+, no packages.
// The file name is an FNV-1a hash of the feed address; newsdesk.html computes the same hash.
import { readFile, writeFile, readdir, rm, mkdir } from "node:fs/promises";
const OUT = "feeds";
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
const html = await readFile("newsdesk.html", "utf8");
const google = [...new Set([...html.matchAll(/url: "(https:\/\/news\.google\.com\/rss\/[^"]+)"/g)].map(m => m[1]))];
const marked = [...new Set([...html.matchAll(/url: "([^"]+)"[^}\n]*\bsave: true\b/g)].map(m => m[1]))].filter(u => !google.includes(u));
const urls = [...google, ...marked];
await mkdir(OUT, { recursive: true });
const keep = new Set(); let ok = 0;
const sleep = ms => new Promise(s => setTimeout(s, ms));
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
      await writeFile(`${OUT}/${file}`, JSON.stringify({ url, items }));
      ok++; break;
    } catch (e){
      console.log("retry", url.slice(0, 80), e.message);   // after the last try, the previous copy stays
      if (!google.includes(url) && !/HTTP 429/.test(e.message)) break;   // other sites: only a rate limit is worth waiting for
    }
  }
  await sleep(google.includes(url) ? 4000 : 500);
}
keep.add("index.json");
for (const f of await readdir(OUT)) if (!keep.has(f)) await rm(`${OUT}/${f}`);
const saved = new Set(await readdir(OUT));
await writeFile(`${OUT}/index.json`, JSON.stringify({ urls: urls.filter(u => saved.has(feedId(u) + ".json")) }));
console.log(`saved ${ok} of ${urls.length} feeds (${google.length} Google News, ${marked.length} marked)`);
