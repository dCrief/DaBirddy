// Builds the shop's crawlable catalog from the live inventory (run by .github/workflows/catalog.yml,
// or by hand: `node scripts/build-catalog.mjs`; CATALOG_SOURCE=<file.json> reads a saved copy of
// /shop-products instead of fetching it).
//
// Writes, all as plain static files GitHub Pages serves:
//   cards/c/<slug>/index.html   a permanent page per card: photos, details, price and Product/Offer
//                               JSON-LD, rendered here so search engines and AI crawlers get the full
//                               page without running JavaScript. A sold card's page stays up for
//                               SOLD_DAYS marked sold; a card whose name changed leaves a redirect.
//   cards/c/catalog.json        what was built (per card: slug, first/last seen, sold date)
//   cards/index.html            between <!--catalog:start--> and <!--catalog:end-->: the grid as plain
//                               links (the shop's JavaScript replaces it), and the ItemList JSON-LD
//   sitemap.xml                 the site's pages plus every card page
//   cards/feeds/google-merchant.xml   Google Merchant Center product feed (RSS 2.0, g: namespace)
//   cards/feeds/chatgpt.json          ChatGPT product feed (OpenAI product feed fields)
//   cards/feeds/products.json         the same cards as simple JSON (for the MCP server and anyone else)
//
// While a card show is running the shop hides every card; nothing is changed then.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = require(path.join(ROOT, 'cards/search.js'))

const SITE = 'https://dabirddy.com'
const API = 'https://fbxrizapfpjyvhxwyweb.supabase.co/functions/v1'
const SOLD_DAYS = 60 // a sold card's page stays up (marked sold) this long
const REDIRECT_DAYS = 90 // an old address after a rename keeps redirecting this long
const MISSING_HOURS = 2 // gone from the shop this long = sold (a card in someone's checkout drops out for a few minutes)
const now = process.env.CATALOG_NOW ? new Date(process.env.CATALOG_NOW) : new Date() // CATALOG_NOW: for trying it out
const today = now.toISOString().slice(0, 10)

const CATEGORY = { single: 'Singles', graded: 'Graded', bundle: 'Bundles', sealed: 'Sealed', other: 'Other' }
const KIND = { single: 'Single card', graded: 'Graded card', bundle: 'Bundle', sealed: 'Sealed product', other: 'Collectible' }
const GOOGLE_CATEGORY = 'Arts & Entertainment > Hobbies & Creative Arts > Collectibles > Collectible Trading Cards'

// The site's own pages, for the sitemap.
const STATIC_PAGES = [
  ['/cards/', 'daily', '1.0'],
  ['/cards/vintage.html', 'monthly', '0.9'],
  ['/cards/reviews.html', 'weekly', '0.7'],
  ['/cards/alerts.html', 'monthly', '0.5'],
  ['/cards/policies.html', 'monthly', '0.5'],
  ['/links/', 'weekly', '0.7'],
  ['/shop/', 'monthly', '0.4'],
  ['/llms.txt', 'monthly', '0.3'],
]

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
const ldJson = (o) => JSON.stringify(o).replace(/</g, '\\u003c')
const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })
const dollars = (cents) => (cents / 100).toFixed(2)
const isVid = (u) => /\.(mp4|m4v|mov|webm)(\?.*)?$/i.test(u)
const sub = (c) => [c.variant, c.set, c.number ? '#' + c.number : null].filter(Boolean).join(' · ')
const write = (rel, text) => {
  const file = path.join(ROOT, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  if (old !== text) fs.writeFileSync(file, text)
}
const hash = (s) => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}
const daysSince = (iso) => (now - new Date(iso)) / 864e5

/** Plain-words description for feeds and meta tags. */
function describe(c) {
  if (c.description && c.description.trim()) return c.description.trim()
  const what = c.category === 'graded' ? 'graded Pokémon card' : c.category === 'sealed' ? 'sealed Pokémon product' : c.category === 'bundle' ? 'Pokémon card bundle' : 'Pokémon card'
  return `${c.title}${c.set ? ` from ${c.set}` : ''}${c.number ? `, #${c.number}` : ''}${c.variant ? ` (${c.variant})` : ''}. A ${what} sold by DaBirddy, with real photos of the exact item. Ships tracked from Maryland, USA.`
}
const condition = (c) => (c.category === 'sealed' ? 'new' : 'used')
const stillPhotos = (c) => (c.photos || []).filter((p) => !isVid(p.full))

