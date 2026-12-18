// Quick self-check for the confirmation policy: `npm run check -w server`.
import assert from 'node:assert/strict';
import { confirmationSummary, indexElements } from './tools.ts';

const idx = indexElements(
  'URL: x\n[e1] textbox "Full name"\n[e5] button "Send message"\n[e6] link "Pricing" -> https://x/#pricing',
);

assert.equal(confirmationSummary('click', { ref: 'e1', irreversible: false }, idx), null);
assert.equal(confirmationSummary('click', { ref: 'e6', irreversible: false }, idx), null);
assert.equal(confirmationSummary('navigate', { url: 'x' }, idx), null);
// The label catches a risky click even when the model forgets the flag.
assert.equal(confirmationSummary('click', { ref: 'e5', irreversible: false }, idx), 'Click button "Send message"');
assert.equal(
  confirmationSummary('press_key', { key: 'Enter', ref: 'e1', irreversible: true }, idx),
  'Press Enter on textbox "Full name"',
);
assert.equal(confirmationSummary('press_key', { key: 'Tab', ref: 'e1', irreversible: false }, idx), null);

console.log('confirmation policy: ok');
