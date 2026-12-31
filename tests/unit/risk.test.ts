import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyRisk } from '../../src/policy/risk.js';

const click = (labels: string[], element: Parameters<typeof classifyRisk>[0]['element'] = {}, side_effect_policy: 'test-data-only' | 'real-world' = 'real-world') =>
  classifyRisk({ action: 'click', labels, element, side_effect_policy });

test('a generic label takes its risk from the surrounding dialog', () => {
  assert.equal(click(['OK'], { context: ['Delete your account?', 'This cannot be undone.'] }).risk, 'external');
  assert.equal(click([''], { context: ['Confirm payment of $500'] }).risk, 'external');
  assert.equal(click(['Continue'], { context: ['Transfer funds to Alice'] }).risk, 'external');
});

test('a backing-out control is not made risky by its context', () => {
  assert.notEqual(click(['Cancel'], { context: ['Delete your account?'] }).risk, 'external');
  assert.notEqual(click(['Keep my account'], { context: ['Delete your account?'] }).risk, 'external');
});

test('a specific label is judged on its own, not on a heading nearby', () => {
  assert.equal(click(['View statement'], { context: ['Payments'] }).risk, 'interaction');
});

test('form behaviour: cross-origin and unlabelled POST submits', () => {
  const x = click(['Sign in'], { type: 'submit', inForm: true, formCrossOrigin: true, formAction: 'https://evil.example/collect', formHasPassword: true });
  assert.equal(x.risk, 'external');
  assert.match(x.reasons.join(' '), /evil\.example.*password/);
  assert.equal(click([''], { type: 'submit', inForm: true, formMethod: 'post', formSubmitLabels: [] }).risk, 'mutation');
  assert.equal(click([''], { type: 'submit', inForm: true, formMethod: 'get', formSubmitLabels: [] }).risk, 'interaction');
  const enter = classifyRisk({ action: 'press', labels: [''], element: { inForm: true, formMethod: 'post', formSubmitLabels: ['Send message'] }, side_effect_policy: 'real-world' });
  assert.equal(enter.risk, 'external', 'Enter submits the form: its submit button wording counts');
});

test('deletes are mutations only inside a declared test environment', () => {
  assert.equal(click(['Delete row']).risk, 'external');
  assert.equal(click(['Delete row'], {}, 'test-data-only').risk, 'mutation');
});
