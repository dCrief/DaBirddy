import { PDFDocument, rgb, StandardFonts } from 'npm:pdf-lib@1.17.1';
import fontkit from 'npm:@pdf-lib/fontkit@1.1.1';
import { PERMANENT_MARKER_B64 } from './permanent-marker.ts';

/**
 * Price label for a card's top loader: 1.5 in x 1/2 in (38 x 13 mm) Rollo label that wraps
 * around the top loader's LEFT edge.
 *
 *   | back 18 mm: stock # | 2 mm spine | front 18 mm: price |
 *
 * The right half sits on the front, upper-left corner, with the price as a bare number (no $)
 * in Permanent Marker, kept inside a box inset from the fold so it never creeps onto the spine.
 * The left half folds round to the back, where it reads upright (turned over side to side).
 */

const MM = 72 / 25.4;
export const PRICE_LABEL_W = 1.5 * 72;
export const PRICE_LABEL_H = 0.5 * 72;
const SPINE = 2.1 * MM; // the top loader's edge
const HALF = (PRICE_LABEL_W - SPINE) / 2;

let fontBytes: Uint8Array | null = null;
const marker = () => (fontBytes ??= Uint8Array.from(atob(PERMANENT_MARKER_B64), (c) => c.charCodeAt(0)));

/** 45 -> "45", 12.5 -> "12.50", 1250 -> "1250". */
export const priceText = (price: number) => (Math.round(price * 100) % 100 === 0 ? String(Math.round(price)) : price.toFixed(2));

export async function priceLabelPdf(labels: { price: number; stock: string | null }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const hand = await doc.embedFont(marker(), { subset: true });
  const sans = await doc.embedFont(StandardFonts.HelveticaBold);
  const black = rgb(0, 0, 0);

  for (const l of labels) {
    const page = doc.addPage([PRICE_LABEL_W, PRICE_LABEL_H]);

    // Back: stock number, centred in the left half (1 mm margins).
    const stock = (l.stock ?? '').slice(0, 10);
    if (stock) {
      const room = HALF - 2 * MM;
      const size = Math.min(5 * MM, (room / sans.widthOfTextAtSize(stock, 10)) * 10);
      const w = sans.widthOfTextAtSize(stock, size);
      page.drawText(stock, { x: (HALF - w) / 2, y: (PRICE_LABEL_H - size * 0.72) / 2, size, font: sans, color: black });
    }

    // Front: the price, inside a box 2 mm in from the fold, 1.5 mm from the outer edge and 2 mm from top and bottom.
    const text = priceText(l.price);
    const boxX = HALF + SPINE + 2 * MM;
    const boxW = PRICE_LABEL_W - boxX - 1.5 * MM;
    const boxH = PRICE_LABEL_H - 4 * MM; // digits at most ~9 mm tall
    const capH = 0.78; // Permanent Marker digit height as a share of the font size
    const size = Math.min(boxH / capH, (boxW / hand.widthOfTextAtSize(text, 10)) * 10 * 0.96);
    const w = hand.widthOfTextAtSize(text, size);
    const x = boxX + (boxW - w) / 2;
    const y = (PRICE_LABEL_H - size * capH) / 2;
    // A touch heavier than the font: draw it a few times a hair apart.
    const t = 0.012 * size;
    for (const [dx, dy] of [[0, 0], [t, 0], [-t, 0], [0, t], [0, -t]]) page.drawText(text, { x: x + dx, y: y + dy, size, font: hand, color: black });
  }
  return await doc.save();
}
