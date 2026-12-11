import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { asRecord } from '../../src/infrastructure/database/db.ts';
import {
  decodeTags,
  encodeTags,
  normaliseTag,
  toFtsMatchExpression,
} from '../../src/modules/tips/tip.repository.ts';
import { candidate, createTestDatabase, type TestDatabase } from '../helpers/database.ts';

describe('tag storage encoding', () => {
  it('pads tags with spaces so LIKE matching is exact', () => {
    assert.equal(encodeTags(['seed-phrase', 'backup']), ' seed-phrase backup ');
  });

  it('returns an empty string for no tags', () => {
    assert.equal(encodeTags([]), '');
  });

  it('normalises and deduplicates', () => {
    assert.equal(encodeTags(['Seed Phrase', 'seed-phrase', 'Backup!']), ' seed-phrase backup ');
  });

  it('round-trips through decode', () => {
    assert.deepEqual(decodeTags(encodeTags(['a-b', 'c'])), ['a-b', 'c']);
    assert.deepEqual(decodeTags(''), []);
  });

  it('normalises arbitrary tag input', () => {
    assert.equal(normaliseTag('  Full Node  '), 'full-node');
    assert.equal(normaliseTag('!!!'), '');
  });
});

describe('toFtsMatchExpression', () => {
  it('quotes each token and ANDs them', () => {
    assert.equal(toFtsMatchExpression('hardware wallet'), '"hardware" "wallet"');
  });

  it('drops tokens shorter than two characters', () => {
    assert.equal(toFtsMatchExpression('a wallet'), '"wallet"');
  });

  it('strips FTS operators so they are treated as text', () => {
    const expression = toFtsMatchExpression('seed OR * "phrase"');
    assert.equal(expression, '"seed" "or" "phrase"');
    assert.ok(!expression.includes('*'));
  });

  it('returns an empty string when nothing usable remains', () => {
    assert.equal(toFtsMatchExpression('!!! ???'), '');
    assert.equal(toFtsMatchExpression('a b'), '');
  });
});

