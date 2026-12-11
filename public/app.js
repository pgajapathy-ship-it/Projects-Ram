/**
 * Bitcoin Tips — client application.
 *
 * Vanilla ES module, no framework, no build step. All dynamic content is written
 * through `textContent` and `createElement`, never `innerHTML`, so untrusted API
 * data cannot become markup. The URL is the source of truth for filter state,
 * which makes every view linkable and the back button work.
 */

const API = '/api/v1';
const PAGE_SIZE = 24;
const VOTED_KEY = 'btc-tips:voted';
const THEME_KEY = 'btc-tips:theme';

const state = {
  q: '',
  category: '',
  difficulty: '',
  tag: '',
  sort: 'score',
  order: 'desc',
  page: 1,
  limit: PAGE_SIZE,
};

let sortTouched = false;
let inFlight = null;
let lastFocus = null;

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = (selector) => document.querySelector(selector);

/**
 * Creates an element. `props` supports `class`, `text`, `dataset`, `on*`
 * handlers, and any other key as an attribute.
 */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

const difficultyLabel = { beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };

function relativeDate(iso) {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '';
  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  return `${Math.floor(days / 365)} years ago`;
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function toast(message, kind = 'info', timeoutMs = 4200) {
  const region = $('#toast-region');
  const node = el('div', { class: 'toast', 'data-kind': kind, role: 'status' }, [
    el('span', { 'aria-hidden': 'true', text: kind === 'success' ? '✓' : kind === 'error' ? '!' : 'ℹ' }),
    el('span', { text: message }),
  ]);
  region.append(node);
  setTimeout(() => node.remove(), timeoutMs);
}

// ---------------------------------------------------------------------------
// State <-> URL
// ---------------------------------------------------------------------------

function readStateFromUrl() {
  const params = new URLSearchParams(window.location.search);
  state.q = (params.get('q') ?? '').slice(0, 120);
  state.category = params.get('category') ?? '';
  state.difficulty = params.get('difficulty') ?? '';
  state.tag = params.get('tag') ?? '';
  state.sort = params.get('sort') ?? 'score';
  state.order = params.get('order') === 'asc' ? 'asc' : 'desc';
  const page = Number.parseInt(params.get('page') ?? '1', 10);
  state.page = Number.isFinite(page) && page > 0 ? page : 1;
  sortTouched = params.has('sort');
}

function writeStateToUrl(push) {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.category) params.set('category', state.category);
  if (state.difficulty) params.set('difficulty', state.difficulty);
  if (state.tag) params.set('tag', state.tag);
  if (state.sort !== 'score') params.set('sort', state.sort);
  if (state.order !== 'desc') params.set('order', state.order);
  if (state.page > 1) params.set('page', String(state.page));

  const query = params.toString();
  const url = query ? `${window.location.pathname}?${query}` : window.location.pathname;
  if (push) window.history.pushState({}, '', url);
  else window.history.replaceState({}, '', url);
}

