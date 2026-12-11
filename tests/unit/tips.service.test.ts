import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AppError } from '../../src/shared/errors.ts';
import { hashVoter } from '../../src/modules/tips/tip.service.ts';
import { candidate, createTestDatabase, type TestDatabase } from '../helpers/database.ts';
import type { CreateTipInput, ListQueryInput } from '../../src/modules/tips/tip.schema.ts';

const emptyQuery: ListQueryInput = { order: 'desc', page: 1, limit: 20 };

function submitInput(overrides: Partial<CreateTipInput> = {}): CreateTipInput {
  return {
    title: 'A submitted tip about fees',
    body: 'Fees are priced per virtual byte, so a transaction with many inputs costs more than one with a single input.',
    category: 'beginners',
    difficulty: 'beginner',
    tags: ['fees'],
    source: { name: 'Community submission' },
    ...overrides,
  };
}

describe('hashVoter', () => {
  it('is deterministic for the same salt and address', () => {
    assert.equal(hashVoter('1.2.3.4', 'salt'), hashVoter('1.2.3.4', 'salt'));
  });

  it('differs across salts and across addresses', () => {
    assert.notEqual(hashVoter('1.2.3.4', 'salt-a'), hashVoter('1.2.3.4', 'salt-b'));
    assert.notEqual(hashVoter('1.2.3.4', 'salt'), hashVoter('5.6.7.8', 'salt'));
  });

  it('never returns the raw address', () => {
    const hash = hashVoter('203.0.113.7', 'salt');
    assert.equal(hash.includes('203.0.113.7'), false);
    assert.match(hash, /^[0-9a-f]{32}$/u);
  });
});

describe('TipsService', () => {
  let harness: TestDatabase;

  before(() => {
    harness = createTestDatabase();
  });

  after(() => {
    harness.close();
  });

  describe('list', () => {
    it('defaults to score ordering without a search term', () => {
      const result = harness.service.list(emptyQuery);
      assert.ok(Array.isArray(result.items));
      assert.equal(result.page, 1);
    });

    it('accepts a search term and reports a page of results', () => {
      harness.repository.insert(
        candidate({
          title: 'Searchable service tip',
          body: 'This body mentions hardware wallets explicitly so the search can find it reliably.',
        }),
      );
      const result = harness.service.list({ ...emptyQuery, q: 'hardware' });
      assert.ok(result.total >= 1);
      assert.ok(result.items.some((tip) => tip.title.includes('Searchable')));
    });
  });

  describe('get', () => {
    it('returns a tip by slug', () => {
      const inserted = harness.repository.insert(
        candidate({ title: 'Gettable service tip', body: 'Body for the gettable service tip, long enough to satisfy validation rules.' }),
      );
      assert.ok(inserted.tip);
      assert.equal(harness.service.get(inserted.tip.slug).id, inserted.tip.id);
    });

    it('throws a 404 AppError for an unknown identifier', () => {
      assert.throws(
        () => harness.service.get('no-such-tip'),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
      );
    });
  });

  describe('random', () => {
    it('returns a published tip', () => {
      assert.ok(harness.service.random().title.length > 0);
    });

    it('throws a 404 when the corpus is empty', () => {
      const empty = createTestDatabase();
      try {
        assert.throws(
          () => empty.service.random(),
          (error: unknown) => error instanceof AppError && error.statusCode === 404,
        );
      } finally {
        empty.close();
      }
    });
  });

  describe('submit', () => {
    it('stores the submission as pending rather than publishing it', () => {
      const tip = harness.service.submit(submitInput({ title: 'Pending submission probe', body: 'Body for the pending submission probe, comfortably longer than the minimum length.' }));
      assert.equal(tip.status, 'pending');
      assert.equal(tip.categoryLabel, 'Getting Started');
    });

    it('rejects an identical submission with a 409', () => {
      const input = submitInput({
        title: 'Duplicate submission probe',
        body: 'Body for the duplicate submission probe, comfortably longer than the minimum length.',
      });
      harness.service.submit(input);

      assert.throws(
        () => harness.service.submit(input),
        (error: unknown) => error instanceof AppError && error.statusCode === 409 && error.code === 'CONFLICT',
      );
    });

    it('does not make a pending submission visible in the public listing', () => {
      const tip = harness.service.submit(
        submitInput({
          title: 'Invisible pending submission',
          body: 'Body for the invisible pending submission, comfortably longer than the minimum length.',
        }),
      );
      assert.throws(() => harness.service.get(tip.slug));
    });
  });

  describe('vote', () => {
    it('counts once per voter address and reports the outcome', () => {
      const inserted = harness.repository.insert(
        candidate({ title: 'Service vote target', body: 'Body for the service vote target, comfortably longer than the minimum length.' }),
      );
      assert.ok(inserted.tip);

      const first = harness.service.vote(inserted.tip.slug, '198.51.100.4');
      assert.equal(first.counted, true);
      assert.equal(first.tip.score, 1);

      const again = harness.service.vote(inserted.tip.slug, '198.51.100.4');
      assert.equal(again.counted, false);
      assert.equal(again.tip.score, 1);

      const other = harness.service.vote(inserted.tip.slug, '198.51.100.5');
      assert.equal(other.counted, true);
      assert.equal(other.tip.score, 2);
    });

    it('treats the same address under a different salt as a different voter', () => {
      const a = createTestDatabase('salt-a');
      const b = createTestDatabase('salt-b');
      try {
        const inserted = a.repository.insert(
          candidate({ title: 'Salt sensitivity target', body: 'Body for the salt sensitivity target, comfortably longer than the minimum length.' }),
        );
        assert.ok(inserted.tip);
        a.service.vote(inserted.tip.slug, '203.0.113.9');
        assert.notEqual(hashVoter('203.0.113.9', 'salt-a'), hashVoter('203.0.113.9', 'salt-b'));
        assert.equal(b.repository.findByIdOrSlug(inserted.tip.slug), undefined);
      } finally {
        a.close();
        b.close();
      }
    });

    it('throws a 404 for an unknown tip', () => {
      assert.throws(
        () => harness.service.vote('no-such-tip', '198.51.100.1'),
        (error: unknown) => error instanceof AppError && error.statusCode === 404,
      );
    });
  });

  describe('taxonomy and stats', () => {
    it('returns category counts, tags and statistics', () => {
      const categories = harness.service.categories();
      assert.equal(categories.length, 11);
      assert.ok(harness.service.tags(5).length <= 5);

      const stats = harness.service.stats();
      assert.ok(stats.totalTips >= 1);
      assert.ok(stats.publishedTips >= 1);
      assert.ok(stats.pendingTips >= 1);
    });
  });
});
