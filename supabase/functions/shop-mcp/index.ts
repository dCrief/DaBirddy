/**
 * DaBirddy shop as a read-only MCP server (Model Context Protocol, Streamable HTTP, stateless),
 * so AI assistants a customer connects can search the cards, check prices and get links to buy.
 * Deploy with --no-verify-jwt: it's public and only reads what the website already shows.
 *
 *   URL: https://fbxrizapfpjyvhxwyweb.supabase.co/functions/v1/shop-mcp
 *   Tools: search_cards, get_card, shop_info
 *
 * Cards come from the shop's own public feed (/shop-products), so prices, sales and what's in
 * stock are exactly what dabirddy.com shows. Search is the website's (search.js is a copy of
 * cards/search.js: typo-tolerant, with collector aliases like "gold star" and "crystal").
 * Nothing here can buy, change or see anything private.
 */
import './search.js'

type Card = {
  id: string; stock: string | null; title: string; set: string | null; number: string | null; variant: string | null
  category: string; shipping: string; price: number; listPrice?: number; quantity: number; description: string | null
  photos: { grid: string; full: string }[]; listedAt: string | null
}
type Feed = { cards: Card[]; cardsPaused: boolean; shipping: { envelope: number; package: number; envelopeUnder: number; offers?: boolean; offerMinPercent?: number } | null; sale: { name: string; percent: number; endsAt: string } | null }

// deno-lint-ignore no-explicit-any
const S = (globalThis as any).CardSearch as {
  build: (cards: Card[], labels: Record<string, string>) => unknown[]
  search: (index: unknown[], q: string) => { card: Card; score: number }[]
  pageUrl: (c: Card) => string
}

const SITE = 'https://dabirddy.com'
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const CATEGORY: Record<string, string> = { single: 'Single card', graded: 'Graded card', bundle: 'Bundle', sealed: 'Sealed product', other: 'Other' }
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization',
}

let cache: { at: number; feed: Feed; index: unknown[] } | null = null
async function feed() {
  if (cache && Date.now() - cache.at < 60_000) return cache
  const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/shop-products`)
  if (!r.ok) throw new Error(`The shop's card list isn't loading right now (${r.status})`)
  const f = (await r.json()) as Feed
  cache = { at: Date.now(), feed: f, index: S.build(f.cards ?? [], { single: 'Singles', graded: 'Graded', bundle: 'Bundles', sealed: 'Sealed', other: 'Other' }) }
  return cache
}

const dollars = (cents: number) => Math.round(cents) / 100
function shippingCents(c: Card, ship: Feed['shipping']) {
  if (!ship) return null
  if (c.shipping === 'free') return 0
  if (c.shipping === 'package' || c.category === 'sealed') return ship.package
  if (c.shipping === 'envelope') return ship.envelope
  return c.price < ship.envelopeUnder ? ship.envelope : ship.package
}
function brief(c: Card) {
  return {
    id: c.id,
    stock_number: c.stock,
    title: c.title,
    set: c.set,
    number: c.number,
    printing: c.variant,
    type: CATEGORY[c.category] ?? c.category,
    price_usd: dollars(c.price),
    ...(c.listPrice ? { regular_price_usd: dollars(c.listPrice) } : {}),
    quantity: c.quantity,
    page: S.pageUrl(c),
    buy: `${SITE}/cards/#${c.id}`,
    image: c.photos.find((p) => !/\.(mp4|m4v|mov|webm)/i.test(p.full))?.full ?? null,
  }
}

