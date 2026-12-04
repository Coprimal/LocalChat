import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeLanguage, parseJsonTree } from './preview.ts';

test('parseJsonTree keeps exact numbers, key order, duplicate keys and escapes', () => {
  assert.deepEqual(parseJsonTree(' {"a": 12345678901234567890, "b": [true, null, "x\\"y"], "a": {}, "c": []} '), {
    type: 'object',
    entries: [
      ['a', { type: 'number', raw: '12345678901234567890' }],
      [
        'b',
        {
          type: 'array',
          items: [
            { type: 'boolean', raw: 'true' },
            { type: 'null', raw: 'null' },
            { type: 'string', raw: '"x\\"y"' },
          ],
        },
      ],
      ['a', { type: 'object', entries: [] }],
      ['c', { type: 'array', items: [] }],
    ],
  });
  assert.deepEqual(parseJsonTree('-1.5e3'), { type: 'number', raw: '-1.5e3' });
});

test('parseJsonTree returns null for invalid or cut-off JSON', () => {
  assert.equal(parseJsonTree('{"a": 1'), null);
  assert.equal(parseJsonTree(''), null);
});

test('codeLanguage maps extensions and whole names, and leaves plain text plain', () => {
  assert.equal(codeLanguage('main.ts'), 'ts');
  assert.equal(codeLanguage('App.vue'), 'xml');
  assert.equal(codeLanguage('data.ndjson'), 'json');
  assert.equal(codeLanguage('Dockerfile'), 'dockerfile');
  assert.equal(codeLanguage('notes.txt'), null);
  assert.equal(codeLanguage('.gitignore'), null);
});
