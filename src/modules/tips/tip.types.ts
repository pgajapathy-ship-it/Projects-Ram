/**
 * Domain types for Bitcoin tips.
 *
 * Deliberately separate from the database row shape (`TipRow`) and from the
 * wire shape (`Tip`), so a storage refactor cannot silently change the public
 * API contract.
 */

export const CATEGORY_IDS = [
  'security',
  'self-custody',
  'wallets',
  'beginners',
  'privacy',
  'trading-risk',
  'taxes',
  'lightning',
  'nodes',
  'mining',
  'scams',
] as const;

export type CategoryId = (typeof CATEGORY_IDS)[number];

export interface CategoryMeta {
  readonly id: CategoryId;
  readonly label: string;
  readonly description: string;
}

export const CATEGORIES: readonly CategoryMeta[] = [
  {
    id: 'security',
    label: 'Security & OpSec',
    description: 'Protecting keys, devices and accounts from theft, malware and social engineering.',
  },
  {
    id: 'self-custody',
    label: 'Self-Custody',
    description: 'Holding your own keys, and what that genuinely requires of you.',
  },
  {
    id: 'wallets',
    label: 'Wallets & Backups',
    description: 'Choosing wallets, backing up descriptors and seed phrases, and recovering safely.',
  },
  {
    id: 'beginners',
    label: 'Getting Started',
    description: 'First principles for newcomers: how Bitcoin works and how to begin without mistakes.',
  },
  {
    id: 'privacy',
    label: 'Privacy',
    description: 'Reducing address linkage, KYC exposure and on-chain traceability.',
  },
  {
    id: 'trading-risk',
    label: 'Trading & Risk',
    description: 'Position sizing, volatility, custody risk and avoiding leverage disasters.',
  },
  {
    id: 'taxes',
    label: 'Taxes & Compliance',
    description: 'Record-keeping, cost basis and jurisdictional reporting obligations.',
  },
  {
    id: 'lightning',
    label: 'Lightning Network',
    description: 'Fast, cheap payments over Lightning: channels, liquidity and safety.',
  },
  {
    id: 'nodes',
    label: 'Running a Node',
    description: 'Validating the chain yourself and using your own full node for privacy.',
  },
  {
    id: 'mining',
    label: 'Mining',
    description: 'Hashrate, pools, solo mining and the economics of securing the chain.',
  },
  {
    id: 'scams',
    label: 'Scams & Phishing',
    description: 'Recognising fraud: fake support, giveaway scams, drainers and address poisoning.',
  },
];

export const CATEGORY_LABELS: Readonly<Record<CategoryId, string>> = Object.freeze(
  Object.fromEntries(CATEGORIES.map((category) => [category.id, category.label])) as Record<CategoryId, string>,
);

export const DIFFICULTY_LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type Difficulty = (typeof DIFFICULTY_LEVELS)[number];

export const TIP_STATUSES = ['published', 'pending', 'rejected'] as const;
export type TipStatus = (typeof TIP_STATUSES)[number];

/** Source attribution for a tip. */
export interface TipSource {
  readonly name: string;
  readonly url?: string | undefined;
}

/** Public API representation of a tip. */
export interface Tip {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly category: CategoryId;
  readonly categoryLabel: string;
  readonly difficulty: Difficulty;
  readonly tags: readonly string[];
  readonly source: TipSource;
  readonly score: number;
  readonly status: TipStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Absolute API path to this resource. */
  readonly url: string;
}

/** Shape of a row in the `tips` table. */
export interface TipRow {
  readonly id: number;
  readonly public_id: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly summary: string;
  readonly category: string;
  readonly difficulty: string;
  readonly tags: string;
  readonly source_name: string;
  readonly source_url: string | null;
  readonly score: number;
  readonly status: string;
  readonly fingerprint: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export type SortField = 'relevance' | 'score' | 'recent' | 'title';
export type SortOrder = 'asc' | 'desc';

export interface TipQuery {
  readonly q?: string | undefined;
  readonly category?: CategoryId | undefined;
  readonly difficulty?: Difficulty | undefined;
  readonly tag?: string | undefined;
  readonly status?: TipStatus | undefined;
  readonly sort: SortField;
  readonly order: SortOrder;
  readonly page: number;
  readonly limit: number;
}

export interface Paginated<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly limit: number;
  readonly total: number;
  readonly totalPages: number;
  readonly hasNext: boolean;
  readonly hasPrev: boolean;
}

export interface CategoryCount {
  readonly id: CategoryId;
  readonly label: string;
  readonly description: string;
  readonly count: number;
}

export interface TagCount {
  readonly tag: string;
  readonly count: number;
}

export interface ServiceStats {
  readonly totalTips: number;
  readonly publishedTips: number;
  readonly pendingTips: number;
  readonly totalVotes: number;
  readonly categories: number;
  readonly distinctTags: number;
  readonly lastIngestAt: string | null;
  readonly newestTipAt: string | null;
}

/** Candidate tip produced by the collector before persistence. */
export interface TipCandidate {
  readonly title: string;
  readonly body: string;
  readonly summary?: string | undefined;
  readonly category: CategoryId;
  readonly difficulty: Difficulty;
  readonly tags: readonly string[];
  readonly source: TipSource;
  readonly status?: TipStatus | undefined;
  /** Deterministic id from a seed file, used for idempotent re-ingestion. */
  readonly externalId?: string | undefined;
}

export interface InsertOutcome {
  readonly outcome: 'inserted' | 'duplicate';
  readonly tip?: Tip;
}
