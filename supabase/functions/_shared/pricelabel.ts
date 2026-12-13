import { degrees, PDFDocument, rgb, StandardFonts } from 'npm:pdf-lib@1.17.1';
import fontkit from 'npm:@pdf-lib/fontkit@1.1.1';
import qrcode from 'npm:qrcode-generator@1.4.4';
import { db } from './cards.ts';

/**
 * Price label for a card's top loader: 38 x 13 mm (1.5 in x 1/2 in) Rollo label that wraps
 * around the top loader's LEFT edge.
 *
 *   | back 18 mm: QR + stock # | 2 mm spine | front 18 mm: price |
 *
 * The right half sits on the front, upper-left corner, with the price in whole dollars (no $, no
 * cents) in the Awesome brush font, kept inside a box inset from the fold so it never creeps onto the spine.
 * The left half folds round to the back, where it reads upright (turned over side to side):
 * a QR code for the card's stock # on the store (DABIRDDY.COM/S/<stock #>: anyone can scan it to
 * see the card, and we scan it to find the card at shows), and the stock # itself running up
 * beside it, big enough to read when picking cards for shipping.
 */

/** dabirddy.com/S/<stock #> opens that card in the shop (404.html). Upper case keeps the QR in
 *  alphanumeric mode, so it stays 25 x 25 modules with medium error correction. */
export const STORE_URL = 'HTTPS://DABIRDDY.COM/S/';
const DOT = 72 / 203; // one Rollo print dot (203 dpi)

const MM = 72 / 25.4;
export const PRICE_LABEL_W = 1.5 * 72;
export const PRICE_LABEL_H = 0.5 * 72;
const SPINE = 2.1 * MM; // the top loader's edge
const HALF = (PRICE_LABEL_W - SPINE) / 2;

/**
 * Fonts for the price, served from the shop site (fonts/ in the DaBirddy repo). `thicken` draws the
 * number a few times a hair apart, for fonts whose strokes print thin on the Rollo.
 */
export const PRICE_FONTS = {
  marker: { name: 'Permanent Marker', file: 'PermanentMarker-Regular.ttf', thicken: true },
  gochi: { name: 'Gochi Hand', file: 'GochiHand-Regular.ttf', thicken: true },
  patrick: { name: 'Patrick Hand', file: 'PatrickHand-Regular.ttf', thicken: true },
  bebas: { name: 'Bebas Neue', file: 'BebasNeue-Regular.ttf', thicken: false },
  archivo: { name: 'Archivo Black', file: 'ArchivoBlack-Regular.ttf', thicken: false },
  kaushan: { name: 'Kaushan Script', file: 'KaushanScript-Regular.ttf', thicken: true },
  // Licensed to us by the designer (Aveni Letter Type) for our labels only: kept private in the
  // shop-labels bucket (fonts/), never on the public site or in the repo. Uploaded with
  // PUT /label-printer?font=Awesome.ttf from the label printer PC.
  awesome: { name: 'Awesome', file: 'Awesome.ttf', thicken: false, private: true },
  helvetica: { name: 'Helvetica Bold', file: null, thicken: false },
} as const;
export type PriceFont = keyof typeof PRICE_FONTS;
type FontSpec = { name: string; file: string | null; thicken: boolean; private?: boolean };
export const PRICE_FONT: PriceFont = 'awesome'; // David chose it 2026-12-13

const FONT_BASE = 'https://dabirddy.com/fonts/';
const fontCache = new Map<string, Promise<Uint8Array | null>>();
const fontBytes = (file: string, hidden = false) => {
  let p = fontCache.get(file);
  if (!p) {
    p = (hidden
      ? db.storage.from('shop-labels').download(`fonts/${file}`).then(({ data, error }) => (data ? data.arrayBuffer() : Promise.reject(error ?? new Error(`font ${file} missing`))))
      : fetch(FONT_BASE + file).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`font ${file} ${r.status}`)))))
      .then((b) => new Uint8Array(b))
      .catch((err) => {
        console.error('price label font', err);
        fontCache.delete(file); // try again next time; this label falls back to Helvetica Bold
        return null;
      });
    fontCache.set(file, p);
  }
  return p;
};

/** How tall the digits stand, as a share of the font size (so every font fills the same box). */
function digitHeight(bytes: Uint8Array | null): number {
  if (!bytes) return 0.72;
  const f = fontkit.create(bytes) as unknown as { unitsPerEm: number; glyphsForString(s: string): { bbox: { maxY: number; minY: number } }[] };
  const gs = f.glyphsForString('0123456789');
  return Math.max(...gs.map((g) => g.bbox.maxY)) / f.unitsPerEm;
}

