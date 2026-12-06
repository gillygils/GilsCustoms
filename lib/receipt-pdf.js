'use strict';

// Order receipt as a PDF, styled like the Gils Customs quotes: dark header
// with the logo, a cyan rule, an item table with section labels, and a dark
// "Total paid" box.

const path = require('node:path');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');

const NAVY = '#0e1626';
const CYAN = '#2ccbff';
const CYAN_TEXT = '#1497c4';
const INK = '#111827';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const TINT = '#eef4f8';

const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateOf = (iso) => new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' });

let logo = null;
async function logoPng() {
  if (!logo) logo = await sharp(path.join(__dirname, '..', 'public', 'img', 'logo.webp')).png().toBuffer();
  return logo;
}

async function receiptPdf(order, { email = 'david@gilscustoms.com', site = 'gilscustoms.com' } = {}) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0, info: { Title: `Gils Customs receipt #${order.number}`, Author: 'Gils Customs' } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const png = await logoPng();

  const W = 612;
  const L = 40;
  const R = W - 40;
  const COL = { qty: 380, unit: 470, amount: R };
  let page = 1;

  function header(title) {
    doc.rect(0, 0, W, 112).fill(NAVY);
    doc.rect(0, 112, W, 4).fill(CYAN);
    doc.image(png, L + 10, 18, { height: 76 });
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(24).text(title, 300, 26, { width: R - 300, align: 'right', characterSpacing: 5 });
    doc.font('Helvetica').fontSize(9.5).fillColor('#e6edf5');
    doc.text(`Order # ${order.number}`, 300, 60, { width: R - 300, align: 'right' });
    doc.text(`Date: ${dateOf(order.createdAt)}`, { width: R - 300, align: 'right' });
    doc.text(order.status === 'pending' ? 'Payment: pending (PayPal)' : 'Paid via PayPal', { width: R - 300, align: 'right' });
  }

  function footer() {
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text("Gil's Customs", L, 760, { lineBreak: false });
    doc.text(`Page ${page}`, L, 760, { width: R - L, align: 'right', lineBreak: false });
  }

  function label(text, x, y, opts = {}) {
    doc.font('Helvetica').fontSize(7.5).fillColor(opts.color || MUTED).text(text.toUpperCase(), x, y, { characterSpacing: 1.6, lineBreak: false, ...opts });
  }

  // Starts a new page if the next block won't fit above the footer.
  let y = 0;
  function room(h) {
    if (y + h < 735) return;
    footer();
    doc.addPage();
    page += 1;
    header('RECEIPT');
    y = 140;
    tableHead();
  }

  header('RECEIPT');

  // Billed to / ships to
  y = 136;
  label('Billed to', L, y);
  label('Ships to', 320, y);
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(order.buyer.name, L, y + 14, { width: 250 });
  doc.font('Helvetica').fontSize(9.5).fillColor('#374151');
  doc.text(order.buyer.email, { width: 250 });
  if (order.buyer.phone) doc.text(order.buyer.phone, { width: 250 });
  const leftEnd = doc.y;
  const to = order.to;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(to.name, 320, y + 14, { width: R - 320 });
  doc.font('Helvetica').fontSize(9.5).fillColor('#374151');
  for (const l of [to.street1, to.street2, `${to.city}, ${to.state} ${to.zip}`].filter(Boolean)) doc.text(l, { width: R - 320 });
  y = Math.max(leftEnd, doc.y) + 14;

  // Thank-you box, like the quote's project box
  const thanks = 'Thank you for your order! This receipt shows what was paid. Tracking is emailed once your order ships, and you can see your orders any time at ' + `${site}/account.`;
  doc.font('Helvetica').fontSize(9.5);
  const th = doc.heightOfString(thanks, { width: R - L - 30 }) + 34;
  doc.rect(L, y, R - L, th).fill(TINT);
  doc.rect(L, y, 3, th).fill(CYAN);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(`Order #${order.number}`, L + 15, y + 10, { width: R - L - 30 });
  doc.font('Helvetica').fontSize(9.5).fillColor('#374151').text(thanks, { width: R - L - 30 });
  y += th + 16;

  function tableHead() {
    label('Item', L + 6, y);
    label('Qty', COL.qty - 40, y, { width: 40, align: 'right' });
    label('Unit price', COL.unit - 80, y, { width: 80, align: 'right' });
    label('Amount', COL.amount - 80, y, { width: 74, align: 'right' });
    y += 14;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.2).strokeColor(INK).stroke();
    y += 8;
  }

  function section(name) {
    room(40);
    label(name, L + 6, y, { color: CYAN_TEXT });
    y += 14;
  }

  function row(name, sub, qty, unit, amount) {
    doc.font('Helvetica-Bold').fontSize(10);
    const nh = doc.heightOfString(name, { width: COL.qty - 60 - L });
    doc.font('Helvetica').fontSize(8);
    const sh = sub ? doc.heightOfString(sub, { width: COL.qty - 60 - L }) : 0;
    const h = nh + sh + 10;
    room(h);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(name, L + 6, y, { width: COL.qty - 60 - L });
    if (sub) doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(sub, L + 6, y + nh + 1, { width: COL.qty - 60 - L });
    doc.font('Helvetica').fontSize(10).fillColor(INK);
    if (qty != null) doc.text(String(qty), COL.qty - 40, y, { width: 40, align: 'right' });
    if (unit != null) doc.text(unit, COL.unit - 80, y, { width: 80, align: 'right' });
    doc.text(amount, COL.amount - 80, y, { width: 74, align: 'right' });
    y += h;
    doc.moveTo(L, y - 4).lineTo(R, y - 4).lineWidth(0.6).strokeColor(LINE).stroke();
  }

  function subtotal(text, amount) {
    room(26);
    doc.rect(L, y - 3, R - L, 22).fill(TINT);
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#374151').text(text, L, y + 3, { width: COL.unit - L, align: 'right', characterSpacing: 0.4 });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(amount, COL.amount - 90, y + 2, { width: 84, align: 'right' });
    y += 30;
  }

  tableHead();
  section('Items');
  for (const i of order.items) row(i.name, null, i.qty, money(i.priceCents), money(i.priceCents * i.qty));
  subtotal('Items subtotal', money(order.subtotalCents));

  section('Shipping');
  const tracking = order.label && order.label.tracking ? `Tracking ${order.label.tracking}` : 'Tracking is emailed when it ships';
  row(order.shipping.label, tracking, 1, money(order.shipping.cents), money(order.shipping.cents));
  subtotal('Shipping subtotal', money(order.shipping.cents));

  section('Sales tax');
  row(order.taxRate ? `Sales tax (${order.to.state} ${order.taxRate}%)` : 'Sales tax', order.taxRate ? null : `No sales tax collected for ${order.to.state}`, null, null, money(order.taxCents));
  subtotal('Tax subtotal', money(order.taxCents));

  // Payment box + total box
  room(90);
  y += 4;
  const boxH = 70;
  doc.rect(L, y, 340, boxH).lineWidth(0.8).strokeColor('#d1d5db').stroke();
  label('Payment', L + 12, y + 10);
  doc.font('Helvetica').fontSize(9.5).fillColor(INK);
  doc.text(order.status === 'pending' ? 'PayPal payment pending' : 'Paid in full with PayPal', L + 12, y + 26, { width: 316 });
  doc.fillColor(MUTED).fontSize(8.5).text(`PayPal transaction ${order.paypal.captureId}`, { width: 316 });
  doc.text(`Paid ${dateOf(order.createdAt)}`, { width: 316 });

  doc.rect(400, y, R - 400, boxH).fill(NAVY);
  label('Total paid', 414, y + 14, { color: CYAN });
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#ffffff').text(money(order.totalCents), 414, y + 30, { width: R - 414 - 12, lineBreak: false });
  y += boxH + 14;

  doc.font('Helvetica').fontSize(8.5).fillColor('#374151').text(
    `Questions about your order? Reply to your receipt email or write to ${email}. Custom, hand-built parts; see the FAQ at ${site}/faq for warranty and returns.`,
    L,
    y,
    { width: R - L }
  );
  footer();
  doc.end();
  return done;
}

module.exports = { receiptPdf };
