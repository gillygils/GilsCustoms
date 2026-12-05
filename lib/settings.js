'use strict';

// Shop settings edited in the shop editor: PayPal and Shippo keys, the
// ship-from address and sales tax rates. Stored in DATA_DIR/settings.json,
// readable only by the site's own user. Secret keys are never sent back to
// the browser; the editor only sees their last 4 characters.

const fs = require('node:fs');
const path = require('node:path');

const US_STATES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
};

const DEFAULTS = {
  paypal: { clientId: '', secret: '', mode: 'sandbox' },
  shippo: { key: '' },
  shipFrom: { name: 'Gils Customs', street1: '', street2: '', city: '', state: '', zip: '', phone: '', email: '' },
  autoLabel: true,
  // { "WA": { "rate": 10.25, "shipping": true } }: rate in percent; shipping = tax shipping too
  tax: {},
};

function createSettings(dataDir) {
  const file = path.join(dataDir, 'settings.json');
  let data = structuredClone(DEFAULTS);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    data = {
      ...data,
      ...saved,
      paypal: { ...data.paypal, ...saved.paypal },
      shippo: { ...data.shippo, ...saved.shippo },
      shipFrom: { ...data.shipFrom, ...saved.shipFrom },
    };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[settings] settings.json could not be read: ${e.message}`);
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  const last4 = (s) => (s ? `…${s.slice(-4)}` : '');

  return {
    get: () => data,
    paypalReady: () => Boolean(data.paypal.clientId && data.paypal.secret),
    shippoReady: () => Boolean(data.shippo.key && data.shipFrom.street1 && data.shipFrom.city && data.shipFrom.state && data.shipFrom.zip),
    taxFor(state) {
      const t = data.tax[state];
      return t ? { rate: t.rate, shipping: t.shipping } : { rate: 0, shipping: false };
    },
    // What the editor is allowed to see.
    forEditor() {
      return {
        paypal: { clientId: data.paypal.clientId, mode: data.paypal.mode, secretSaved: last4(data.paypal.secret) },
        shippo: { keySaved: last4(data.shippo.key), test: data.shippo.key.startsWith('shippo_test_') },
        shipFrom: data.shipFrom,
        autoLabel: data.autoLabel,
        tax: data.tax,
        ready: { paypal: this.paypalReady(), shippo: this.shippoReady() },
      };
    },
    // Applies what the editor sent. Empty secret fields keep the saved key;
    // "clear" removes it.
    update(body, clean) {
      const errors = [];
      const next = structuredClone(data);
      if (body.paypal) {
        const p = body.paypal;
        if (typeof p.clientId === 'string') next.paypal.clientId = clean(p.clientId, 200).replace(/\s/g, '');
        if (p.secret === 'clear') next.paypal.secret = '';
        else if (typeof p.secret === 'string' && p.secret.trim()) next.paypal.secret = p.secret.trim();
        if (['sandbox', 'live'].includes(p.mode)) next.paypal.mode = p.mode;
      }
      if (body.shippo) {
        const s = body.shippo;
        if (s.key === 'clear') next.shippo.key = '';
        else if (typeof s.key === 'string' && s.key.trim()) next.shippo.key = s.key.trim();
      }
      if (body.shipFrom) {
        const f = body.shipFrom;
        for (const k of ['name', 'street1', 'street2', 'city', 'phone', 'email']) {
          if (typeof f[k] === 'string') next.shipFrom[k] = clean(f[k], 100);
        }
        if (typeof f.state === 'string') {
          const st = f.state.toUpperCase();
          if (st && !US_STATES[st]) errors.push('Choose the ship-from state.');
          else next.shipFrom.state = st;
        }
        if (typeof f.zip === 'string') {
          if (f.zip && !/^\d{5}(-\d{4})?$/.test(f.zip.trim())) errors.push('Enter a 5-digit ship-from ZIP code.');
          else next.shipFrom.zip = f.zip.trim();
        }
      }
      if (typeof body.autoLabel === 'boolean') next.autoLabel = body.autoLabel;
      if (body.tax && typeof body.tax === 'object') {
        const tax = {};
        for (const [st, t] of Object.entries(body.tax)) {
          const rate = Number(t && t.rate);
          if (!US_STATES[st]) continue;
          if (!(rate > 0 && rate < 20)) {
            errors.push(`Enter a tax rate for ${US_STATES[st]} between 0 and 20%.`);
            continue;
          }
          tax[st] = { rate: Math.round(rate * 1000) / 1000, shipping: Boolean(t.shipping) };
        }
        next.tax = tax;
      }
      if (!errors.length) {
        data = next;
        save();
      }
      return errors;
    },
  };
}

module.exports = { createSettings, US_STATES };
