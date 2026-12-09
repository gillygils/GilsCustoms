'use strict';

// Spell check for the editor ("Check spelling" on reviews). Runs only when
// you ask, so it never slows down the public site. Words you add go in
// data/dictionary.txt.

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const nspell = require('nspell');
const loadDictionary = require('dictionary-en');

// Lighting and car words the standard dictionary doesn't know.
const SHOP_WORDS = `
Gils Gil's retrofit retrofits retrofitted retrofitting bezel bezels halo halos projector projectors
reflector reflectors housing housings headlight headlights taillight taillights foglight foglights
sequential switchback switchbacks blinker blinkers DRL DRLs LED LEDs RGB RGBW PCB PCBs bi-LED
demon demon-eyes eyelid eyelids lens lenses resin electroplated plating powdercoat powder-coated
plug-and-play install installs installed installer wiring harness harnesses CANbus Morimoto
GTI Golf Jetta Tacoma Tundra Silverado Sierra Mustang Camaro Corvette Charger Challenger Civic Integra
WRX STI Miata Supra Wrangler Bronco Raptor F-150 F150 ATV ATVs UTV UTVs MT-07 Yamaha Honda Kawasaki
Polaris Can-Am Venmo PayPal Instagram YouTube
`;

// Commonly mixed-up words. These are real words, so a spell check can't
// catch them; each rule looks at the words around them. [pattern, fix, note]
const COMPARE = 'better|more|less|rather|other|faster|brighter|bigger|smaller|easier|cheaper|worse|higher|lower|longer|nicer|cleaner|quicker|sooner';
const GRAMMAR = [
  [/(?<!\b(?:a|the|wicked|good|bad) )\bwitch(es)?\b/gi, (m) => 'which', '"witch" is a person. Did you mean "which"?'],
  [/\b(could|would|should|must|might) of\b/gi, (m, w) => `${w} have`, 'Should be "have", not "of".'],
  [new RegExp(`\\b(${COMPARE}) then\\b`, 'gi'), (m, w) => `${w} than`, 'Comparisons use "than".'],
  [/\byour (welcome|the best|going|getting|not|a|right|so|very)\b/gi, (m, w) => `you're ${w}`, '"You\'re" means "you are".'],
  [/\bits (a|an|the|been|not|so|very|really|just|going|got|super|amazing|great|awesome|perfect|beautiful|insane|crazy)\b/gi, (m, w) => `it's ${w}`, '"It\'s" means "it is" or "it has".'],
  [/\bit's (own|color|colour|housing|housings|lens|lenses|beam|output|shape|design|brightness|glow)\b/gi, (m, w) => `its ${w}`, '"Its" (no apostrophe) means "belonging to it".'],
  [/\btheir (is|are|was|were|will|has)\b/gi, (m, w) => `there ${w}`, 'Did you mean "there"?'],
  [/\b(?:there|they're) (car|cars|truck|trucks|bike|bikes|build|builds|lights|headlights|taillights|own|shop|work|customer|customers)\b/gi, (m, w) => `their ${w}`, '"Their" means "belonging to them".'],
  [/\bbreak (lights?|lamps?|pads?|calipers?|rotors?)\b/gi, (m, w) => `brake ${w}`, 'The car part is spelled "brake".'],
  [/\bto loose\b/gi, () => 'to lose', '"Loose" means not tight; "lose" means to misplace.'],
  [/\bpiece of mind\b/gi, () => 'peace of mind', 'Should be "peace of mind".'],
  [/\bsneak peak\b/gi, () => 'sneak peek', 'Should be "sneak peek".'],
  [/(?<=^|[\s(])i(?=[\s,.!?')]|$)/g, () => 'I', '"I" is always a capital letter.'],
  [/\b([A-Za-z]+) \1\b/gi, (m, w) => w, 'The same word twice in a row.'],
];
// Keeps a capital letter at the start if the original had one.
const matchCase = (orig, fix) => (/^[A-Z]/.test(orig) && orig !== 'i' ? fix.charAt(0).toUpperCase() + fix.slice(1) : fix);

function grammar(text) {
  const found = new Map();
  for (const [re, fix, note] of GRAMMAR) {
    for (const m of String(text).matchAll(re)) {
      if (found.has(m[0])) continue;
      found.set(m[0], { word: m[0], suggestions: [matchCase(m[0], fix(...m))], note });
    }
  }
  return [...found.values()];
}

function createSpell(dataDir) {
  const file = path.join(dataDir, 'dictionary.txt');
  let spell = null;
  let loading = null;
  const userWords = () => {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').map((w) => w.trim()).filter(Boolean);
    } catch (e) {
      return [];
    }
  };

  // Loaded the first time it's used (about a tenth of a second).
  function ready() {
    if (spell) return Promise.resolve(spell);
    if (!loading) {
      loading = new Promise((resolve, reject) =>
        loadDictionary((err, dict) => {
          if (err) return reject(err);
          spell = nspell(dict);
          for (const w of [...SHOP_WORDS.split(/\s+/), ...userWords()]) if (w) spell.add(w);
          resolve(spell);
        })
      );
    }
    return loading;
  }

  // Swapped neighbours ("teh") are the most common typo and nspell misses
  // them, so they're tried first.
  function suggest(s, word) {
    const swaps = [];
    for (let i = 0; i < word.length - 1; i++) {
      const w = word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
      if (w !== word && s.correct(w) && !swaps.includes(w)) swaps.push(w);
    }
    return [...swaps, ...s.suggest(word).filter((w) => !swaps.includes(w))].slice(0, 4);
  }

  async function check(text) {
    const s = await ready();
    const found = new Map();
    for (const m of String(text).matchAll(/[A-Za-z][A-Za-z']*[A-Za-z]|[A-Za-z]/g)) {
      const word = m[0].replace(/'s$/i, '');
      // Skip acronyms (LED, RGB), single letters and anything already seen.
      if (word.length < 2 || word === word.toUpperCase() || found.has(word)) continue;
      if (s.correct(word) || s.correct(word.toLowerCase())) continue;
      found.set(word, suggest(s, word));
    }
    return [...grammar(text), ...[...found].map(([word, suggestions]) => ({ word, suggestions }))];
  }

  async function add(word) {
    const s = await ready();
    s.add(word);
    if (!userWords().includes(word)) {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(file, `${word}\n`);
    }
  }

  return { check, add };
}

function mountSpell(app, { dataDir, auth }) {
  const spell = createSpell(dataDir);
  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '50kb' }));
  api.post('/', async (req, res) => {
    try {
      res.json({ ok: true, mistakes: await spell.check(String((req.body || {}).text || '').slice(0, 20000)) });
    } catch (e) {
      console.error('[spell] check failed', e.message);
      res.status(500).json({ ok: false, message: "Spell check isn't available right now." });
    }
  });
  api.post('/words', async (req, res) => {
    const word = String((req.body || {}).word || '').trim();
    if (!/^[A-Za-z][A-Za-z'-]{0,40}$/.test(word)) return res.status(400).json({ ok: false, message: 'That word has characters it can’t take.' });
    await spell.add(word);
    res.json({ ok: true });
  });
  app.use('/api/admin/spellcheck', api);
  return spell;
}

module.exports = { mountSpell, createSpell, grammar };
