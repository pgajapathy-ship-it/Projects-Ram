import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collapseWhitespace,
  contentFingerprint,
  escapeHtml,
  normaliseForComparison,
  parseBoolean,
  parseInteger,
  slugify,
  truncate,
} from '../../src/shared/text.ts';

describe('collapseWhitespace', () => {
  it('collapses runs of whitespace and trims', () => {
    assert.equal(collapseWhitespace('  hello \n\t world  '), 'hello world');
  });

  it('returns an empty string for whitespace-only input', () => {
    assert.equal(collapseWhitespace('   \n  '), '');
  });
});

describe('slugify', () => {
  it('produces a lowercase kebab-case slug', () => {
    assert.equal(slugify('Never Share Your Seed Phrase!'), 'never-share-your-seed-phrase');
  });

  it('strips diacritics', () => {
    assert.equal(slugify('Café Crème déjà vu'), 'cafe-creme-deja-vu');
  });

  it('collapses and trims separators', () => {
    assert.equal(slugify('---hello   world---'), 'hello-world');
  });

  it('returns an empty string when there is nothing usable', () => {
    assert.equal(slugify('!!! ???'), '');
  });

  it('caps length without cutting mid-word', () => {
    const slug = slugify('a'.repeat(10) + ' ' + 'wordy '.repeat(30), 40);
    assert.ok(slug.length <= 40, `slug too long: ${slug.length}`);
    assert.ok(!slug.endsWith('-'), 'slug must not end with a separator');
  });
});

describe('normaliseForComparison', () => {
  it('ignores case and punctuation', () => {
    assert.equal(
      normaliseForComparison('Verify the Address!'),
      normaliseForComparison('verify  the, address'),
    );
  });

  it('keeps distinct wording distinct', () => {
    assert.notEqual(normaliseForComparison('use a passphrase'), normaliseForComparison('use a password'));
  });
});

describe('contentFingerprint', () => {
  const title = 'Test your backup';
  const body = 'Restore your seed on a spare device before funding the wallet.';

  it('is deterministic', () => {
    assert.equal(contentFingerprint(title, body), contentFingerprint(title, body));
  });

  it('ignores formatting-only differences', () => {
    assert.equal(
      contentFingerprint(title, body),
      contentFingerprint('  TEST YOUR BACKUP!  ', 'restore your seed on a spare device, before funding the wallet'),
    );
  });

  it('changes when the body changes', () => {
    assert.notEqual(contentFingerprint(title, body), contentFingerprint(title, `${body} Always.`));
  });

  it('produces a 64 character hex digest', () => {
    assert.match(contentFingerprint(title, body), /^[0-9a-f]{64}$/u);
  });
});

describe('truncate', () => {
  it('leaves short input untouched', () => {
    assert.equal(truncate('short', 10), 'short');
  });

  it('appends an ellipsis when cutting', () => {
    const result = truncate('abcdefghij', 5);
    assert.equal(result.length, 5);
    assert.ok(result.endsWith('\u2026'));
  });

  it('handles a non-positive limit', () => {
    assert.equal(truncate('abc', 0), '');
  });
});

describe('environment parsing', () => {
  it('parses booleans with a fallback', () => {
    assert.equal(parseBoolean('true', false), true);
    assert.equal(parseBoolean('ON', false), true);
    assert.equal(parseBoolean('0', true), false);
    assert.equal(parseBoolean(undefined, true), true);
    assert.equal(parseBoolean('nonsense', true), true);
  });

  it('parses integers with a fallback', () => {
    assert.equal(parseInteger('42', 0), 42);
    assert.equal(parseInteger(' 7 ', 0), 7);
    assert.equal(parseInteger('abc', 5), 5);
    assert.equal(parseInteger(undefined, 5), 5);
  });
});

describe('escapeHtml', () => {
  it('neutralises markup characters', () => {
    assert.equal(escapeHtml('<script>"x"&\'y\'</script>'), '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
  });
});
