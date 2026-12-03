// ---------------------------------------------------------------
// The driver release form as a picture (Dec 2, Nadim: "a picture, not a PDF"): the same layout as the PDF (release.js releasePdf),
// drawn as SVG and turned into a PNG, so the local driver gets it as a picture message (MMS) that opens right in their texts.
// Pure apart from reading the logo / banner / fonts once.
// ---------------------------------------------------------------
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { cleanForm, MAX_STOPS } from './release.js';

const require = createRequire(import.meta.url);
const FONT_DIR = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const FONTS = [path.join(FONT_DIR, 'DejaVuSans.ttf'), path.join(FONT_DIR, 'DejaVuSans-Bold.ttf')];
const ASSET = (f) => { try { return readFileSync(new URL(`./assets/release/${f}`, import.meta.url)).toString('base64'); } catch { return null; } };
const LOGO = ASSET('fbf-logo.png');
const BANNER = ASSET('driver-release-banner.png');
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const INK = '#14213d'; const LINE = '#99a6b8'; const RED = '#8c0d1f';

// The form → SVG in PDF points (612 × 792), y measured from the top. Pure.
export function releaseSvg(form) {
  const f = cleanForm(form || {});
  const out = [];
  const T = (x, at, y, { size = 9.5, bold = false, color = INK } = {}) => { if (x !== '' && x != null) out.push(`<text x="${at}" y="${792 - y}" font-family="DejaVu Sans" font-size="${size}" font-weight="${bold ? 700 : 400}" fill="${color}">${esc(x)}</text>`); };
  const field = (label, value, x, y, w) => {
    T(label, x, y, { size: 8, bold: true });
    const lx = x + (label ? label.length * 5.7 + 4 : 0);   // DejaVu Sans Bold at 8 pt: about 5.4 pt a character
    out.push(`<line x1="${lx}" y1="${792 - y + 2}" x2="${x + w}" y2="${792 - y + 2}" stroke="${LINE}" stroke-width="0.6"/>`);
    if (value) T(String(value).slice(0, Math.max(4, Math.floor((x + w - lx) / 5.2))), lx + 2, y, { size: 9 });
  };
  let y = 752;
  if (LOGO) out.push(`<image x="36" y="${792 - y - 7}" width="72" height="43" href="data:image/png;base64,${LOGO}"/>`);
  if (BANNER) out.push(`<image x="130" y="${792 - y - 27}" width="440" height="57" href="data:image/png;base64,${BANNER}"/>`);
  y -= 64;
  field('APPROVED BY:', f.approvedBy, 36, y, 300); field('SIGNATURE:', f.signature, 330, y, 246); y -= 22;
  field('DATE:', f.date, 36, y, 110); field('TIME:', f.time, 152, y, 80); field('FB:', f.fb, 238, y, 90); field('TRUCK#', f.truck, 334, y, 104); field('TRAILER#', f.trailer, 444, y, 132); y -= 22;
  field('DRIVER:', f.driver1, 36, y, 230); field('ID:', f.driver1Id, 270, y, 60); field('DRIVER:', f.driver2, 336, y, 180); field('ID:', f.driver2Id, 520, y, 56); y -= 22;
  field('BROKER:', f.broker, 36, y, 290); field('SHIPPER:', f.shipper, 330, y, 246); y -= 26;
  field('TEMP:', f.temp, 36, y, 90); field('COMMENTS:', f.comments.slice(0, 62), 132, y, 330); field('TRIP#', f.trip, 468, y, 108); y -= 22;
  if (f.comments.length > 62) { T(f.comments.slice(62, 150), 182, y + 8, { size: 8.5 }); y -= 6; }
  field('COMMODITY:', f.commodity, 36, y, 540); y -= 18;
  const names = ['1ST', '2ND', '3RD', '4TH'];
  for (let i = 0; i < MAX_STOPS; i += 1) {
    const s = f.stops[i] || {};
    y -= 8;
    out.push(`<rect x="32" y="${792 - y - 8}" width="548" height="100" fill="none" stroke="${LINE}" stroke-width="0.6"/>`);
    T(`${names[i]} DELIVERY`, 40, y - 4, { size: 10, bold: true, color: RED });
    if (s.signSlc !== false && (s.consignee || s.address)) T('SIGN BILLS  S.L.C', 200, y - 4, { size: 9, bold: true });
    field('DELIVERY DATE:', s.date, 40, y - 22, 220); field('TIME:', s.time, 380, y - 22, 190);
    field('LUMPER:', s.lumper, 380, y - 40, 190);
    field('CONSIGNEE:', s.consignee, 40, y - 40, 330);
    field('ADDRESS:', s.address, 40, y - 58, 330);
    field('', s.cityStateZip, 96, y - 76, 274);
    T('IN TIME _____________', 390, y - 62, { size: 8.5, bold: true }); T('OUT TIME ___________', 390, y - 80, { size: 8.5, bold: true });
    y -= 100;
  }
  y -= 10;
  T('BILLS MUST BE SIGNED S L C', 200, y, { size: 11, bold: true, color: RED }); y -= 24;
  field('DRIVER NAME:', '', 36, y, 300); field('ID#', '', 344, y, 100); field('TK#:', '', 452, y, 124);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="612" height="792" viewBox="0 0 612 792"><rect width="612" height="792" fill="#fff"/>${out.join('')}</svg>`;
}

// The form → PNG (1224 × 1584, sharp on a phone; well under the 1.5 MB picture-message limit). → Buffer
export function releasePng(form, { width = 1224 } = {}) {
  const r = new Resvg(releaseSvg(form), { fitTo: { mode: 'width', value: width }, font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' } });
  return Buffer.from(r.render().asPng());
}
