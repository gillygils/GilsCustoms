'use strict';

// Quote PDF in the Gils Customs format: page 1 has the item table, payment
// schedule and grand total; the last page has the terms in two columns and
// the signature lines.

const path = require('node:path');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');
const { computeQuote, fillTokens, money, longDate } = require('./quote-math');

const NAVY = '#0e1626';
const CYAN = '#2ccbff';
const CYAN_TEXT = '#1497c4';
const INK = '#111827';
const BODY = '#374151';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const TINT = '#eef4f8';
const GREEN = '#0f8a4f';
// "-$750.00" for discounts (the PDF font has no true minus sign).
const signed = (c) => (c < 0 ? `-${money(-c)}` : money(c));

const W = 612;
const L = 40;
const R = W - 40;
const BOTTOM = 735;

let logo = null;
async function logoPng() {
  if (!logo) logo = await sharp(path.join(__dirname, '..', 'public', 'img', 'logo.webp')).png().toBuffer();
  return logo;
}

// "**bold** text" -> [{ text, bold }]
function runs(line) {
  return line
    .split(/(\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((t) => (t.startsWith('**') && t.endsWith('**') ? { text: t.slice(2, -2), bold: true } : { text: t, bold: false }));
}

// Terms text -> [{ heading, blocks: [{ bullet, runs }] }]
function parseTerms(text) {
  const sections = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('## ')) sections.push({ heading: line.slice(3).trim(), blocks: [] });
    else {
      if (!sections.length) sections.push({ heading: '', blocks: [] });
      const bullet = /^[-*] /.test(line);
      sections[sections.length - 1].blocks.push({ bullet, runs: runs(bullet ? line.slice(2) : line) });
    }
  }
  return sections;
}