describe('TipRepository', () => {
  let harness: TestDatabase;

  before(() => {
    harness = createTestDatabase();
  });

  after(() => {
    harness.close();
  });

  describe('insert', () => {
    it('inserts a candidate and returns the stored tip', () => {
      const result = harness.repository.insert(candidate());
      assert.equal(result.outcome, 'inserted');
      assert.ok(result.tip);
      assert.equal(result.tip.category, 'security');
      assert.deepEqual(result.tip.tags, ['hardware-wallet']);
      assert.equal(result.tip.score, 0);
      assert.equal(result.tip.status, 'published');
      assert.match(result.tip.url, /^\/api\/v1\/tips\//u);
      assert.equal(result.tip.categoryLabel, 'Security & OpSec');
    });

    it('rejects duplicate content with a normalised-different body', () => {
      const first = harness.repository.insert(candidate({ title: 'Unique tip about nodes', body: 'Run a full node to verify every consensus rule yourself, instead of trusting a third party explorer.' }));
      assert.equal(first.outcome, 'inserted');

      const second = harness.repository.insert(
        candidate({
          title: '  UNIQUE TIP ABOUT NODES! ',
          body: 'run a full node to verify every consensus rule yourself, instead of trusting a third party explorer',
        }),
      );
      assert.equal(second.outcome, 'duplicate');
    });

    it('generates unique slugs for distinct tips sharing a title stem', () => {
      const a = harness.repository.insert(candidate({ title: 'Alpha unique title one', body: 'Body number one that is comfortably longer than the forty character minimum.' }));
      const b = harness.repository.insert(candidate({ title: 'Alpha unique title one', body: 'Body number two that is comfortably longer than the forty character minimum.' }));
      assert.equal(a.outcome, 'inserted');
      assert.equal(b.outcome, 'inserted');
      assert.notEqual(a.tip?.slug, b.tip?.slug);
    });

    it('derives a summary from the body when none is supplied', () => {
      const long = `${'word '.repeat(60)}end`;
      const result = harness.repository.insert(candidate({ title: 'Summary derivation check', body: long }));
      assert.ok(result.tip);
      assert.ok(result.tip.summary.length <= 180);
    });

    it('honours an explicit external id', () => {
      const result = harness.repository.insert(
        candidate({ title: 'External id tip', body: 'This tip carries a stable external identifier for idempotent ingestion.', externalId: 'ext-123' }),
      );
      assert.equal(result.tip?.id, 'ext-123');
    });
  });

  describe('insertMany', () => {
    it('reports inserted and duplicate counts inside one transaction', () => {
      const db = createTestDatabase();
      try {
        const base = {
          category: 'privacy' as const,
          difficulty: 'intermediate' as const,
          source: { name: 'Batch Source' },
        };
        const result = db.repository.insertMany([
          candidate({ ...base, title: 'Batch tip alpha', body: 'A body for batch tip alpha that exceeds the minimum length requirement.' }),
          candidate({ ...base, title: 'Batch tip beta', body: 'A body for batch tip beta that exceeds the minimum length requirement.' }),
          candidate({ ...base, title: 'Batch tip alpha', body: 'A body for batch tip alpha that exceeds the minimum length requirement.' }),
        ]);
        assert.equal(result.inserted, 2);
        assert.equal(result.duplicates, 1);
        assert.equal(result.ids.length, 2);
      } finally {
        db.close();
      }
    });
  });

  describe('list', () => {
    it('paginates and reports totals', () => {
      const db = createTestDatabase();
      try {
        for (let i = 0; i < 25; i += 1) {
          db.repository.insert(
            candidate({
              title: `Pagination tip number ${i}`,
              body: `Body for pagination tip number ${i}, long enough to satisfy the validator minimum.`,
              category: 'beginners',
            }),
          );
        }

        const page1 = db.repository.list({ sort: 'recent', order: 'desc', page: 1, limit: 10 });
        assert.equal(page1.items.length, 10);
        assert.equal(page1.total, 25);
        assert.equal(page1.totalPages, 3);
        assert.equal(page1.hasNext, true);
        assert.equal(page1.hasPrev, false);

        const page3 = db.repository.list({ sort: 'recent', order: 'desc', page: 3, limit: 10 });
        assert.equal(page3.items.length, 5);
        assert.equal(page3.hasNext, false);
        assert.equal(page3.hasPrev, true);
      } finally {
        db.close();
      }
    });

    it('filters by category, difficulty and tag', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Fts privacy advanced', body: 'Body for the privacy advanced tip that is long enough to pass validation checks.', category: 'privacy', difficulty: 'advanced', tags: ['coinjoin'] }));
        db.repository.insert(candidate({ title: 'Fts security beginner', body: 'Body for the security beginner tip that is long enough to pass validation checks.', category: 'security', difficulty: 'beginner', tags: ['seed-phrase'] }));

        assert.equal(db.repository.list({ category: 'privacy', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 1);
        assert.equal(db.repository.list({ difficulty: 'beginner', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 1);
        assert.equal(db.repository.list({ tag: 'coinjoin', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 1);
        assert.equal(db.repository.list({ tag: 'nonexistent', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 0);
      } finally {
        db.close();
      }
    });

    it('matches a tag exactly, not as a prefix', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Tag exactness probe', body: 'Body for the tag exactness probe that is long enough to pass validation checks.', tags: ['seed-phrase'] }));
        assert.equal(db.repository.list({ tag: 'seed', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 0);
        assert.equal(db.repository.list({ tag: 'seed-phrase', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 1);
      } finally {
        db.close();
      }
    });

    it('excludes non-published tips by default', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Pending tip for filter', body: 'Body for the pending tip that is long enough to pass validation checks.', status: 'pending' }));
        assert.equal(db.repository.list({ sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 0);
        assert.equal(db.repository.list({ status: 'pending', sort: 'recent', order: 'desc', page: 1, limit: 10 }).total, 1);
      } finally {
        db.close();
      }
    });

    it('sorts by score, recent and title', () => {
      const db = createTestDatabase();
      try {
        const a = db.repository.insert(candidate({ title: 'Zulu sorting sample', body: 'Body for the zulu sorting sample that is long enough to pass validation.' }));
        const b = db.repository.insert(candidate({ title: 'Alpha sorting sample', body: 'Body for the alpha sorting sample that is long enough to pass validation.' }));
        assert.ok(a.tip && b.tip);
        db.repository.castVote(a.tip.slug, 'voter-1');

        const byScore = db.repository.list({ sort: 'score', order: 'desc', page: 1, limit: 10 });
        assert.equal(byScore.items[0]?.slug, a.tip.slug);

        const byTitle = db.repository.list({ sort: 'title', order: 'asc', page: 1, limit: 10 });
        assert.equal(byTitle.items[0]?.slug, b.tip.slug);
      } finally {
        db.close();
      }
    });
  });

  describe('full-text search', () => {
    it('finds tips by body and title text', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Cold storage best practice', body: 'Keep the bulk of your balance in cold storage and only a small float in a hot wallet.' }));
        db.repository.insert(candidate({ title: 'Fee estimation basics', body: 'Check the mempool before choosing a fee rate, because demand for block space moves constantly.' }));

        const storage = db.repository.list({ q: 'storage', sort: 'relevance', order: 'desc', page: 1, limit: 10 });
        assert.equal(storage.total, 1);
        assert.match(storage.items[0]?.title ?? '', /Cold storage/u);

        assert.equal(db.repository.list({ q: 'nonexistentterm', sort: 'relevance', order: 'desc', page: 1, limit: 10 }).total, 0);
      } finally {
        db.close();
      }
    });

    it('ranks a title match above a body-only match', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Wallet descriptor backups explained', body: 'A descriptor records derivation paths and script types for your wallet setup.' }));
        db.repository.insert(candidate({ title: 'Miscellaneous notes on safety', body: 'Always keep a copy of your descriptor and your wallet recovery information somewhere safe.' }));

        const results = db.repository.list({ q: 'descriptor', sort: 'relevance', order: 'desc', page: 1, limit: 10 });
        assert.equal(results.total, 2);
        assert.match(results.items[0]?.title ?? '', /descriptor/u);
      } finally {
        db.close();
      }
    });

    it('survives hostile FTS syntax without throwing', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Injection probe target', body: 'This row exists so the search has something to match against safely.' }));
        for (const query of ['" OR 1=1 --', 'NEAR(', 'a AND (b', '* * *', 'seed" OR "phrase']) {
          assert.doesNotThrow(() =>
            db.repository.list({ q: query, sort: 'relevance', order: 'desc', page: 1, limit: 10 }),
          );
        }
      } finally {
        db.close();
      }
    });

    it('keeps the index in sync after an update', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Index sync draft title', body: 'A body about lightning channels and routing that is comfortably long enough.' }));
        assert.ok(inserted.tip);
        db.db.prepare('UPDATE tips SET title = ? WHERE slug = ?').run('Index sync revised title', inserted.tip.slug);

        assert.equal(db.repository.list({ q: 'revised', sort: 'relevance', order: 'desc', page: 1, limit: 10 }).total, 1);
        assert.equal(db.repository.list({ q: 'draft', sort: 'relevance', order: 'desc', page: 1, limit: 10 }).total, 0);
      } finally {
        db.close();
      }
    });

    it('combines a search term with a category filter', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Lightning liquidity note', body: 'You need inbound liquidity before you can receive a Lightning payment.', category: 'lightning' }));
        db.repository.insert(candidate({ title: 'Lightning node hardware', body: 'A single board computer is usually enough to run a small Lightning node.', category: 'nodes' }));

        const combined = db.repository.list({ q: 'lightning', category: 'lightning', sort: 'relevance', order: 'desc', page: 1, limit: 10 });
        assert.equal(combined.total, 1);
        assert.equal(combined.items[0]?.category, 'lightning');
      } finally {
        db.close();
      }
    });
  });

  describe('findByIdOrSlug and random', () => {
    it('finds by slug and by public id', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Findable tip by slug', body: 'Body for the findable tip that is long enough to satisfy the validator.' }));
        assert.ok(inserted.tip);

        assert.equal(db.repository.findByIdOrSlug(inserted.tip.slug)?.id, inserted.tip.id);
        assert.equal(db.repository.findByIdOrSlug(inserted.tip.id)?.slug, inserted.tip.slug);
        assert.equal(db.repository.findByIdOrSlug('does-not-exist'), undefined);
      } finally {
        db.close();
      }
    });

    it('does not expose unpublished tips by default', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Hidden pending tip', body: 'Body for the hidden pending tip that is long enough to validate.', status: 'pending' }));
        assert.ok(inserted.tip);
        assert.equal(db.repository.findByIdOrSlug(inserted.tip.slug), undefined);
        assert.ok(db.repository.findByIdOrSlug(inserted.tip.slug, { includeUnpublished: true }));
      } finally {
        db.close();
      }
    });

    it('returns a published tip at random, or undefined when empty', () => {
      const db = createTestDatabase();
      try {
        assert.equal(db.repository.random(), undefined);
        db.repository.insert(candidate({ title: 'Random selection probe', body: 'Body for the random selection probe that is long enough to validate.' }));
        assert.ok(db.repository.random());
      } finally {
        db.close();
      }
    });
  });

  describe('castVote', () => {
    it('counts the first vote and ignores repeats from the same voter', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Votable tip candidate', body: 'Body for the votable tip that is long enough to satisfy the validator.' }));
        assert.ok(inserted.tip);

        const first = db.repository.castVote(inserted.tip.slug, 'voter-hash-a');
        assert.equal(first.counted, true);
        assert.equal(first.tip.score, 1);

        const second = db.repository.castVote(inserted.tip.slug, 'voter-hash-a');
        assert.equal(second.counted, false);
        assert.equal(second.tip.score, 1);

        const third = db.repository.castVote(inserted.tip.slug, 'voter-hash-b');
        assert.equal(third.counted, true);
        assert.equal(third.tip.score, 2);
      } finally {
        db.close();
      }
    });

    it('refuses to vote on an unknown or unpublished tip', () => {
      const db = createTestDatabase();
      try {
        assert.throws(() => db.repository.castVote('nope', 'voter'), /No published tip/u);
        const pending = db.repository.insert(candidate({ title: 'Pending vote target', body: 'Body for the pending vote target that is long enough to validate.', status: 'pending' }));
        const slug = pending.tip?.slug;
        assert.ok(slug, 'expected the pending tip to be inserted');
        assert.throws(() => db.repository.castVote(slug, 'voter'), /No published tip/u);
      } finally {
        db.close();
      }
    });

    it('records votes in a table that cannot be duplicated', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Vote table probe', body: 'Body for the vote table probe that is long enough to satisfy validation.' }));
        assert.ok(inserted.tip);
        db.repository.castVote(inserted.tip.slug, 'voter');
        db.repository.castVote(inserted.tip.slug, 'voter');
        const row = asRecord(db.db.prepare('SELECT COUNT(*) AS total FROM tip_votes').get());
        assert.equal(Number(row['total']), 1);
      } finally {
        db.close();
      }
    });
  });

  describe('aggregates', () => {
    it('counts categories, including empty ones', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Category count probe', body: 'Body for the category count probe that is long enough to validate.', category: 'mining' }));
        const counts = db.repository.categoryCounts('published');
        assert.equal(counts.length, 11);
        assert.equal(counts.find((entry) => entry.id === 'mining')?.count, 1);
        assert.equal(counts.find((entry) => entry.id === 'taxes')?.count, 0);
        assert.ok(counts.every((entry) => entry.description.length > 0));
      } finally {
        db.close();
      }
    });

    it('aggregates tag frequencies in descending order', () => {
      const db = createTestDatabase();
      try {
        db.repository.insert(candidate({ title: 'Tag count probe one', body: 'Body for the tag count probe number one, long enough to validate.', tags: ['fees', 'utxo'] }));
        db.repository.insert(candidate({ title: 'Tag count probe two', body: 'Body for the tag count probe number two, long enough to validate.', tags: ['fees'] }));

        const tags = db.repository.tagCounts(10, 'published');
        assert.equal(tags[0]?.tag, 'fees');
        assert.equal(tags[0]?.count, 2);
        assert.ok(tags.some((entry) => entry.tag === 'utxo' && entry.count === 1));
      } finally {
        db.close();
      }
    });

    it('reports service statistics', () => {
      const db = createTestDatabase();
      try {
        const inserted = db.repository.insert(candidate({ title: 'Stats probe tip', body: 'Body for the stats probe tip that is long enough to satisfy validation.', tags: ['opsec'] }));
        assert.ok(inserted.tip);
        db.repository.insert(candidate({ title: 'Stats pending tip', body: 'Body for the stats pending tip that is long enough to satisfy validation.', status: 'pending' }));
        db.repository.castVote(inserted.tip.slug, 'voter');

        const stats = db.repository.stats();
        assert.equal(stats.totalTips, 2);
        assert.equal(stats.publishedTips, 1);
        assert.equal(stats.pendingTips, 1);
        assert.equal(stats.totalVotes, 1);
        assert.equal(stats.distinctTags, 1);
        assert.equal(stats.categories, 11);
        assert.ok(typeof stats.newestTipAt === 'string');
      } finally {
        db.close();
      }
    });

    it('counts every stored tip regardless of status', () => {
      const db = createTestDatabase();
      try {
        assert.equal(db.repository.countAll(), 0);
        db.repository.insert(candidate({ title: 'Count all probe', body: 'Body for the count all probe that is long enough to satisfy validation.' }));
        assert.equal(db.repository.countAll(), 1);
      } finally {
        db.close();
      }
    });
  });
});