function syncControls() {
  const input = $('#search-input');
  if (input && input.value !== state.q) input.value = state.q;
  $('#search-clear').hidden = state.q === '';
  $('#difficulty-select').value = state.difficulty;
  $('#sort-select').value = state.sort;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { accept: 'application/json', ...(options.headers ?? {}) },
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const error = new Error(payload?.error?.message ?? `Request failed with status ${response.status}`);
    error.status = response.status;
    error.code = payload?.error?.code;
    error.details = payload?.error?.details;
    throw error;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Voting (client-side memory so the button reflects reality across reloads)
// ---------------------------------------------------------------------------

function votedSet() {
  try {
    const raw = window.localStorage.getItem(VOTED_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

function rememberVote(slug) {
  try {
    const set = votedSet();
    set.add(slug);
    window.localStorage.setItem(VOTED_KEY, JSON.stringify([...set].slice(-500)));
  } catch {
    // Storage unavailable (private mode): the vote still counted server-side.
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function skeletons(count = 6) {
  const grid = $('#tip-list');
  clear(grid);
  for (let i = 0; i < count; i += 1) {
    grid.append(el('div', { class: 'skeleton', 'aria-hidden': 'true' }));
  }
}

function renderTipCard(tip) {
  const voted = votedSet().has(tip.slug);

  const titleButton = el('button', {
    type: 'button',
    text: tip.title,
    onclick: () => openDetail(tip),
  });

  const tags = el(
    'div',
    { class: 'tip-tags' },
    tip.tags.slice(0, 4).map((tag) => el('span', { class: 'tip-tag', text: `#${tag}` })),
  );

  const sourceNode = tip.source.url
    ? el('a', {
        href: tip.source.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: tip.source.name,
        text: tip.source.name,
      })
    : el('span', { title: tip.source.name, text: tip.source.name });

  const countNode = el('span', { class: 'vote-count', text: String(tip.score) });

  const voteButton = el('button', {
    type: 'button',
    class: 'btn btn-vote',
    'data-voted': voted ? 'true' : 'false',
    'aria-label': `Mark "${tip.title}" as helpful`,
    title: voted ? 'You found this helpful' : 'Mark as helpful',
    onclick: (event) => castVote(tip, event.currentTarget, countNode),
  });

  voteButton.append(el('span', { 'aria-hidden': 'true', text: '▲' }), ' Helpful');

  return el('article', { class: 'tip-card' }, [
    el('div', { class: 'tip-card-head' }, [
      el('span', { class: 'badge badge-category', text: tip.categoryLabel }),
      el('span', { class: `badge badge-${tip.difficulty}`, text: difficultyLabel[tip.difficulty] ?? tip.difficulty }),
    ]),
    el('h2', { class: 'tip-title' }, [titleButton]),
    el('p', { class: 'tip-summary', text: tip.summary || tip.body.slice(0, 160) }),
    tags,
    el('div', { class: 'tip-card-foot' }, [
      el('span', { class: 'tip-source' }, [sourceNode]),
      el('span', { class: 'vote-group' }, [countNode, voteButton]),
    ]),
  ]);
}

function renderActiveFilters() {
  const container = $('#active-filters');
  clear(container);

  const chips = [];
  if (state.q) chips.push(['Search', state.q, () => { state.q = ''; state.page = 1; apply(); }]);
  if (state.category) chips.push(['Category', state.category, () => { state.category = ''; state.page = 1; apply(); }]);
  if (state.difficulty) {
    chips.push(['Level', difficultyLabel[state.difficulty] ?? state.difficulty, () => { state.difficulty = ''; state.page = 1; apply(); }]);
  }
  if (state.tag) chips.push(['Tag', `#${state.tag}`, () => { state.tag = ''; state.page = 1; apply(); }]);

  container.hidden = chips.length === 0;
  if (chips.length === 0) return;

  container.append(el('span', { class: 'muted', text: 'Filters:' }));
  for (const [label, value, onClear] of chips) {
    container.append(
      el('span', { class: 'filter-pill' }, [
        `${label}: ${value}`,
        el('button', { type: 'button', text: '✕', 'aria-label': `Remove ${label} filter`, onclick: onClear }),
      ]),
    );
  }
  container.append(
    el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Clear all',
      onclick: () => {
        state.q = '';
        state.category = '';
        state.difficulty = '';
        state.tag = '';
        state.page = 1;
        apply();
      },
    }),
  );
}

function renderCategoryNav(categories, total) {
  const nav = $('#category-nav');
  clear(nav);

  const makeItem = (id, label, count) =>
    el(
      'button',
      {
        type: 'button',
        class: 'category-item',
        'aria-current': state.category === id ? 'true' : 'false',
        onclick: () => {
          state.category = state.category === id ? '' : id;
          state.page = 1;
          apply();
        },
      },
      [
        el('span', { class: 'category-dot', 'aria-hidden': 'true' }),
        el('span', { class: 'category-label', text: label }),
        el('span', { class: 'category-count', text: String(count) }),
      ],
    );

  nav.append(makeItem('', 'All categories', total));
  for (const category of categories) {
    nav.append(makeItem(category.id, category.label, category.count));
  }
}

function renderTagCloud(tags) {
  const cloud = $('#tag-cloud');
  clear(cloud);
  for (const entry of tags.slice(0, 26)) {
    cloud.append(
      el(
        'button',
        {
          type: 'button',
          class: 'tag-chip',
          'aria-pressed': state.tag === entry.tag ? 'true' : 'false',
          onclick: () => {
            state.tag = state.tag === entry.tag ? '' : entry.tag;
            state.page = 1;
            apply();
          },
        },
        [entry.tag, el('span', { class: 'tag-chip-count', text: String(entry.count) })],
      ),
    );
  }
}

function renderStats(stats) {
  const box = $('#rail-stats');
  clear(box);
  const rows = [
    ['Tips', stats.publishedTips],
    ['Categories', stats.categories],
    ['Tags', stats.distinctTags],
    ['Helpful votes', stats.totalVotes],
  ];
  for (const [label, value] of rows) {
    box.append(el('div', { class: 'rail-stat' }, [el('span', { text: label }), el('strong', { text: String(value) })]));
  }
  $('#brand-sub').textContent = `${stats.publishedTips} tips · ${stats.categories} categories`;
  $('#search-input').placeholder = `Search ${stats.publishedTips} tips — try “seed phrase”, “fees”, “privacy”…`;
}

function renderResults(payload) {
  const grid = $('#tip-list');
  const empty = $('#empty-state');
  const pagination = $('#pagination');
  const meta = payload.meta ?? {};
  const items = payload.data ?? [];

  clear(grid);
  grid.setAttribute('aria-busy', 'false');

  if (items.length === 0) {
    empty.hidden = false;
    pagination.hidden = true;
    $('#result-title').textContent = 'No results';
    $('#result-meta').textContent = 'Nothing matched the current filters.';
    return;
  }

  empty.hidden = true;
  for (const tip of items) grid.append(renderTipCard(tip));

  const total = meta.total ?? items.length;
  const totalPages = meta.totalPages ?? 1;
  const page = meta.page ?? 1;

  const activeFilterCount = [state.q, state.category, state.difficulty, state.tag].filter(Boolean).length;
  $('#result-title').textContent = state.q
    ? `Results for “${state.q}”`
    : activeFilterCount > 0
      ? 'Filtered tips'
      : 'All tips';
  $('#result-meta').textContent =
    `${total} tip${total === 1 ? '' : 's'} · showing ${(page - 1) * (meta.limit ?? PAGE_SIZE) + 1}–` +
    `${(page - 1) * (meta.limit ?? PAGE_SIZE) + items.length} · sorted by ${sortLabel(meta.query?.sort ?? state.sort)}`;

  pagination.hidden = totalPages <= 1;
  $('#page-status').textContent = `Page ${page} of ${totalPages}`;
  $('#prev-page').disabled = !meta.hasPrev;
  $('#next-page').disabled = !meta.hasNext;

  renderActiveFilters();
}

function sortLabel(sort) {
  return { relevance: 'best match', score: 'most helpful', recent: 'newest', title: 'title' }[sort] ?? sort;
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

async function loadTips() {
  if (inFlight) inFlight.abort();
  inFlight = new AbortController();
  const signal = inFlight.signal;

  const grid = $('#tip-list');
  if (grid.children.length === 0) skeletons();
  grid.setAttribute('aria-busy', 'true');

  const params = new URLSearchParams({
    page: String(state.page),
    limit: String(state.limit),
    sort: state.q && !sortTouched ? 'relevance' : state.sort,
    order: state.order,
  });
  if (state.q) params.set('q', state.q);
  if (state.category) params.set('category', state.category);
  if (state.difficulty) params.set('difficulty', state.difficulty);
  if (state.tag) params.set('tag', state.tag);

  try {
    const payload = await api(`${API}/tips?${params}`, { signal });
    renderResults(payload);
  } catch (error) {
    if (error.name === 'AbortError') return;
    grid.setAttribute('aria-busy', 'false');
    clear(grid);
    $('#result-title').textContent = 'Could not load tips';
    $('#result-meta').textContent = error.message;
    toast(error.message, 'error');
  }
}

async function loadSidebar() {
  try {
    const [categories, tags, stats] = await Promise.all([
      api(`${API}/categories`),
      api(`${API}/tags?limit=40`),
      api(`${API}/stats`),
    ]);
    renderCategoryNav(categories.data ?? [], stats.data?.publishedTips ?? 0);
    renderTagCloud(tags.data ?? []);
    renderStats(stats.data ?? {});
  } catch (error) {
    toast(`Sidebar data unavailable: ${error.message}`, 'error');
  }
}

function apply(options = {}) {
  writeStateToUrl(options.push !== false);
  syncControls();
  syncSortOptions();
  loadTips();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function castVote(tip, button, countNode) {
  if (votedSet().has(tip.slug)) {
    toast('You have already marked this tip as helpful.', 'info', 2600);
    return;
  }
  button.disabled = true;
  try {
    const payload = await api(`${API}/tips/${encodeURIComponent(tip.slug)}/vote`, { method: 'POST' });
    const score = payload.data?.score;
    if (typeof score === 'number') {
      countNode.textContent = String(score);
      tip.score = score;
    }
    if (payload.data?.counted) {
      rememberVote(tip.slug);
      button.dataset.voted = 'true';
      button.title = 'You found this helpful';
      toast('Thanks — your vote was recorded.', 'success', 2400);
    } else {
      toast('That vote had already been counted.', 'info', 2600);
    }
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function surpriseMe() {
  try {
    const payload = await api(`${API}/tips/random`);
    openDetail(payload.data);
  } catch (error) {
    toast(error.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Modal infrastructure
// ---------------------------------------------------------------------------

function openModal({ title, body, footer, labelledBy = 'modal-title' }) {
  closeModal();
  lastFocus = document.activeElement;

  const heading = el('h2', { id: labelledBy, text: title });
  const closeButton = el('button', {
    type: 'button',
    class: 'modal-close',
    'aria-label': 'Close dialog',
    text: '✕',
    onclick: closeModal,
  });

  const modal = el(
    'div',
    { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': labelledBy },
    [
      el('div', { class: 'modal-head' }, [heading, closeButton]),
      el('div', { class: 'modal-body' }, [body]),
      footer ? el('div', { class: 'modal-foot' }, [footer]) : null,
    ],
  );

  const backdrop = el(
    'div',
    {
      class: 'modal-backdrop',
      onclick: (event) => {
        if (event.target === backdrop) closeModal();
      },
    },
    [modal],
  );

  const root = $('#modal-root');
  clear(root);
  root.append(backdrop);

  const focusable = modal.querySelector('input, textarea, select, button:not(.modal-close)') ?? closeButton;
  focusable.focus();

  return { modal, backdrop };
}

function closeModal() {
  const root = $('#modal-root');
  if (!root.firstChild) return;
  clear(root);
  if (lastFocus instanceof HTMLElement) lastFocus.focus();
  lastFocus = null;
}

function trapFocus(event) {
  if (event.key === 'Escape') {
    closeModal();
    return;
  }
  if (event.key !== 'Tab') return;

  const root = $('#modal-root');
  const focusables = root.querySelectorAll('button, input, textarea, select, a[href]');
  if (focusables.length === 0) return;

  const first = focusables[0];
  const last = focusables[focusables.length - 1];

  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

// ---------------------------------------------------------------------------
// Detail modal
// ---------------------------------------------------------------------------

function openDetail(tip) {
  const voted = votedSet().has(tip.slug);

  const countNode = el('span', { class: 'vote-count', text: String(tip.score) });
  const voteButton = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-vote',
      'data-voted': voted ? 'true' : 'false',
      text: '▲ Helpful',
      onclick: (event) => castVote(tip, event.currentTarget, countNode),
    },
  );

  const body = el('div', {}, [
    el('div', { class: 'detail-meta' }, [
      el('span', { class: 'badge badge-category', text: tip.categoryLabel }),
      el('span', { class: `badge badge-${tip.difficulty}`, text: difficultyLabel[tip.difficulty] ?? tip.difficulty }),
      el('span', { class: 'badge', text: `added ${relativeDate(tip.createdAt)}` }),
    ]),
    el('p', { class: 'tip-summary', text: tip.summary }),
    el('p', { class: 'detail-body', text: tip.body }),
    el('div', { class: 'tip-tags', style: 'margin-top:16px' }, tip.tags.map((tag) => el('span', { class: 'tip-tag', text: `#${tag}` }))),
    el('div', { class: 'detail-source' }, [
      'Source: ',
      tip.source.url
        ? el('a', { href: tip.source.url, target: '_blank', rel: 'noopener noreferrer', text: tip.source.name })
        : el('span', { text: tip.source.name }),
    ]),
  ]);

  openModal({
    title: tip.title,
    body,
    footer: [
      el('span', { class: 'muted', style: 'font-size:12.5px' }, ['Tip ID ', el('code', { text: tip.slug })]),
      el('span', { class: 'vote-group' }, [countNode, voteButton]),
    ],
  });
}

// ---------------------------------------------------------------------------
// Submit modal
// ---------------------------------------------------------------------------

/**
 * Maps a server validation path onto the form field it belongs to.
 *
 * The API reports paths like `body.source.name` while the form names its rows
 * `tip-source-name`, so the mapping is explicit rather than derived — guessing
 * would silently stop highlighting fields when either side is renamed.
 */
const FIELD_FOR_PATH = {
  title: 'tip-title',
  body: 'tip-body',
  summary: 'tip-summary',
  category: 'tip-category',
  difficulty: 'tip-difficulty',
  tags: 'tip-tags',
  source: 'tip-source-name',
  'source.name': 'tip-source-name',
  'source.url': 'tip-source-url',
};

function fieldForIssuePath(path) {
  const normalised = String(path).replace(/^body\./u, '').split(/[[\]]/u)[0];
  return FIELD_FOR_PATH[normalised] ?? `tip-${normalised}`;
}

function fieldRow({ id, label, hint, control }) {
  return el('div', { class: 'form-row', 'data-field': id }, [
    el('label', { for: id }, [label, hint ? el('span', { class: 'hint', text: ` ${hint}` }) : null]),
    control,
  ]);
}

async function openSubmitForm() {
  let categories = [];
  try {
    const payload = await api(`${API}/categories`);
    categories = payload.data ?? [];
  } catch {
    categories = [];
  }

  const titleInput = el('input', { id: 'tip-title', type: 'text', maxlength: '160', required: true, placeholder: 'Never type your seed phrase into a website' });
  const bodyInput = el('textarea', { id: 'tip-body', maxlength: '2000', required: true, placeholder: 'Explain the tip in a few sentences. Say what to do, and why it matters.' });
  const summaryInput = el('input', { id: 'tip-summary', type: 'text', maxlength: '280', placeholder: 'One-line takeaway (optional)' });
  const categorySelect = el('select', { id: 'tip-category' }, [
    el('option', { value: '', text: 'Choose a category…' }),
    ...categories.map((category) => el('option', { value: category.id, text: category.label })),
  ]);
  const difficultySelect = el('select', { id: 'tip-difficulty' }, [
    el('option', { value: 'beginner', text: 'Beginner' }),
    el('option', { value: 'intermediate', text: 'Intermediate' }),
    el('option', { value: 'advanced', text: 'Advanced' }),
  ]);
  const tagsInput = el('input', { id: 'tip-tags', type: 'text', placeholder: 'seed-phrase, backup (comma separated)' });
  const sourceNameInput = el('input', { id: 'tip-source-name', type: 'text', maxlength: '120', required: true, placeholder: 'Where does this come from?' });
  const sourceUrlInput = el('input', { id: 'tip-source-url', type: 'url', maxlength: '500', placeholder: 'https://… (optional)' });

  const errorBox = el('div', { class: 'form-error', id: 'submit-errors', role: 'alert' });

  const form = el('form', { class: 'form-grid', novalidate: true, id: 'submit-form' }, [
    fieldRow({ id: 'tip-title', label: 'Title', hint: '(8–160 characters)', control: titleInput }),
    fieldRow({ id: 'tip-body', label: 'The tip', hint: '(40–2000 characters)', control: bodyInput }),
    fieldRow({ id: 'tip-summary', label: 'Summary', hint: '(optional)', control: summaryInput }),
    el('div', { class: 'form-row-pair' }, [
      fieldRow({ id: 'tip-category', label: 'Category', control: categorySelect }),
      fieldRow({ id: 'tip-difficulty', label: 'Level', control: difficultySelect }),
    ]),
    fieldRow({ id: 'tip-tags', label: 'Tags', hint: '(up to 8, lowercase, dashes)', control: tagsInput }),
    el('div', { class: 'form-row-pair' }, [
      fieldRow({ id: 'tip-source-name', label: 'Source name', control: sourceNameInput }),
      fieldRow({ id: 'tip-source-url', label: 'Source URL', hint: '(optional)', control: sourceUrlInput }),
    ]),
    el('p', { class: 'form-note', text: 'Submissions are queued for review before they appear in the public collection.' }),
    errorBox,
  ]);

  const submitButton = el('button', { type: 'submit', class: 'btn btn-primary', form: 'submit-form', text: 'Submit for review' });

  const footer = [
    el('span', { class: 'muted', style: 'font-size:12.5px' }, ['Reviewed before publication.']),
    el('span', { style: 'display:flex;gap:8px' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: closeModal }),
      submitButton,
    ]),
  ];

  openModal({ title: 'Submit a tip', body: form, footer });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    clear(errorBox);
    for (const row of form.querySelectorAll('.form-row')) row.removeAttribute('data-invalid');

    const tags = tagsInput.value
      .split(',')
      .map((tag) => tag.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
      .filter(Boolean)
      .slice(0, 8);

    const payload = {
      title: titleInput.value.trim(),
      body: bodyInput.value.trim(),
      category: categorySelect.value,
      difficulty: difficultySelect.value,
      tags,
      source: { name: sourceNameInput.value.trim() },
    };
    const summary = summaryInput.value.trim();
    if (summary) payload.summary = summary;
    const sourceUrl = sourceUrlInput.value.trim();
    if (sourceUrl) payload.source.url = sourceUrl;

    submitButton.disabled = true;
    submitButton.textContent = 'Submitting…';

    try {
      const result = await api(`${API}/tips`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      closeModal();
      toast(`Thanks — “${result.data.title}” was queued for review.`, 'success', 5200);
    } catch (error) {
      submitButton.disabled = false;
      submitButton.textContent = 'Submit for review';

      const issues = error.details?.issues ?? [];
      for (const issue of issues) {
        const row = form.querySelector(`.form-row[data-field="${fieldForIssuePath(issue.path)}"]`);
        if (row) row.setAttribute('data-invalid', 'true');
      }

      errorBox.append(el('span', { text: error.message }));
      if (issues.length > 0) {
        errorBox.append(
          el(
            'ul',
            { class: 'issue-list' },
            issues.slice(0, 8).map((issue) => el('li', { text: `${issue.path}: ${issue.message}` })),
          ),
        );
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function applyStoredTheme() {
  let stored = null;
  try {
    stored = window.localStorage.getItem(THEME_KEY);
  } catch {
    stored = null;
  }
  if (stored === 'light' || stored === 'dark') {
    document.documentElement.dataset.theme = stored;
  }
  updateThemeIcon();
}

function currentTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'light' || explicit === 'dark') return explicit;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function updateThemeIcon() {
  const icon = $('#theme-icon');
  if (icon) icon.textContent = currentTheme() === 'dark' ? '☾' : '☀';
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    window.localStorage.setItem(THEME_KEY, next);
  } catch {
    // Persisting the preference is optional.
  }
  updateThemeIcon();
}

// ---------------------------------------------------------------------------
// Sort options (relevance only makes sense with a search term)
// ---------------------------------------------------------------------------

function syncSortOptions() {
  const select = $('#sort-select');
  const existing = select.querySelector('option[value="relevance"]');
  if (state.q && !existing) {
    select.prepend(el('option', { value: 'relevance', text: 'Best match' }));
  } else if (!state.q && existing) {
    existing.remove();
    if (state.sort === 'relevance') {
      state.sort = 'score';
      sortTouched = false;
    }
  }
  select.value = state.q && !sortTouched ? 'relevance' : state.sort;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

function wireEvents() {
  const searchInput = $('#search-input');

  const runSearch = debounce(() => {
    state.q = searchInput.value.trim();
    state.page = 1;
    if (!sortTouched) state.sort = state.q ? 'relevance' : 'score';
    // Typing replaces the history entry rather than adding one per keystroke.
    apply({ push: false });
  }, 280);

  searchInput.addEventListener('input', runSearch);
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      searchInput.value = '';
      state.q = '';
      state.page = 1;
      apply();
    }
  });

  $('#search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    state.q = searchInput.value.trim();
    state.page = 1;
    apply();
  });

  $('#search-clear').addEventListener('click', () => {
    searchInput.value = '';
    state.q = '';
    state.page = 1;
    apply();
  });

  $('#difficulty-select').addEventListener('change', (event) => {
    state.difficulty = event.target.value;
    state.page = 1;
    apply();
  });

  $('#sort-select').addEventListener('change', (event) => {
    state.sort = event.target.value;
    sortTouched = true;
    state.page = 1;
    apply();
  });

  $('#prev-page').addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      apply();
      $('#main').focus();
    }
  });

  $('#next-page').addEventListener('click', () => {
    state.page += 1;
    apply();
    $('#main').focus();
  });

  $('#clear-filters').addEventListener('click', () => {
    state.q = '';
    state.category = '';
    state.difficulty = '';
    state.tag = '';
    state.page = 1;
    apply();
  });

  $('#random-btn').addEventListener('click', surpriseMe);
  $('#submit-open').addEventListener('click', openSubmitForm);
  $('#theme-toggle').addEventListener('click', toggleTheme);

  document.addEventListener('keydown', (event) => {
    if ($('#modal-root').firstChild) {
      trapFocus(event);
      return;
    }
    // "/" focuses search, a convention users already expect.
    if (event.key === '/' && document.activeElement !== searchInput) {
      event.preventDefault();
      searchInput.focus();
    }
  });

  window.addEventListener('popstate', () => {
    readStateFromUrl();
    syncControls();
    syncSortOptions();
    loadTips();
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateThemeIcon);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main() {
  applyStoredTheme();
  readStateFromUrl();
  syncControls();
  syncSortOptions();
  wireEvents();
  await Promise.all([loadTips(), loadSidebar()]);
}

void main();
