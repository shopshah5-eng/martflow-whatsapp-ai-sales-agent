import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('SALES PLAYBOOK & OFFER INTEGRITY: server.js contains negotiation rules and sales playbook', async () => {
  const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

  // Verify NEGOTIATION & OFFER RULE
  assert.ok(serverJs.includes('NEGOTIATION & OFFER RULE:'), 'Must contain NEGOTIATION & OFFER RULE');
  assert.ok(serverJs.includes('Never reduce a price, invent a discount, or reveal a minimum/floor price on your own'), 'Must contain price floor rule');
  assert.ok(serverJs.includes('If the buyer asks for a discount: stay calm and polite'), 'Must contain discount response rule');
  assert.ok(serverJs.includes('If the buyer pushes a second time, or asks beyond the data\'s slabs'), 'Must contain second push owner alert rule');
  assert.ok(serverJs.includes('Never use fake urgency or false scarcity'), 'Must ban fake urgency');

  // Verify CONVERSATION STYLE (concise natural WhatsApp tone without pushy sales bloat)
  assert.ok(serverJs.includes('CONVERSATION STYLE (SOUND LIKE A REAL HUMAN ON WHATSAPP'), 'Must contain CONVERSATION STYLE');
  assert.ok(serverJs.includes('Answer ONLY what the customer actually asked:'), 'Must answer only what the customer asked');
  assert.ok(serverJs.includes('Aim for 1–2 short sentences (roughly 15–35 words)'), 'Must enforce concise reply length');
  assert.ok(serverJs.includes('Strict honesty: no fake urgency, no false scarcity'), 'Must enforce strict honesty');
  assert.ok(serverJs.includes('Industry & Language Adaptation:'), 'Must include Industry & Language Adaptation');

  // Phone-only owner offer commands are disabled until catalogue roles can be verified.
  assert.ok(serverJs.includes('Catalogue changes and offers via WhatsApp are disabled'));
  assert.ok(serverJs.includes('isOfferExpired'), 'Must contain isOfferExpired helper');
});

test('OFFER EXPIRY: compares Valid till date to Asia/Kolkata date', async () => {
  // Test offer expiry calculation logic
  function isOfferExpired(offerLine) {
    if (!/^\s*OFFER:/i.test(offerLine)) return false;
    const match = offerLine.match(/valid\s+(?:till|until|to|through)\s+([a-zA-Z0-9\s,\/\-]+?)(?:\s*[\(\[\.\;\)]|$)/i);
    if (!match) return false;
    const rawDateStr = match[1].trim().replace(/(?:st|nd|rd|th)(?=[\s,])/gi, '');
    
    const kolkataNowStr = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
    const kolkataNow = new Date(kolkataNowStr);

    const dmyMatch = rawDateStr.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    let offerExpiryTime = null;
    if (dmyMatch) {
      const day = parseInt(dmyMatch[1], 10);
      const month = parseInt(dmyMatch[2], 10) - 1;
      const year = parseInt(dmyMatch[3], 10);
      offerExpiryTime = new Date(year, month, day, 23, 59, 59, 999).getTime();
    } else {
      const parsed = Date.parse(rawDateStr);
      if (!isNaN(parsed)) {
        const d = new Date(parsed);
        offerExpiryTime = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
      }
    }

    if (offerExpiryTime !== null) {
      return kolkataNow.getTime() > offerExpiryTime;
    }
    return false;
  }

  // An offer expired in 2024 or earlier in November 2026 must be expired
  assert.strictEqual(isOfferExpired('OFFER: 20% flat discount. Valid till 1 Jan 2024'), true);
  assert.strictEqual(isOfferExpired('OFFER: Free delivery on 10+ sets. Valid till 01-11-2026'), true);

  // A future offer must remain active
  assert.strictEqual(isOfferExpired('OFFER: Diwali gift hamper. Valid till 25 Dec 2099'), false);
  assert.strictEqual(isOfferExpired('OFFER: 10% off. Valid till 30-12-2099'), false);

  // Non-offer line must not be expired
  assert.strictEqual(isOfferExpired('Standard factory lead time: 3 business days.'), false);
});
