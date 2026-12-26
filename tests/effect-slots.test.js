import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEffectSlots } from '../tools/particles.mjs';

test('effect slots preserve empty references, duplicate GUIDs and note indices', () => {
  const lines = [
    '  prefabEffect:',
    '  - {fileID: 0}',
    '  - {fileID: 1234567890123456789, guid: abc, type: 3}',
    '  - {fileID: 0}',
    '  - {fileID: 12, guid: abc, type: 3}',
    '  - {fileID: 13, guid: 00123, type: 3}',
  ];
  const expected = [null, 'abc', null, 'abc', '00123'];
  assert.deepEqual(parseEffectSlots(lines.join('\n')), expected);
  assert.deepEqual(parseEffectSlots([...lines, '  other:', '  - {fileID: 0}'].join('\r\n')), expected);
});

test('invalid effect references fail instead of shifting the remaining slots', () => {
  assert.throws(() => parseEffectSlots('  other: 1'), /prefabEffect/);
  assert.throws(() => parseEffectSlots('  prefabEffect:\n  - {fileID: 1}'), /slot 0/);
});
