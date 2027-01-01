/**
 * USPS letter postage for envelope labels, bought from EasyPost.
 *
 * Since 2026-12-26 EasyPost's own 6x4 letter label (address, postage, Intelligent Mail barcode) is the
 * whole envelope label (envelopeLabel in cards.ts). Before that the postage block was cropped onto TCG
 * Tracking's label (stampLabel, still used by the postage-preview function).
 *
 * Env: EASYPOST_API_KEY (live). EASYPOST_TEST_KEY makes free sample labels for previews.
 */

import { PDFDocument, rgb } from 'npm:pdf-lib@1.17.1';

/** A box as fractions of the page, measured from the bottom-left corner (PDF style). */
export type Box = { x: number; y: number; w: number; h: number };

/** Where the postage block (indicia, date, origin ZIP, price, 2D barcode) sits on EasyPost's 6x4 letter label. Tuned from a test label 2026-11-23. */
export const POSTAGE_CROP: Box = { x: 0.37, y: 0.71, w: 0.63, h: 0.29 };
/** Where it goes on TCG Tracking's 6x4 (L64) label: the top-right stamp corner. */
export const POSTAGE_SPOT: Box = { x: 0.4, y: 0.64, w: 0.59, h: 0.35 };

/** The letter we mail: a card in a semi-rigid holder in an envelope. EasyPost needs dimensions. */
const LETTER = { length: 6.5, width: 3.625, height: 0.25 };

export type Postage = { cost_cents: number; tracking: string | null; tracker_url?: string | null; shipment_id: string; pdf: Uint8Array };

type Addr = { name: string; street1: string; street2?: string | null; city: string; state: string; zip: string; phone?: string | null };

