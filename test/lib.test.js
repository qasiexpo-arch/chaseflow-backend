import test from 'node:test';
import assert from 'node:assert/strict';
import { daysBetween, computeStatus, isEmail, renderTemplate, pickStep, NO_PAY_LINK_TEXT } from '../lib.js';

const steps = [
  { step_order: 1, day_offset: -3, active: true },
  { step_order: 2, day_offset: 1, active: true },
  { step_order: 3, day_offset: 7, active: true },
  { step_order: 4, day_offset: 14, active: true }
];

test('daysBetween', () => {
  assert.equal(daysBetween('2027-01-01', '2027-01-08'), 7);
  assert.equal(daysBetween('2027-01-08', '2027-01-01'), -7);
  assert.equal(daysBetween('2027-02-28', '2027-03-01'), 1);
});

test('computeStatus', () => {
  assert.equal(computeStatus({ status: 'due_soon', due_date: '2027-01-01' }, '2027-01-02'), 'overdue');
  assert.equal(computeStatus({ status: 'overdue', due_date: '2027-01-05' }, '2027-01-02'), 'due_soon');
  assert.equal(computeStatus({ status: 'paid', due_date: '2020-01-01' }, '2027-01-02'), 'paid');
});

test('isEmail', () => {
  assert.ok(isEmail('a@b.co'));
  assert.ok(!isEmail('nope'));
  assert.ok(!isEmail('a b@c.de'));
  assert.ok(!isEmail(null));
});

test('renderTemplate fills placeholders safely', () => {
  const inv = { client_name: 'Acme $& Co', invoice_number: 'INV-1', amount: 1200, currency: 'USD', due_date: '2027-01-10', pay_link: '' };
  const out = renderTemplate('Hi {{client_name}}, {{invoice_id}} {{amount}} due {{due_date}}. {{pay_link}} {{unknown}} -{{sender_name}}', inv, 'Sam');
  assert.equal(out, `Hi Acme $& Co, INV-1 $1,200.00 due 2027-01-10. ${NO_PAY_LINK_TEXT} {{unknown}} -Sam`);
  assert.ok(renderTemplate('{{pay_link}}', { ...inv, pay_link: ' https://pay.me/1 ' }).includes('https://pay.me/1'));
});

test('pickStep picks the right step once', () => {
  assert.equal(pickStep(steps, -3, 0).step_order, 1);
  assert.equal(pickStep(steps, -3, 1), null); // already sent
  assert.equal(pickStep(steps, 1, 1).step_order, 2);
  assert.equal(pickStep(steps, 5, 2), null); // nothing due yet
  assert.equal(pickStep(steps, 8, 2).step_order, 3); // 1 day late still sent
  assert.equal(pickStep(steps, 20, 0), null); // too far past every step: no surprise final notice
  assert.equal(pickStep(steps, 15, 2).step_order, 4);
  assert.equal(pickStep(steps.map((s) => ({ ...s, active: false })), 1, 0), null);
});
