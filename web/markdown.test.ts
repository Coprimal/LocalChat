import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from './markdown.ts';

const opts = { handles: new Set(['anhthu', 'bob']), me: 'bob' };

test('raw HTML is escaped, never rendered as a tag', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> <script>alert(1)</script>', opts);
  assert.doesNotMatch(html, /<img|<script/i);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('a javascript: link is not rendered as a link', () => {
  const html = renderMarkdown('[x](javascript:alert(1)) [y](JaVaScRiPt:alert(1))', opts);
  assert.doesNotMatch(html, /<a\b/i);
});

test('only known handles become mentions, not in code or links', () => {
  const html = renderMarkdown('hi @AnhThu, @bob and @ghost `@bob` [@bob](http://x.y)', opts);
  assert.match(html, /<span class="mention">@anhthu<\/span>,/);
  assert.match(html, /<span class="mention mention-me">@bob<\/span> and @ghost/);
  assert.match(html, /<code>@bob<\/code>/);
  assert.match(html, /<a href="http:\/\/x\.y" target="_blank" rel="noopener noreferrer">@bob<\/a>/);
});