class EasyPostError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function ep(key: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const r = await fetch(`https://api.easypost.com/v2${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Basic ${btoa(`${key}:`)}`, 'Content-Type': 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new EasyPostError(`EasyPost: ${b.error?.message ?? r.status}`, r.status);
  return b;
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * EasyPost buys one label at a time per account. While one is still going it answers "Another purchase is
 * still in progress", and when USPS is slow it sometimes answers a 5xx ("something went wrong") even though
 * the purchase goes through a moment later. Both are worth waiting out rather than failing the label.
 */
const busy = (e: unknown) =>
  e instanceof EasyPostError && (e.status >= 500 || e.status === 409 || e.status === 429 || /in progress|try again/i.test(e.message));

/**
 * Buys `rate` on the shipment, waiting out a busy account. Before every retry it re-reads the shipment, so a
 * purchase that went through despite an error is used, never bought twice. About 25 s at most.
 */
async function buyShipment(key: string, id: string, rateId: string): Promise<any> {
  const waits = [1000, 2000, 3000, 4000, 5000, 5000, 5000];
  for (let i = 0; ; i++) {
    try {
      return await ep(key, `/shipments/${id}/buy`, { method: 'POST', body: { rate: { id: rateId } } });
    } catch (e) {
      if (i >= waits.length || !busy(e)) {
        // A busy error on the last try may still have bought it: look once more.
        const s = await ep(key, `/shipments/${id}`).catch(() => null);
        if (s?.postage_label) return s;
        throw e;
      }
      console.log('easypost busy, retrying', id, i + 1, e instanceof Error ? e.message : String(e));
      await sleep(waits[i]);
      const s = await ep(key, `/shipments/${id}`).catch(() => null);
      if (s?.postage_label) return s;
    }
  }
}

/**
 * Buys First-Class letter postage for `oz` ounces from `from` to `to`. `test` uses the test key
 * (free, not real postage). Returns the 6x4 PDF and what it cost.
 */
export async function buyLetterPostage(opts: { to: Addr; from: Addr; oz: number; reference: string; nonmachinable?: boolean; test?: boolean }): Promise<Postage> {
  const key = Deno.env.get(opts.test ? 'EASYPOST_TEST_KEY' : 'EASYPOST_API_KEY');
  if (!key) throw new Error(`EasyPost isn’t connected yet (add ${opts.test ? 'EASYPOST_TEST_KEY' : 'EASYPOST_API_KEY'})`);
  const addr = (a: Addr) => ({ name: a.name, street1: a.street1, street2: a.street2 || undefined, city: a.city, state: a.state, zip: a.zip, country: 'US', phone: a.phone || undefined });
  const shipment = await ep(key, '/shipments', {
    method: 'POST',
    body: {
      shipment: {
        reference: opts.reference,
        to_address: addr(opts.to),
        from_address: addr(opts.from),
        parcel: { predefined_package: 'Letter', weight: opts.oz, ...LETTER },
        options: { label_format: 'PDF', label_size: '6x4', machinable: !opts.nonmachinable },
      },
    },
  });
  const rates: any[] = (shipment.rates ?? []).filter((r: any) => /usps/i.test(r.carrier) && r.service === 'First');
  if (!rates.length) {
    const why = (shipment.messages ?? []).map((m: any) => m.message).filter(Boolean).join('; ');
    throw new Error(`EasyPost had no First-Class letter rate${why ? `: ${why}` : ''}`);
  }
  const rate = rates.sort((a, b) => Number(a.rate) - Number(b.rate))[0];
  const bought = await buyShipment(key, shipment.id, rate.id);
  let url: string | undefined = bought.postage_label?.label_pdf_url;
  if (!url) {
    const pdf = await ep(key, `/shipments/${shipment.id}/label?file_format=PDF`);
    url = pdf.postage_label?.label_pdf_url ?? pdf.postage_label?.label_url;
  }
  if (!url) throw new Error('EasyPost didn’t return a postage PDF');
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Downloading the postage: ${r.status}`);
  return {
    cost_cents: Math.round(Number(bought.selected_rate?.rate ?? rate.rate) * 100),
    tracking: bought.tracking_code ?? null,
    tracker_url: bought.tracker?.public_url ?? null,
    shipment_id: shipment.id,
    pdf: new Uint8Array(await r.arrayBuffer()),
  };
}

/** Draws the postage block (crop of EasyPost's label) onto the first page of TCG Tracking's label. */
export async function stampLabel(label: Uint8Array, postage: Uint8Array, crop: Box = POSTAGE_CROP, spot: Box = POSTAGE_SPOT): Promise<Uint8Array> {
  const out = await PDFDocument.load(label);
  const src = (await PDFDocument.load(postage)).getPage(0);
  const { width: sw, height: sh } = src.getSize();
  const block = await out.embedPage(src, {
    left: crop.x * sw, bottom: crop.y * sh, right: (crop.x + crop.w) * sw, top: (crop.y + crop.h) * sh,
  });
  const page = out.getPage(0);
  const { width: pw, height: ph } = page.getSize();
  const box = { x: spot.x * pw, y: spot.y * ph, w: spot.w * pw, h: spot.h * ph };
  // Keep the block's shape: fit it inside the spot, top-right aligned.
  const scale = Math.min(box.w / block.width, box.h / block.height);
  const w = block.width * scale, h = block.height * scale;
  const x = box.x + box.w - w, y = box.y + box.h - h;
  page.drawRectangle({ x, y, width: w, height: h, color: rgb(1, 1, 1) });
  page.drawPage(block, { x, y, width: w, height: h });
  return await out.save();
}

/** A TCG Tracking envelope number (like AC121735): envelopes sent before 2026-12-26. */
export const isTcgNumber = (tn: string) => /^[A-Z]{2}\d{6}$/i.test(tn.trim());

export type LetterTracking = { status: string; public_url: string | null; events: { at: string; text: string; where: string | null }[] };

/**
 * Tracking for an EasyPost letter, newest scan first. Reads the tracker EasyPost made when the postage was
 * bought (no new tracker is created, so nothing is charged). Null when EasyPost has no tracker for it.
 */
export async function letterTracking(code: string): Promise<LetterTracking | null> {
  const key = Deno.env.get('EASYPOST_API_KEY');
  if (!key) return null;
  const b = await ep(key, `/trackers?tracking_code=${encodeURIComponent(code.trim())}&page_size=1`);
  const t = (b.trackers ?? [])[0];
  if (!t) return null;
  const place = (l: any) => [l?.city, l?.state].filter(Boolean).join(', ') || null;
  const events = ((t.tracking_details ?? []) as any[])
    .map((d) => ({ at: String(d.datetime ?? ''), text: String(d.message ?? d.description ?? d.status ?? ''), where: place(d.tracking_location) }))
    .sort((a, b2) => b2.at.localeCompare(a.at));
  return { status: String(t.status ?? ''), public_url: t.public_url ?? null, events };
}