function shippingCents(c, ship) {
  if (!ship) return null
  if (c.shipping === 'free') return 0
  if (c.shipping === 'package' || c.category === 'sealed') return ship.package
  if (c.shipping === 'envelope') return ship.envelope
  return c.price < ship.envelopeUnder ? ship.envelope : ship.package
}

function productLd(c, url, sold, ship) {
  const photos = stillPhotos(c).map((p) => p.full)
  const shipCents = sold ? null : shippingCents(c, ship)
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    '@id': url + '#product',
    name: c.title,
    url,
    image: photos.length ? photos : undefined,
    description: describe(c),
    sku: c.stock || c.id,
    category: 'Pokemon Trading Cards > ' + (KIND[c.category] || 'Card'),
    brand: { '@type': 'Brand', name: 'Pokémon' },
    ...(c.number ? { mpn: c.number } : {}),
    offers: {
      '@type': 'Offer',
      url,
      price: dollars(c.price),
      priceCurrency: 'USD',
      availability: sold ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock',
      itemCondition: c.category === 'sealed' ? 'https://schema.org/NewCondition' : 'https://schema.org/UsedCondition',
      seller: { '@type': 'Organization', '@id': SITE + '/#store', name: 'DaBirddy' },
      ...(shipCents != null
        ? {
            shippingDetails: {
              '@type': 'OfferShippingDetails',
              shippingRate: { '@type': 'MonetaryAmount', value: dollars(shipCents), currency: 'USD' },
              shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'US' },
              deliveryTime: {
                '@type': 'ShippingDeliveryTime',
                handlingTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 2, unitCode: 'DAY' },
                transitTime: { '@type': 'QuantitativeValue', minValue: 2, maxValue: 5, unitCode: 'DAY' },
              },
            },
          }
        : {}),
      hasMerchantReturnPolicy:
        c.category === 'sealed'
          ? { '@type': 'MerchantReturnPolicy', applicableCountry: 'US', returnPolicyCategory: 'https://schema.org/MerchantReturnNotPermitted' }
          : {
              '@type': 'MerchantReturnPolicy',
              applicableCountry: 'US',
              returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
              merchantReturnDays: 14,
              returnMethod: 'https://schema.org/ReturnByMail',
            },
    },
  }
}

