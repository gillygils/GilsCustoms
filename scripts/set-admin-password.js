#!/usr/bin/env node
'use strict';

// Sets the shop editor password: asks for it twice (hidden), then saves its
// hash as ADMIN_PASSWORD_HASH in .env. Restart the site afterwards.
//   npm run set-admin-password            (updates ./.env)
//   node scripts/set-admin-password.js /opt/gilscustoms/.env

const fs = require('node:fs');
const path = require('node:path');
const { hashPassword } = require('../lib/admin-auth');

function ask(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    function onData(ch) {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    }
    stdin.on('data', onData);
  });
}

(async () => {
  if (!process.stdin.isTTY) {
    console.error('Run this in a terminal so the password can be typed in privately.');
    process.exit(1);
  }
  const envFile = path.resolve(process.argv[2] || '.env');
  const first = await ask('New shop editor password (12+ characters): ');
  if (first.length < 12) {
    console.error('Use at least 12 characters. A few random words works well.');
    process.exit(1);
  }
  const second = await ask('Type it again: ');
  if (first !== second) {
    console.error("The two passwords didn't match. Nothing was changed.");
    process.exit(1);
  }
  const line = `ADMIN_PASSWORD_HASH=${hashPassword(first)}`;
  let env = '';
  try {
    env = fs.readFileSync(envFile, 'utf8');
  } catch (e) {
    console.log(`\n${envFile} doesn't exist. Add this line to your .env:\n\n${line}\n`);
    return;
  }
  env = /^ADMIN_PASSWORD_HASH=.*$/m.test(env)
    ? env.replace(/^ADMIN_PASSWORD_HASH=.*$/m, () => line)
    : env.replace(/\n*$/, '\n') + `\n# Shop editor password (hash only; set with npm run set-admin-password)\n${line}\n`;
  fs.writeFileSync(envFile, env);
  console.log(`Saved to ${envFile}. Now restart the site: systemctl restart gilscustoms`);
})();
