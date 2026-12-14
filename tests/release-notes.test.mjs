import { describe, expect, it } from 'vitest';
import {
  assembleNotes,
  countContributors,
  formatSummary,
  readHighlights,
  releaseEntries,
  releaseHeader,
  changeList,
} from '../scripts/release-notes.mjs';

const pullRequest = (title, login = 'dev', extra = {}) => ({
  title,
  body: '',
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  author: { __typename: 'User', login, name: null },
  ...extra,
});

describe('release notes', () => {
  it('names merge commits and squash commits by their pull request title', () => {
    const entries = releaseEntries(
      [
        { sha: 'aaaaaaa1', subject: 'Merge pull request #7 from dev/branch', authorName: 'Dev' },
        { sha: 'bbbbbbb2', subject: 'fix(x): old title (#8)', authorName: 'Dev' },
        { sha: 'ccccccc3', subject: 'chore: direct push', authorName: 'Dev' },
      ],
      new Map([
        [7, pullRequest('feat(ui): interface language')],
        [8, pullRequest('fix(x): keep the language (#8)')],
      ]),
    );
    expect(entries.map(({ id, subject }) => [id, subject])).toEqual([
      ['#7', 'feat(ui): interface language (#7)'],
      ['#8', 'fix(x): keep the language (#8)'],
      ['ccccccc', 'chore: direct push'],
    ]);
  });

  it('counts pull request authors and direct pushers without bots or duplicates', () => {
    const entries = releaseEntries(
      [
        { sha: '1', subject: 'a (#1)', authorName: 'Dev Name' },
        { sha: '2', subject: 'b (#2)', authorName: 'bot' },
        { sha: '3', subject: 'c', authorName: 'Dev Name' },
        { sha: '4', subject: 'd', authorName: 'Other' },
      ],
      new Map([
        [1, pullRequest('a', 'dev')],
        [2, pullRequest('b', 'renovate', { author: { __typename: 'Bot', login: 'renovate' } })],
      ]),
    );
    expect(countContributors(entries)).toBe(2);
  });

  it('lists each change by id with trimmed pull request prose', () => {
    const entries = releaseEntries(
      [
        { sha: '1', subject: 'feat: a (#1)', authorName: 'Dev' },
        { sha: 'abcdef12', subject: 'chore: b', authorName: 'Dev' },
        { sha: 'fedcba98', subject: 'fix(skills): c', authorName: 'Dev' },
      ],
      new Map([
        [
          1,
          pullRequest('feat: a', 'dev', {
            body: 'Why it matters.\n\n![shot](x.png)\n## Verification\nnpm test',
          }),
        ],
      ]),
    );
    expect(changeList(entries)).toBe(
      '[#1] feat: a (#1) [+1 -0, 1 files]\n  > Why it matters.\n[abcdef1] chore: b',
    );
  });

  it('formats highlights and counts uncovered fixes and performance work', () => {
    const entries = [
      'feat: a',
      'perf: b',
      'fix: c',
      'fix(x): d',
      'chore: e',
      'fix(skills,ci): f',
      'fix(ci,ui): g',
    ].map((subject, index) => ({ id: `#${index + 1}`, subject }));
    const highlights = readHighlights(
      JSON.stringify({
        version: '0.1.5',
        highlights: [
          { label: 'Interface language.', detail: 'Choose a language.', changes: ['#1'] },
          { label: 'Faster seeking', detail: 'Captions land sooner.', changes: ['#2'] },
        ],
      }),
      'v0.1.5',
    );
    expect(formatSummary(entries, highlights)).toBe(
      '- **Interface language.** Choose a language.\n- **Faster seeking.** Captions land sooner.\n\n### Plus 3 more bug fixes.',
    );
    expect(formatSummary(entries, [])).toBe('**4 bug fixes and performance improvements.**');
    expect(formatSummary([{ id: '#1', subject: 'perf: a' }], [])).toBe(
      '**1 performance improvement.**',
    );
  });

  it('rejects highlights the release cannot trust', () => {
    const file = (highlights, version = '0.1.5') => JSON.stringify({ version, highlights });
    expect(() => readHighlights(file([]), 'v0.1.6')).toThrow('not v0.1.6');
    expect(() =>
      readHighlights(file([{ label: 'A', detail: 'B', changes: [] }]), 'v0.1.5'),
    ).toThrow('Malformed');
    expect(() => readHighlights('not json', 'v0.1.5')).toThrow();
    const entries = [{ id: '#1', subject: 'feat: a' }];
    expect(() => formatSummary(entries, [{ label: 'A', detail: 'B', changes: ['#2'] }])).toThrow(
      'unknown change #2',
    );
    const eight = Array.from({ length: 8 }, () => ({ label: 'A', detail: 'B', changes: ['#1'] }));
    expect(() => formatSummary(entries, eight)).toThrow('At most 7');
  });

  it('puts the header first and folds the full changelog', () => {
    expect(releaseHeader('v0.1.5', 21, 1)).toBe('**v0.1.5** · 21 changes from 1 contributor');
    expect(assembleNotes('**v0.1.5**', '- **A.** B', "## What's Changed\n")).toBe(
      "**v0.1.5**\n\n- **A.** B\n\n<details>\n<summary>Full changelog</summary>\n\n## What's Changed\n\n</details>\n",
    );
  });
});