const PAGE_CSS = `*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0d0d0f;--surface:#17171c;--surface2:#202027;--line:rgba(255,255,255,.07);--line2:rgba(255,255,255,.14);--accent:#ff4d6d;--accent2:#ffd166;--accent3:#4ade80;--text:#f0ede8;--muted:#8d8b93}
body{background:var(--bg);color:var(--text);font-family:'DM Sans',system-ui,sans-serif;min-height:100vh;line-height:1.5}
a{color:inherit}
.top{position:sticky;top:0;z-index:5;background:rgba(13,13,15,.88);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
.top-in{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:12px}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;flex:1}
.brand img{width:32px;height:32px;border-radius:8px;object-fit:cover}
.brand span{font-family:'Bebas Neue',sans-serif;font-size:1.45rem;letter-spacing:2px}
.top a.shop{color:var(--muted);text-decoration:none;font-size:.9rem;font-weight:600}
main{max-width:1080px;margin:0 auto;padding:18px 16px 60px}
.crumbs{font-size:.82rem;color:var(--muted);margin-bottom:14px}
.crumbs a{color:var(--muted)}
.wrap{display:grid;gap:24px}
@media(min-width:820px){.wrap{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);align-items:start}}
.photos{display:grid;gap:10px}
.photos .main{aspect-ratio:3/4;background:radial-gradient(120% 90% at 50% 20%,#26262e 0%,#141418 75%);border:1px solid var(--line);border-radius:16px;overflow:hidden;display:grid;place-items:center}
.photos .main img,.photos .main video{width:100%;height:100%;object-fit:contain;padding:5%}
.thumbs{display:flex;gap:8px;overflow-x:auto}
.thumbs img{flex:none;width:72px;height:96px;object-fit:contain;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:4px}
.kind{font-size:.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
h1{font-size:1.7rem;line-height:1.2;margin:4px 0 6px}
.sub{color:var(--muted)}
.price{font-size:2rem;font-weight:800;color:var(--accent2);margin:14px 0 4px;font-variant-numeric:tabular-nums}
.price s{color:var(--muted);font-size:.55em;font-weight:500;margin-left:8px}
.sold-tag{display:inline-block;background:var(--surface2);border:1px solid var(--line2);border-radius:8px;padding:4px 10px;font-weight:700;font-size:.85rem;margin-top:12px}
.buy{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:52px;margin-top:14px;border-radius:14px;background:var(--accent);color:#fff;font-weight:700;font-size:1.05rem;text-decoration:none}
.buy.ghost{background:var(--surface2);color:var(--text)}
.facts{list-style:none;margin-top:16px;display:grid;gap:8px;color:var(--muted);font-size:.92rem}
.facts b{color:var(--text);font-weight:600}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:.92rem}
th,td{text-align:left;padding:9px 0;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:500;width:38%}
.desc{margin-top:16px;white-space:pre-line}
.more{margin-top:26px;display:flex;gap:14px;flex-wrap:wrap;font-size:.92rem}
footer{max-width:1080px;margin:0 auto;padding:24px 16px 40px;color:var(--muted);font-size:.85rem;border-top:1px solid var(--line)}`

function cardPage(c, url, sold, ship) {
  const photos = stillPhotos(c)
  const videos = (c.photos || []).filter((p) => isVid(p.full))
  const first = photos[0]
  const name = c.title
  const title = `${name}${c.set ? ` – ${c.set}` : ''}${c.number ? ` #${c.number}` : ''}${c.variant ? ` (${c.variant})` : ''} | DaBirddy`
  const description = (sold ? 'Sold. ' : `${money(c.price)}. `) + describe(c)
  const rows = [
    ['Set', c.set],
    ['Card number', c.number ? '#' + c.number : null],
    ['Printing', c.variant],
    ['Type', KIND[c.category]],
    ['Quantity', !sold && c.quantity > 1 ? `${c.quantity} available` : null],
    ['Stock #', c.stock],
  ].filter((r) => r[1])
  const shipCents = shippingCents(c, ship)
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Cards', item: SITE + '/cards/' },
      ...(c.set ? [{ '@type': 'ListItem', position: 2, name: c.set, item: `${SITE}/cards/?set=${encodeURIComponent(c.set)}` }] : []),
      { '@type': 'ListItem', position: c.set ? 3 : 2, name, item: url },
    ],
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description.slice(0, 300))}">
<link rel="canonical" href="${esc(url)}">
${sold ? '<meta name="robots" content="noindex, follow">\n' : ''}<meta property="og:type" content="product">
<meta property="og:site_name" content="DaBirddy">
<meta property="og:title" content="${esc(name)}">
<meta property="og:description" content="${esc(description.slice(0, 300))}">
<meta property="og:url" content="${esc(url)}">
${first ? `<meta property="og:image" content="${esc(first.full)}">\n` : ''}<meta property="product:price:amount" content="${dollars(c.price)}">
<meta property="product:price:currency" content="USD">
<meta property="product:availability" content="${sold ? 'out of stock' : 'in stock'}">
<meta name="theme-color" content="#0d0d0f">
<link rel="icon" type="image/jpeg" href="/logo.jpg">
<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<script type="application/ld+json">${ldJson(productLd(c, url, sold, ship))}</script>
<script type="application/ld+json">${ldJson(crumbs)}</script>
<style>${PAGE_CSS}</style>
</head>
<body>
<header class="top"><div class="top-in">
<a class="brand" href="/cards/"><img src="/logo.jpg" alt=""><span>DaBirddy Cards</span></a>
<a class="shop" href="/cards/">All cards ›</a>
</div></header>
<main>
<nav class="crumbs" aria-label="Breadcrumb"><a href="/cards/">Cards</a>${c.set ? ` › <a href="/cards/?set=${esc(encodeURIComponent(c.set))}">${esc(c.set)}</a>` : ''} › ${esc(name)}</nav>
<div class="wrap">
<section class="photos" aria-label="Photos">
<div class="main">${first ? `<img src="${esc(first.full)}" alt="${esc(name)}${c.set ? ' – ' + esc(c.set) : ''}" id="big">` : videos[0] ? `<video src="${esc(videos[0].full)}" controls playsinline muted></video>` : ''}</div>
${photos.length + videos.length > 1 ? `<div class="thumbs">${photos.map((p, i) => `<img src="${esc(p.grid)}" data-full="${esc(p.full)}" alt="${esc(name)} photo ${i + 1}" loading="lazy">`).join('')}${videos.map((v) => `<video src="${esc(v.full)}" controls playsinline muted preload="none" style="height:96px;border-radius:10px"></video>`).join('')}</div>` : ''}
</section>
<section>
<div class="kind">${esc(KIND[c.category] || 'Pokémon card')}</div>
<h1>${esc(name)}</h1>
${sub(c) ? `<div class="sub">${esc(sub(c))}</div>` : ''}
<div id="state">${
    sold
      ? `<div class="sold-tag">Sold</div><a class="buy ghost" href="/cards/?q=${esc(encodeURIComponent(c.title.replace(/💫SWIRL💫/g, '').trim()))}">See similar cards</a>`
      : `<div class="price">${money(c.price)}${c.listPrice ? `<s>${money(c.listPrice)}</s>` : ''}</div><a class="buy" id="buy" href="/cards/#${esc(c.id)}">Buy now or make an offer</a>`
  }</div>