/** Whole dollars only, rounded (David, 2026-12-13): 45 -> "45", 47.47 -> "47", 12.5 -> "13". */
export const priceText = (price: number) => String(Math.max(1, Math.round(price)));

export async function priceLabelPdf(labels: { price: number; stock: string | null }[], font: PriceFont = PRICE_FONT): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const sans = await doc.embedFont(StandardFonts.HelveticaBold);
  const spec: FontSpec = PRICE_FONTS[font] ?? PRICE_FONTS[PRICE_FONT];
  const bytes = spec.file ? await fontBytes(spec.file, !!spec.private) : null;
  const hand = bytes ? await doc.embedFont(bytes, { subset: true }) : sans;
  const capH = digitHeight(bytes);
  const thicken = !!bytes && spec.thicken;
  const black = rgb(0, 0, 0);

  for (const l of labels) {
    const page = doc.addPage([PRICE_LABEL_W, PRICE_LABEL_H]);

    // Back: QR code at the outer end, stock # running up beside it towards the fold.
    const stock = (l.stock ?? '').slice(0, 10);
    if (stock) {
      const qr = qrcode(0, 'M'); // M survives a scuffed label better than L, same size for this URL
      const data = `${STORE_URL}${stock.toUpperCase()}`;
      qr.addData(data, /^[0-9A-Z $%*+\-./:]*$/.test(data) ? 'Alphanumeric' : 'Byte');
      qr.make();
      const n = qr.getModuleCount();
      // Whole print dots per module, so every module prints the same width: 3 dots (0.375 mm) when it fits.
      const room = PRICE_LABEL_H - 2 * MM;
      const mod = Math.max(2, Math.min(3, Math.floor(room / n / DOT))) * DOT;
      const side = n * mod;
      // On the printer's dot grid (counted from the top-left corner; the label is 101.5 dots tall), so
      // every module is exactly 3 whole dots: off the grid, modules print speckled and won't scan.
      // 2.5 mm in from the outer edge, so a label that feeds a little off still has the whole QR.
      const qx = Math.round((2.5 * MM) / DOT) * DOT;
      const qy = PRICE_LABEL_H - side - Math.round((PRICE_LABEL_H - side) / 2 / DOT) * DOT;
      // One rectangle per run of dark modules in a row: no hairline seams between neighbours.
      for (let r = 0; r < n; r++)
        for (let c = 0; c < n; c++) {
          if (!qr.isDark(r, c)) continue;
          let run = 1;
          while (c + run < n && qr.isDark(r, c + run)) run++;
          page.drawRectangle({ x: qx + c * mod, y: qy + (n - 1 - r) * mod, width: run * mod, height: mod, color: black });
          c += run - 1;
        }

      // Stock # turned 90 degrees (reads bottom to top) in the strip between the QR and the fold.
      const colX = qx + side + 1 * MM;
      const colW = HALF - 0.8 * MM - colX;
      const len = PRICE_LABEL_H - 1.6 * MM;
      const size = Math.min(colW / 0.74, (len / sans.widthOfTextAtSize(stock, 10)) * 10);
      const w = sans.widthOfTextAtSize(stock, size);
      const cap = size * 0.72;
      page.drawText(stock, { x: colX + (colW + cap) / 2, y: (PRICE_LABEL_H - w) / 2, size, font: sans, color: black, rotate: degrees(90) });
    }

    // Front: the price, inside a box 2 mm in from the fold, 1.5 mm from the outer edge and 2 mm from top and bottom.
    const text = priceText(l.price);
    const boxX = HALF + SPINE + 2 * MM;
    const boxW = PRICE_LABEL_W - boxX - 1.5 * MM;
    const boxH = PRICE_LABEL_H - 4 * MM; // digits at most ~9 mm tall
    const size = Math.min(boxH / capH, (boxW / hand.widthOfTextAtSize(text, 10)) * 10 * 0.96);
    const w = hand.widthOfTextAtSize(text, size);
    const x = boxX + (boxW - w) / 2;
    const y = (PRICE_LABEL_H - size * capH) / 2;
    // A touch heavier than the font: draw it a few times a hair apart.
    const t = thicken ? 0.012 * size : 0;
    for (const [dx, dy] of [[0, 0], [t, 0], [-t, 0], [0, t], [0, -t]]) page.drawText(text, { x: x + dx, y: y + dy, size, font: hand, color: black });
  }
  return await doc.save();
}