const TOOLS = [
  {
    name: 'search_cards',
    title: 'Search DaBirddy cards for sale',
    description:
      'Search the Pokémon cards for sale at DaBirddy (dabirddy.com): vintage WOTC-era and mid-era singles, graded slabs and sealed product. ' +
      'Matches card name, set, number, printing and stock number, forgives typos, and knows collector terms (e.g. "gold star", "crystal", "1st edition", "delta species", "FRLG"). ' +
      'Returns current prices in US dollars with a page link and a buy link for each card. With no query it lists cards (newest first).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, e.g. "Charizard", "Gold Star Pikachu", "Neo Genesis Lugia", "104/110".' },
        category: { type: 'string', enum: ['single', 'graded', 'sealed', 'bundle', 'other'], description: 'Only this kind of item.' },
        set: { type: 'string', description: 'Only cards from a set whose name contains this, e.g. "Base Set", "Holon Phantoms".' },
        min_price: { type: 'number', description: 'Lowest price in US dollars.' },
        max_price: { type: 'number', description: 'Highest price in US dollars.' },
        sort: { type: 'string', enum: ['relevance', 'price_low', 'price_high', 'newest'], description: 'Order of results (default: relevance when searching, newest otherwise).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many cards to return (default 10).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_card',
    title: 'Get one DaBirddy card',
    description: 'Full details of one card for sale: price, shipping cost, quantity, description, all photo links, page link and buy link. Look it up by id (from search_cards) or stock number (e.g. "S0151").',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Card id from search_cards.' }, stock_number: { type: 'string', description: 'Stock number like S0151.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'shop_info',
    title: 'DaBirddy shop info',
    description: 'How buying from DaBirddy works: shipping costs and times, returns, offers, payment, any sale running now, how many cards are listed, contact details and where else DaBirddy sells (Whatnot, card shows).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

async function callTool(name: string, args: Record<string, unknown>) {
  const { feed: f, index } = await feed()
  if (f.cardsPaused && name !== 'shop_info')
    return { paused: true, message: 'DaBirddy is at a card show right now, so online listings are hidden until it ends. Check back after the show, or see https://dabirddy.com/links/#shows.', cards: [] }
  if (name === 'search_cards') {
    const q = typeof args.query === 'string' ? args.query.slice(0, 200) : ''
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 10))
    const set = typeof args.set === 'string' ? args.set.toLowerCase() : ''
    const min = Number(args.min_price), max = Number(args.max_price)
    let list = (q.trim() ? S.search(index, q).map((h) => h.card) : [...f.cards].sort((a, b) => String(b.listedAt).localeCompare(String(a.listedAt))))
      .filter((c) => !args.category || c.category === args.category)
      .filter((c) => !set || (c.set ?? '').toLowerCase().includes(set))
      .filter((c) => !Number.isFinite(min) || c.price >= min * 100)
      .filter((c) => !Number.isFinite(max) || c.price <= max * 100)
    if (args.sort === 'price_low') list = list.sort((a, b) => a.price - b.price)
    else if (args.sort === 'price_high') list = list.sort((a, b) => b.price - a.price)
    else if (args.sort === 'newest') list = list.sort((a, b) => String(b.listedAt).localeCompare(String(a.listedAt)))
    return {
      matches: list.length,
      showing: Math.min(limit, list.length),
      cards: list.slice(0, limit).map(brief),
      ...(list.length ? {} : { tip: 'Nothing matches. DaBirddy can email when a card is listed: https://dabirddy.com/cards/alerts.html' }),
    }
  }
  if (name === 'get_card') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    const stock = typeof args.stock_number === 'string' ? args.stock_number.trim().toUpperCase() : ''
    const c = f.cards.find((x) => (id && x.id === id) || (stock && (x.stock ?? '').toUpperCase() === stock))
    if (!c) return { found: false, message: 'That card isn’t for sale right now (it may have sold). Try search_cards.' }
    const ship = shippingCents(c, f.shipping)
    return {
      found: true,
      ...brief(c),
      description: c.description,
      shipping_usd: ship == null ? null : dollars(ship),
      ships_to: 'United States only, tracked, usually within 1–2 business days',
      returns: c.category === 'sealed' ? 'Final sale (sealed product)' : '14-day returns',
      offers: f.shipping?.offers === false ? 'Offers are off right now' : `Offers welcome from ${f.shipping?.offerMinPercent ?? 50}% of the price, on the card’s page`,
      photos: c.photos.map((p) => p.full),
      listed: c.listedAt,
    }
  }
  if (name === 'shop_info') {
    const s = f.shipping
    return {
      shop: 'DaBirddy, a Pokémon card shop specializing in vintage (WOTC-era) and mid-era (EX, Diamond & Pearl, HGSS) cards',
      website: `${SITE}/cards/`,
      cards_listed: f.cardsPaused ? 0 : f.cards.length,
      at_card_show_now: !!f.cardsPaused,
      sale_now: f.sale ? { name: f.sale.name, percent_off: f.sale.percent, ends: f.sale.endsAt } : null,
      shipping: s
        ? { envelope_usd: dollars(s.envelope), package_usd: dollars(s.package), envelope_for_orders_under_usd: dollars(s.envelopeUnder), where: 'United States only, tracked', handling: '1–2 business days' }
        : 'Tracked shipping in the US',
      returns: '14 days from delivery for cards; sealed product is final sale. https://dabirddy.com/cards/policies.html',
      payment: 'Stripe checkout: cards, Apple Pay, Google Pay',
      offers: s?.offers === false ? 'Off right now' : `Offers welcome on each card’s page, from ${s?.offerMinPercent ?? 50}% of the price`,
      also: { whatnot: 'https://www.whatnot.com/user/dabirddy (live Tuesday nights)', card_shows: 'https://dabirddy.com/links/#shows', reviews: 'https://dabirddy.com/cards/reviews.html' },
      sell_your_cards: 'https://dabirddy.com/links/#sell',
      contact: 'dabirddy@gmail.com',
    }
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 })
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
const ok = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const fail = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