<ul class="facts">
<li>📷 <b>Real photos</b> of this exact ${c.category === 'sealed' ? 'item' : 'card'}</li>
<li>📦 <b>Tracked shipping</b> from Maryland${shipCents != null ? (shipCents === 0 ? ' · free shipping' : ` · ${money(shipCents)} in the US`) : ''}, usually out in 1–2 business days</li>
<li>↩️ ${c.category === 'sealed' ? '<b>Final sale</b> (sealed product)' : '<b>14-day returns</b>'} · <a href="/cards/policies.html">policies</a></li>
<li>🔒 Secure checkout by Stripe (Apple Pay, Google Pay, cards)</li>
</ul>
${rows.length ? `<table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>` : ''}
${c.description ? `<p class="desc">${esc(c.description)}</p>` : ''}
<div class="more">
${c.set ? `<a href="/cards/?set=${esc(encodeURIComponent(c.set))}">More from ${esc(c.set)}</a>` : ''}
<a href="/cards/">All cards</a>
<a href="/cards/alerts.html">Card alerts</a>
<a href="/cards/reviews.html">Reviews</a>
</div>
</section>
</div>
</main>
<footer>DaBirddy · Vintage &amp; mid-era Pokémon cards · PO Box 3032, Crofton, MD 21114 · <a href="mailto:dabirddy@gmail.com">dabirddy@gmail.com</a></footer>
<script>
(function () {
  var thumbs = document.querySelectorAll('.thumbs img'), big = document.getElementById('big');
  Array.prototype.forEach.call(thumbs, function (t) { t.addEventListener('click', function () { if (big) big.src = t.getAttribute('data-full'); }); });
${
    sold
      ? ''
      : `  // This page is rebuilt every so often; check the shop for the card's current price and whether it's still for sale.
  fetch('${API}/shop-products').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || d.cardsPaused || !d.cards) return;
    var c = d.cards.filter(function (x) { return x.id === ${JSON.stringify(c.id)}; })[0];
    var s = document.getElementById('state');
    if (!c) { s.innerHTML = '<div class="sold-tag">Sold</div><a class="buy ghost" href="/cards/">See all cards</a>'; return; }
    var m = function (v) { return '$' + (v / 100).toLocaleString('en-US', { minimumFractionDigits: v % 100 ? 2 : 0, maximumFractionDigits: 2 }); };
    s.querySelector('.price').innerHTML = m(c.price) + (c.listPrice ? '<s>' + m(c.listPrice) + '</s>' : '');
  }).catch(function () {});
`
  }})();
