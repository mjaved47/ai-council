import test from 'node:test';
import assert from 'node:assert/strict';
import { averageTemperature } from './temperature.js';

test('averages normal readings', () => {
  assert.equal(averageTemperature([20, 22, 24]), 22);
});

test('skips missing readings', () => {
  assert.equal(averageTemperature([20, null, 24]), 22);
});

test('skips -127, which the sensor library returns when it is disconnected', () => {
  assert.equal(averageTemperature([20, -127, 24]), 22);
});

test('returns null when there is no valid reading', () => {
  assert.equal(averageTemperature([]), null);
});
