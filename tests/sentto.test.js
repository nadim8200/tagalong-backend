import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sentTo, miamiMidnight } from '../ringcentral.js';

test('sentTo keeps only texts to that cell, newest first', () => {
  const recs = [
    { id: 1, to: [{ phoneNumber: '+13055040711' }], creationTime: '2026-12-04T10:00:00Z', subject: 'first' },
    { id: 2, to: [{ phoneNumber: '+17865550000' }], creationTime: '2026-12-04T11:00:00Z', subject: 'someone else' },
    { id: 3, to: [{ phoneNumber: '(305) 504-0711' }], creationTime: '2026-12-04T12:00:00Z', subject: 'second', attachments: [{ type: 'MmsAttachment', uri: 'https://x.ringcentral.com/a', contentType: 'image/png' }] },
  ];
  const out = sentTo(recs, '3055040711');
  assert.deepEqual(out.map((t) => t.text), ['second', 'first']);
  assert.equal(out[0].picture, true);
});

test('miamiMidnight follows daylight saving', () => {
  assert.equal(miamiMidnight(new Date('2026-12-05T04:30:00Z')).toISOString(), '2026-12-04T05:00:00.000Z');
  assert.equal(miamiMidnight(new Date('2026-07-05T14:00:00Z')).toISOString(), '2026-07-05T04:00:00.000Z');
});