</script>
</body>
</html>
`
}

function redirectPage(to) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Moved</title><link rel="canonical" href="${esc(to)}"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0; url=${esc(to)}"><script>location.replace(${JSON.stringify(to)})</script></head><body><a href="${esc(to)}">This card moved here</a></body></html>\n`
}

async function load() {
  if (process.env.CATALOG_SOURCE) return JSON.parse(fs.readFileSync(process.env.CATALOG_SOURCE, 'utf8'))
  let err
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${API}/shop-products`, { headers: { 'User-Agent': 'DaBirddy catalog builder' } })
      if (r.ok) return await r.json()
      err = new Error(`shop-products ${r.status}`)
    } catch (e) {
      err = e
    }
    await new Promise((res) => setTimeout(res, 3000 * (i + 1)))
  }
  throw err
}

async function main() {
  const data = await load()
  if (data.cardsPaused) return console.log('Card show running: cards hidden, catalog left as it is.')
  if (data.cardsError || !Array.isArray(data.cards)) throw new Error('No card list in the shop feed')
  const live = data.cards
  const ship = data.shipping ? { envelope: data.shipping.envelope, package: data.shipping.package, envelopeUnder: data.shipping.envelopeUnder } : null
  // An empty shop when there was stock last time is more likely a glitch than a sell-out: change nothing.
  const manifestFile = 'cards/c/catalog.json'
  const manifest = fs.existsSync(path.join(ROOT, manifestFile)) ? JSON.parse(fs.readFileSync(path.join(ROOT, manifestFile), 'utf8')) : { cards: {} }
  const known = manifest.cards
  if (!live.length && Object.values(known).some((m) => !m.soldAt)) return console.log('Shop came back empty; catalog left as it is.')

  const liveIds = new Set(live.map((c) => c.id))
  const keepDirs = new Set()

  // Live cards: page, manifest entry.
  for (const c of live) {
    const slug = S.slug(c)
    const url = `${SITE}/cards/c/${slug}/`
    const html = cardPage(c, url, false, ship)
    const m = known[c.id] ?? { firstSeen: today }
    if (m.slug && m.slug !== slug) (m.moved ??= []).push({ slug: m.slug, until: new Date(now.getTime() + REDIRECT_DAYS * 864e5).toISOString().slice(0, 10) })
    const h = hash(html)
    if (m.hash !== h) m.updated = today
    Object.assign(m, { slug, hash: h, card: c })
    delete m.soldAt
    delete m.missingSince
    known[c.id] = m
    write(`cards/c/${slug}/index.html`, html)
    keepDirs.add(slug)
  }

  // Cards no longer in the shop: sold (after MISSING_HOURS), kept as a sold page for SOLD_DAYS.
  for (const [id, m] of Object.entries(known)) {
    if (liveIds.has(id)) continue
    if (!m.soldAt) {
      m.missingSince ??= now.toISOString()
      if ((now - new Date(m.missingSince)) / 36e5 < MISSING_HOURS) {
        keepDirs.add(m.slug) // leave its page as it is for now
        continue
      }
      m.soldAt = today
      delete m.missingSince
      write(`cards/c/${m.slug}/index.html`, cardPage(m.card, `${SITE}/cards/c/${m.slug}/`, true, ship))
    }
    if (daysSince(m.soldAt) > SOLD_DAYS) {
      delete known[id]
      continue
    }
    keepDirs.add(m.slug)
  }

  // Old addresses of renamed cards redirect to the current page.
  for (const m of Object.values(known)) {
    m.moved = (m.moved ?? []).filter((x) => x.until >= today && x.slug !== m.slug)
    for (const x of m.moved) {
      if (keepDirs.has(x.slug)) continue
      write(`cards/c/${x.slug}/index.html`, redirectPage(`${SITE}/cards/c/${m.slug}/`))
      keepDirs.add(x.slug)
    }
    if (!m.moved.length) delete m.moved
  }

  // Pages no longer wanted (sold long ago, or an expired redirect) go.
  const cdir = path.join(ROOT, 'cards/c')
  for (const d of fs.existsSync(cdir) ? fs.readdirSync(cdir, { withFileTypes: true }) : []) {
    if (d.isDirectory() && !keepDirs.has(d.name)) fs.rmSync(path.join(cdir, d.name), { recursive: true, force: true })
  }

  // Manifest (sorted so unchanged runs produce identical files).
  const sorted = Object.fromEntries(Object.keys(known).sort().map((k) => [k, known[k]]))
  write(manifestFile, JSON.stringify({ about: 'Built by scripts/build-catalog.mjs; do not edit by hand.', cards: sorted }, null, 1) + '\n')

  const pages = live.map((c) => ({ c, url: `${SITE}/cards/c/${S.slug(c)}/`, updated: known[c.id].updated }))

  // Sitemap.
  write(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${STATIC_PAGES.map(([p, f, pr]) => `  <url><loc>${SITE}${p}</loc>${p === '/cards/' ? `<lastmod>${pages.reduce((a, x) => (x.updated > a ? x.updated : a), '2026-12-14')}</lastmod>` : ''}<changefreq>${f}</changefreq><priority>${pr}</priority></url>`).join('\n')}
${pages
  .map(({ c, url, updated }) => {
    const img = stillPhotos(c)[0]
    return `  <url><loc>${xml(url)}</loc><lastmod>${updated}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority>${img ? `<image:image><image:loc>${xml(img.full)}</image:loc></image:image>` : ''}</url>`
  })
  .join('\n')}
</urlset>
`,
  )

  // The shop page: plain links to every card (replaced by the shop's JavaScript) + ItemList JSON-LD.
  const indexFile = path.join(ROOT, 'cards/index.html')
  let index = fs.readFileSync(indexFile, 'utf8')
  const newestFirst = [...pages].sort((a, b) => String(b.c.sortAt || b.c.listedAt).localeCompare(String(a.c.sortAt || a.c.listedAt)))
  const grid = `<!--catalog:start-->
  <div class="grid">
${newestFirst
  .map(({ c, url }, i) => {
    const f = (c.photos || [])[0]
    const img = f ? `<img class="front" loading="${i < 8 ? 'eager' : 'lazy'}" decoding="async" src="${esc(isVid(f.full) ? f.full.replace(/\.(mp4|m4v|mov|webm)$/i, '_m.jpg') : f.grid)}" alt="${esc(c.title)}">` : ''
    return `    <a class="tile" href="${esc(url.replace(SITE, ''))}"><div class="shot">${img}</div><div class="tile-body"><div class="t-name">${esc(c.title)}</div>${sub(c) ? `<div class="t-set">${esc(sub(c))}</div>` : ''}<div class="t-price">${money(c.price)}</div></div></a>`
  })
  .join('\n')}
  </div>
  <!--catalog:end-->`
  const list = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'DaBirddy Pokémon cards for sale',
    numberOfItems: pages.length,
    itemListElement: newestFirst.map(({ url }, i) => ({ '@type': 'ListItem', position: i + 1, url })),
  }
  const ld = `<!--catalog-ld:start--><script type="application/ld+json">${ldJson(list)}</script><!--catalog-ld:end-->`
  if (!/<!--catalog:start-->[\s\S]*<!--catalog:end-->/.test(index)) throw new Error('cards/index.html has no catalog markers')
  index = index.replace(/<!--catalog:start-->[\s\S]*<!--catalog:end-->/, () => grid).replace(/<!--catalog-ld:start-->[\s\S]*?<!--catalog-ld:end-->/, () => ld)
  write('cards/index.html', index)

  // Feeds.
  const forSale = newestFirst
  write(
    'cards/feeds/google-merchant.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
<title>DaBirddy Pokémon cards</title>
<link>${SITE}/cards/</link>
<description>Every card for sale at dabirddy.com, updated through the day.</description>
${forSale
  .map(({ c, url }) => {
    const imgs = stillPhotos(c)
    const shipCents = shippingCents(c, ship)
    return `<item>
<g:id>${xml(c.stock || c.id)}</g:id>
<g:title>${xml([c.title.replace(/💫SWIRL💫/g, 'Swirl').trim(), c.set, c.number ? '#' + c.number : '', c.variant].filter(Boolean).join(' ').slice(0, 150))}</g:title>
<g:description>${xml(describe(c).slice(0, 5000))}</g:description>
<g:link>${xml(url)}</g:link>
${imgs[0] ? `<g:image_link>${xml(imgs[0].full)}</g:image_link>\n` : ''}${imgs
      .slice(1, 11)
      .map((p) => `<g:additional_image_link>${xml(p.full)}</g:additional_image_link>\n`)
      .join('')}<g:availability>in_stock</g:availability>
<g:price>${dollars(c.listPrice || c.price)} USD</g:price>
${c.listPrice ? `<g:sale_price>${dollars(c.price)} USD</g:sale_price>\n` : ''}<g:condition>${condition(c)}</g:condition>
<g:brand>Pokémon</g:brand>
<g:identifier_exists>no</g:identifier_exists>
<g:google_product_category>${xml(GOOGLE_CATEGORY)}</g:google_product_category>
<g:product_type>${xml(['Pokémon cards', CATEGORY[c.category], c.set].filter(Boolean).join(' > '))}</g:product_type>
${shipCents != null ? `<g:shipping><g:country>US</g:country><g:price>${dollars(shipCents)} USD</g:price></g:shipping>\n` : ''}</item>`
  })
  .join('\n')}
</channel>
</rss>
`,
  )
  write(
    'cards/feeds/chatgpt.json',
    JSON.stringify(
      forSale.map(({ c, url }) => {
        const imgs = stillPhotos(c)
        const shipCents = shippingCents(c, ship)
        return {
          id: c.stock || c.id,
          title: [c.title.replace(/💫SWIRL💫/g, 'Swirl').trim(), c.set, c.number ? '#' + c.number : '', c.variant].filter(Boolean).join(' ').slice(0, 150),
          description: describe(c).slice(0, 5000),
          link: url,
          product_category: 'Toys & Games > Trading Cards > Pokémon',
          brand: 'Pokémon',
          condition: condition(c),
          ...(imgs[0] ? { image_link: imgs[0].full } : {}),
          ...(imgs.length > 1 ? { additional_image_link: imgs.slice(1).map((p) => p.full) } : {}),
          price: `${dollars(c.listPrice || c.price)} USD`,
          ...(c.listPrice ? { sale_price: `${dollars(c.price)} USD` } : {}),
          availability: 'in_stock',
          inventory_quantity: c.quantity,
          ...(shipCents != null ? { shipping: `US::Standard:${dollars(shipCents)} USD` } : {}),
          seller_name: 'DaBirddy',
          seller_url: `${SITE}/cards/`,
          seller_privacy_policy: `${SITE}/cards/policies.html`,
          seller_tos: `${SITE}/cards/policies.html`,
          return_policy: `${SITE}/cards/policies.html#returns`,
          return_window: c.category === 'sealed' ? 0 : 14,
          enable_search: true,
          enable_checkout: false,
        }
      }),
      null,
      1,
    ) + '\n',
  )
  write(
    'cards/feeds/products.json',
    JSON.stringify(
      {
        about: 'Every card for sale at dabirddy.com. Prices in US dollars. Rebuilt through the day; the live shop is the final word on price and availability.',
        updated: pages.reduce((a, x) => (x.updated > a ? x.updated : a), ''),
        cards: forSale.map(({ c, url }) => ({
          id: c.id,
          stock: c.stock,
          title: c.title,
          set: c.set,
          number: c.number,
          variant: c.variant,
          category: c.category,
          price: Number(dollars(c.price)),
          ...(c.listPrice ? { was: Number(dollars(c.listPrice)) } : {}),
          quantity: c.quantity,
          url,
          buy: `${SITE}/cards/#${c.id}`,
          image: stillPhotos(c)[0]?.full ?? null,
        })),
      },
      null,
      1,
    ) + '\n',
  )
  console.log(`Catalog: ${live.length} cards for sale, ${Object.values(known).filter((m) => m.soldAt).length} sold pages kept.`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