async function quotePdf(quote) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, bufferPages: true, info: { Title: `Gils Customs quote ${quote.number}`, Author: 'Gils Customs' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const png = await logoPng();
  const calc = computeQuote(quote);
  const COL = { qty: 400, unit: 480, amount: R };

  function header(title) {
    doc.rect(0, 0, W, 112).fill(NAVY);
    doc.rect(0, 112, W, 4).fill(CYAN);
    doc.image(png, L + 10, 18, { height: 76 });
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(24).text(title, 300, 24, { width: R - 300, align: 'right', characterSpacing: 5 });
    doc.font('Helvetica').fontSize(9.5).fillColor('#e6edf5');
    doc.text(`Quote # ${quote.number}`, 300, 58, { width: R - 300, align: 'right' });
    doc.text(`Date: ${longDate(quote.date)}`, { width: R - 300, align: 'right' });
    if (quote.validUntil) doc.text(`Valid until: ${longDate(quote.validUntil)}`, { width: R - 300, align: 'right' });
  }
  function label(text, x, y, opts = {}) {
    doc.font('Helvetica').fontSize(7.5).fillColor(opts.color || MUTED).text(text.toUpperCase(), x, y, { characterSpacing: 1.6, lineBreak: false, ...opts });
  }

  // ---- Page 1: the quote ----------------------------------------------------
  header('QUOTE');
  let y = 130;

  // Prepared for / lead time, filled in or left as lines to write on
  label('Prepared for', L, y + 4);
  doc.moveTo(L + 82, y + 13).lineTo(L + 255, y + 13).lineWidth(0.6).strokeColor('#9ca3af').stroke();
  if (quote.customer.name) doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(quote.customer.name, L + 86, y + 1, { width: 168, lineBreak: false, ellipsis: true });
  label('Est. lead time', 312, y + 4);
  doc.moveTo(392, y + 13).lineTo(R, y + 13).stroke();
  if (quote.leadTime) doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(quote.leadTime, 396, y + 1, { width: R - 398, lineBreak: false, ellipsis: true });
  y += 24;

  // Project box
  if (quote.title || quote.description) {
    doc.font('Helvetica').fontSize(9.5);
    const dh = quote.description ? doc.heightOfString(quote.description, { width: R - L - 30 }) : 0;
    const h = dh + (quote.title ? 18 : 0) + 20;
    doc.rect(L, y, R - L, h).fill(TINT);
    doc.rect(L, y, 3, h).fill(CYAN);
    let ty = y + 10;
    if (quote.title) {
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(quote.title, L + 15, ty, { width: R - L - 30 });
      ty = doc.y + 2;
    }
    if (quote.description) doc.font('Helvetica').fontSize(9.5).fillColor(BODY).text(quote.description, L + 15, ty, { width: R - L - 30, lineGap: 1.5 });
    y += h + 10;
  }

  function tableHead() {
    label('Item', L + 6, y);
    label('Qty', COL.qty - 40, y, { width: 40, align: 'right' });
    label('Unit price', COL.unit - 80, y, { width: 80, align: 'right' });
    label('Amount', COL.amount - 80, y, { width: 74, align: 'right' });
    y += 13;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.2).strokeColor(INK).stroke();
    y += 7;
  }
  function room(h) {
    if (y + h < BOTTOM) return;
    doc.addPage();
    header('QUOTE');
    y = 136;
    tableHead();
  }
  const NAME_W = COL.qty - 70 - L;

  tableHead();
  for (const s of calc.sections) {
    room(44);
    label(s.name, L + 6, y + 1, { color: CYAN_TEXT });
    y += 13;
    for (const i of s.items) {
      doc.font('Helvetica-Bold').fontSize(9.5);
      const nh = doc.heightOfString(i.name, { width: NAME_W });
      doc.font('Helvetica').fontSize(7.6);
      const sh = i.note ? doc.heightOfString(i.note, { width: NAME_W }) : 0;
      const h = nh + sh + 6;
      room(h);
      const off = i.kind === 'discount';
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(off ? GREEN : INK).text(i.name, L + 6, y, { width: NAME_W });
      if (i.note) doc.font('Helvetica').fontSize(7.6).fillColor(MUTED).text(i.note, L + 6, y + nh, { width: NAME_W });
      doc.font('Helvetica').fontSize(9.5).fillColor(off ? GREEN : INK);
      if (off) {
        if (i.mode !== 'amount') doc.text(`${i.value}% off${i.mode === 'quote' ? ' quote' : ''}`, COL.unit - 120, y, { width: 120, align: 'right' });
      } else {
        doc.text(String(i.qty), COL.qty - 40, y, { width: 40, align: 'right' });
        doc.text(money(i.unitCents), COL.unit - 80, y, { width: 80, align: 'right' });
      }
      doc.text(signed(i.amountCents), COL.amount - 80, y, { width: 74, align: 'right' });
      y += h;
      doc.moveTo(L, y - 3).lineTo(R, y - 3).lineWidth(0.6).strokeColor(LINE).stroke();
    }
    room(24);
    doc.rect(L, y - 3, R - L, 18).fill(TINT);
    doc.font('Helvetica-Bold').fontSize(8).fillColor(BODY).text(`${s.name} subtotal`, L, y + 2, { width: COL.unit - L, align: 'right', characterSpacing: 0.3 });
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(signed(s.subtotalCents), COL.amount - 90, y + 1, { width: 84, align: 'right' });
    y += 22;
  }

  // Payment schedule + grand total
  const rows = calc.schedule;
  const boxH = 30 + rows.length * 19;
  // Box + the note under it fit down to just above the page footer (y 752).
  const totalH = calc.discountTotal > 0 ? 70 : 56;
  doc.font('Helvetica').fontSize(8.5);
  const noteH = quote.footnote ? doc.heightOfString(quote.footnote, { width: R - L }) + 10 : 0;
  if (y + 4 + Math.max(boxH, totalH) + noteH > 752) {
    doc.addPage();
    header('QUOTE');
    y = 136;
  }
  y += 4;
  const boxW = 380;
  doc.rect(L, y, boxW, boxH).lineWidth(0.8).strokeColor('#d1d5db').stroke();
  label(`Payment schedule  ·  ${quote.paymentNote || ''}`, L + 12, y + 10, { width: boxW - 24, ellipsis: true });
  let ry = y + 27;
  rows.forEach((r, n) => {
    doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(`${n + 1}. ${r.label}`, L + 12, ry, { width: boxW - 110, lineBreak: false, ellipsis: true });
    doc.text(r.cents === null ? 'TBD' : signed(r.cents), L + boxW - 100, ry, { width: 88, align: 'right' });
    if (n < rows.length - 1) {
      doc
        .moveTo(L + 12, ry + 14)
        .lineTo(L + boxW - 12, ry + 14)
        .lineWidth(0.5)
        .dash(2, { space: 2 })
        .strokeColor('#d1d5db')
        .stroke()
        .undash();
    }
    ry += 19;
  });
  doc.rect(L + boxW + 16, y, R - (L + boxW + 16), totalH).fill(NAVY);
  label('Grand total', L + boxW + 30, y + 12, { color: CYAN });
  doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff').text(money(calc.grandTotal), L + boxW + 30, y + 27, { width: R - (L + boxW + 30) - 8, lineBreak: false });
  if (calc.discountTotal > 0) {
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#6ee7a8').text(`You save ${money(calc.discountTotal)}`, L + boxW + 30, y + 50, { width: R - (L + boxW + 30) - 8, lineBreak: false });
  }
  y += Math.max(boxH, totalH) + 10;
  if (quote.footnote) doc.font('Helvetica').fontSize(8.5).fillColor(BODY).text(quote.footnote, L, y, { width: R - L });

  // ---- Terms page ----------------------------------------------------------
  doc.addPage();
  header('TERMS');
  const terms = parseTerms(fillTokens(quote.terms, calc.tokens));
  const COLW = (R - L - 24) / 2;
  const colX = [L, L + COLW + 24];
  const SIGN_H = 122; // acceptance block at the bottom
  // Terms text size: 7.9pt, stepped down a little (never below 7.1pt) only
  // when a quote's terms wouldn't otherwise fit on one page.
  let termsPt = 7.9;
  const termsBottom = BOTTOM - SIGN_H;
  let col = 0;

  function blockText(b, x, width, draw) {
    // Height (draw=false) or draw (draw=true) one paragraph or bullet.
    const indent = b.bullet ? 9 : 0;
    const plain = b.runs.map((r) => r.text).join('');
    doc.font('Helvetica').fontSize(termsPt);
    const h = doc.heightOfString(plain, { width: width - indent, lineGap: 0.5 }) + 2;
    if (!draw) return h + 1;
    if (b.bullet) doc.font('Helvetica-Bold').fontSize(termsPt).fillColor(INK).text('•', x, y, { lineBreak: false });
    doc.fillColor(BODY);
    b.runs.forEach((r, n) => {
      doc.font(r.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(termsPt).fillColor(r.bold ? INK : BODY);
      const opts = { width: width - indent, lineGap: 0.5, continued: n < b.runs.length - 1 };
      if (n === 0) doc.text(r.text, x + indent, y, opts);
      else doc.text(r.text, opts);
    });
    // Use where the text actually ended (bold words can wrap differently).
    return Math.max(h, doc.y - y + 2) + 1;
  }

  // Next column, or a new terms page once both columns are full.
  function nextColumn() {
    if (col === 0) {
      col = 1;
    } else {
      doc.addPage();
      header('TERMS');
      col = 0;
    }
    y = 132;
  }

  // Dry run of the layout below: does everything fit in the two columns?
  function fits() {
    let c = 0;
    let yy = 132;
    const room = (h) => {
      if (yy + h + 10 <= termsBottom) return true;
      if (c === 1) return false;
      c = 1;
      yy = 132;
      return true;
    };
    for (const sec of terms) {
      const headH = sec.heading ? 12 : 0;
      const firstH = sec.blocks.length ? blockText(sec.blocks[0], 0, COLW, false) : 0;
      if (!room(headH + firstH)) return false;
      yy += headH;
      for (const b of sec.blocks) {
        // A little slack, since bold words can wrap a bit differently.
        const h = blockText(b, 0, COLW, false) * 1.03;
        if (!room(h)) return false;
        yy += h;
      }
      yy += 4;
    }
    return true;
  }
  while (termsPt > 7.1 && !fits()) termsPt = Math.round((termsPt - 0.2) * 10) / 10;

  y = 132;
  terms.forEach((s, n) => {
    const headH = s.heading ? 12 : 0;
    const firstH = s.blocks.length ? blockText(s.blocks[0], 0, COLW, false) : 0;
    if (y + headH + firstH + 10 > termsBottom) nextColumn();
    if (s.heading) {
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(CYAN_TEXT).text(`${n + 1}. ${s.heading.toUpperCase()}`, colX[col], y, { width: COLW, characterSpacing: 0.8, lineBreak: false });
      y += headH;
    }
    for (const b of s.blocks) {
      const h = blockText(b, colX[col], COLW, false);
      if (y + h + 10 > termsBottom) nextColumn();
      y += blockText(b, colX[col], COLW, true);
    }
    y += 4;
  });

  // Acceptance + signatures
  y = BOTTOM - SIGN_H + 8;
  doc.moveTo(L, y).lineTo(R, y).lineWidth(1.2).strokeColor(INK).stroke();
  label('Acceptance', L, y + 10);
  doc
    .font('Helvetica')
    .fontSize(10)
    .fillColor(INK)
    .text(`By signing, the customer accepts this quote (${money(calc.grandTotal)}${quote.outboundTbd ? ' plus outbound shipping' : ''}) and the terms above.`, L, y + 26, { width: R - L });
  const sig = (sy, first) => {
    const cols = [
      [L, L + 230, first],
      [L + 252, L + 420, 'Printed name'],
      [L + 440, R, 'Date'],
    ];
    for (const [x1, x2, text] of cols) {
      doc.moveTo(x1, sy).lineTo(x2, sy).lineWidth(0.6).strokeColor('#6b7280').stroke();
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(text, x1, sy + 5, { lineBreak: false });
    }
  };
  sig(y + 70, 'Customer signature');
  sig(y + 106, "Gil's Customs");

  // Footers with page numbers
  const range = doc.bufferedPageRange();
  for (let p = 0; p < range.count; p++) {
    doc.switchToPage(p);
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text("Gil's Customs", L, 760, { lineBreak: false });
    doc.text(`Page ${p + 1} of ${range.count}`, L, 760, { width: R - L, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

module.exports = { quotePdf, parseTerms };