async function handle(m: Rpc) {
  const isRequest = m.id !== undefined && m.id !== null
  switch (m.method) {
    case 'initialize': {
      const asked = String(m.params?.protocolVersion ?? '')
      return ok(m.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dabirddy-shop', title: 'DaBirddy Pokémon cards', version: '1.0.0' },
        instructions:
          'Read-only access to the Pokémon cards for sale at dabirddy.com. Use search_cards to find cards and check prices, get_card for one card’s details, ' +
          'shop_info for shipping, returns and offers. Send people to the card’s "buy" link to purchase; prices are in US dollars and can change.',
      })
    }
    case 'ping':
      return ok(m.id, {})
    case 'tools/list':
      return ok(m.id, { tools: TOOLS })
    case 'tools/call': {
      const name = String(m.params?.name ?? '')
      if (!TOOLS.some((t) => t.name === name)) return fail(m.id, -32602, `Unknown tool: ${name}`)
      try {
        const out = await callTool(name, (m.params?.arguments as Record<string, unknown>) ?? {})
        return ok(m.id, { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false })
      } catch (e) {
        return ok(m.id, { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true })
      }
    }
    case 'resources/list':
      return ok(m.id, { resources: [] })
    case 'prompts/list':
      return ok(m.id, { prompts: [] })
    default:
      if (!isRequest) return null // notifications (initialized, cancelled...) need no answer
      return fail(m.id, -32601, `Method not found: ${m.method}`)
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (req.method === 'GET')
    // No server-to-client stream; a browser gets a pointer to what this is.
    return new Response(
      (req.headers.get('accept') ?? '').includes('text/event-stream')
        ? null
        : JSON.stringify({ name: 'DaBirddy shop MCP server', transport: 'streamable-http', url: 'https://fbxrizapfpjyvhxwyweb.supabase.co/functions/v1/shop-mcp', tools: TOOLS.map((t) => t.name) }),
      { status: (req.headers.get('accept') ?? '').includes('text/event-stream') ? 405 : 200, headers: { ...cors, 'Content-Type': 'application/json', Allow: 'POST, GET, OPTIONS' } },
    )
  if (req.method === 'DELETE') return new Response(null, { status: 405, headers: cors })
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: cors })
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400, headers: cors })
  }
  const batch = Array.isArray(body)
  const msgs = (batch ? body : [body]) as Rpc[]
  const out = (await Promise.all(msgs.slice(0, 20).map(handle))).filter((x) => x !== null)
  if (!out.length) return new Response(null, { status: 202, headers: cors })
  return Response.json(batch ? out : out[0], { headers: cors })
})
