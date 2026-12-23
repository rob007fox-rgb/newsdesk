// Saves every Google News feed listed in newsdesk.html into feeds/<id>.json, because Google News
// turns away the free relays the page would otherwise use (HTTP 429). Node 20+, no packages.
// The file name is an FNV-1a hash of the feed address; newsdesk.html computes the same hash.
import { readFile, writeFile, readdir, rm, mkdir } from "node:fs/promises";
const OUT = "feeds";
export const feedId = url => { let h = 0x811c9dc5; for (let i = 0; i < url.length; i++){ h ^= url.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, "0"); };
const decode = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
const pick = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`)); return m ? decode(m[1]) : ""; };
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
const urls = [...new Set([...html.matchAll(/url: "(https:\/\/news\.google\.com\/rss\/[^"]+)"/g)].map(m => m[1]))];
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
      const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (newsdesk feed cache)", "accept": "application/rss+xml, application/xml" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const items = parse(await r.text());
      if (!items.length) throw new Error("no items");
      await writeFile(`${OUT}/${file}`, JSON.stringify({ url, items }));
      ok++; break;
    } catch (e){ console.log("retry", url.slice(0, 80), e.message); }   // after the last try, the previous copy stays
  }
  await sleep(4000);
}
for (const f of await readdir(OUT)) if (!keep.has(f)) await rm(`${OUT}/${f}`);
console.log(`saved ${ok} of ${urls.length} Google News feeds`);
