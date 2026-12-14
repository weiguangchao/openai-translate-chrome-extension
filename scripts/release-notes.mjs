import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const PULL_REQUEST_SUFFIX = /\(#(\d+)\)$/;
const MERGE_SUBJECT = /^Merge pull request #(\d+) /;
const KIND = /^(fix|perf)(?:\([^)]*\))?!?:/i;
const SCOPES = /^[a-z]+\(([^)]*)\)!?:/i;
const INTERNAL_SCOPES = new Set(['agents', 'ci', 'debug', 'e2e', 'skills', 'test']);
const BODY_LIMIT = 300;
const HIGHLIGHT_LIMIT = 7;

export const RULES = `Write up to 7 highlights for the Subline release notes. Subline is a Chrome extension that shows bilingual subtitles on YouTube and X.

Give a feature a highlight only when it lets users do something they could not do before, removes a real limitation they hit in normal use, or cuts meaningful steps or wait time from a common task. Judge the outcome, regardless of the commit prefix. A new setting, a large diff, or support for one more edge case is not enough.

A change that stops an existing setup from working until the user acts, or removes a supported site or feature, always gets a highlight that says what changed and what to do.

Lead with that change, then new capabilities. Give a bug fix its own highlight only when the source shows lost work or a core workflow that users could not complete in normal use. Leave isolated failures, cosmetic polish, and routine fixes in the count. Skip internal work, docs, tests, CI, agent skills, and dependency bumps. Group changes only when they deliver the same user outcome. Seven is a ceiling. Stop when the qualifying changes run out, even if that leaves zero highlights.

Each highlight has a short feature name and one sentence of at most 20 words. Say what the user can do or what now works. Use names people see in the extension and leave out protocol or implementation details. Describe the shipped behavior at the end of the range. Skip dev-build-only features. No title, headings, introduction, hype, PR numbers, or em dashes. Write in English.

Save JSON to .github/release-highlights.json as {"version": "X.Y.Z", "highlights": [...]} in the release pull request. For each highlight, give "label" (plain text, no final period), "detail" (one sentence), and "changes" (the bracketed ids of all changes it covers). The release script adds the formatting, count of remaining fixes and performance improvements, and contributor credit.`;

export function pullRequestNumber(subject) {
  const match = PULL_REQUEST_SUFFIX.exec(subject) ?? MERGE_SUBJECT.exec(subject);
  return match ? Number(match[1]) : undefined;
}

export function isUserFacing(subject) {
  const scopes = SCOPES.exec(subject)?.[1]?.split(',');
  return !scopes?.every((scope) => INTERNAL_SCOPES.has(scope.trim().toLowerCase()));
}

export function releaseEntries(commits, pullRequests) {
  return commits.map((commit) => {
    const number = pullRequestNumber(commit.subject);
    const pullRequest = number === undefined ? undefined : pullRequests.get(number);
    if (!pullRequest) return { ...commit, id: commit.sha.slice(0, 7), pullRequest };
    const title = pullRequest.title.replace(PULL_REQUEST_SUFFIX, '').trim();
    return { ...commit, id: `#${number}`, subject: `${title} (#${number})`, pullRequest };
  });
}

export function countContributors(entries) {
  const people = new Set();
  const prAuthorNames = new Set();
  const directAuthors = [];
  for (const { authorName, pullRequest } of entries) {
    const author = pullRequest?.author;
    if (!author) {
      directAuthors.push(authorName);
      continue;
    }
    if (author.__typename === 'Bot' || author.login.endsWith('[bot]')) continue;
    people.add(author.login);
    prAuthorNames.add(authorName);
    if (author.name) prAuthorNames.add(author.name);
  }
  for (const name of directAuthors)
    if (!name.endsWith('[bot]') && !prAuthorNames.has(name)) people.add(name);
  return people.size;
}

function trimBody(body) {
  const [prose = ''] = body.split(
    /\n#+\s*(?:Verification|Test|Testing|Screenshots|Before|After)\b/i,
  );
  const text = prose
    .split('\n')
    .filter((line) => line.trim() !== '' && !/^\s*[!|#<]/.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= BODY_LIMIT) return text;
  return `${text.slice(0, BODY_LIMIT).replace(/[\uD800-\uDBFF]$/, '')}...`;
}

export function changeList(entries) {
  return entries
    .filter(({ subject }) => isUserFacing(subject))
    .flatMap(({ id, subject, pullRequest }) => {
      const source = `[${id}] ${subject}`;
      if (!pullRequest) return [source];
      const line = `${source} [+${pullRequest.additions} -${pullRequest.deletions}, ${pullRequest.changedFiles} files]`;
      const body = trimBody(pullRequest.body ?? '');
      return body ? [line, `  > ${body}`] : [line];
    })
    .join('\n');
}

export function readHighlights(text, version) {
  const parsed = JSON.parse(text);
  if (parsed?.version !== version.replace(/^v/, ''))
    throw new Error(`Highlights are for ${parsed?.version}, not ${version}`);
  if (!Array.isArray(parsed.highlights)) throw new Error('Highlights file has no highlights array');
  return parsed.highlights.map((highlight) => {
    const { label, detail, changes } = highlight ?? {};
    if (
      typeof label !== 'string' ||
      !label.trim() ||
      typeof detail !== 'string' ||
      !detail.trim() ||
      !Array.isArray(changes) ||
      !changes.length ||
      !changes.every((id) => typeof id === 'string')
    )
      throw new Error(`Malformed highlight: ${JSON.stringify(highlight)}`);
    return { label: label.trim(), detail: detail.trim(), changes };
  });
}

export function formatSummary(entries, selected) {
  if (selected.length > HIGHLIGHT_LIMIT)
    throw new Error(`At most ${HIGHLIGHT_LIMIT} highlights, got ${selected.length}`);
  const ids = new Set(entries.map(({ id }) => id));
  const covered = new Set(selected.flatMap(({ changes }) => changes));
  for (const id of covered)
    if (!ids.has(id)) throw new Error(`Highlight names unknown change ${id}`);
  const bullets = selected.map(
    ({ label, detail }) => `- **${label.replace(/\.$/, '')}.** ${detail}`,
  );
  const remaining = entries.flatMap(({ id, subject }) =>
    covered.has(id) || !isUserFacing(subject) ? [] : (KIND.exec(subject)?.[1]?.toLowerCase() ?? []),
  );
  if (!remaining.length) return bullets.join('\n');
  const count = remaining.length;
  let kind = 'bug fixes and performance improvements';
  if (!remaining.includes('perf')) kind = count === 1 ? 'bug fix' : 'bug fixes';
  if (!remaining.includes('fix'))
    kind = count === 1 ? 'performance improvement' : 'performance improvements';
  return bullets.length
    ? `${bullets.join('\n')}\n\n### Plus ${count} more ${kind}.`
    : `**${count} ${kind}.**`;
}

export function releaseHeader(version, changes, contributors) {
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  return `**v${version.replace(/^v/, '')}** · ${plural(changes, 'change')} from ${plural(contributors, 'contributor')}`;
}

export function assembleNotes(header, summary, fullChangelog) {
  const folded = `<details>\n<summary>Full changelog</summary>\n\n${fullChangelog.trim()}\n\n</details>\n`;
  return [header, summary, folded].filter(Boolean).join('\n\n');
}

const run = (command, args) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function readCommits(range) {
  return run('git', ['log', '--first-parent', '--reverse', '--format=%H%x1f%s%x1f%an', range])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', subject = '', authorName = ''] = line.split('\x1f');
      return { sha, subject, authorName };
    });
}

function readPullRequests(repository, numbers) {
  const [owner, name] = repository.split('/');
  const pullRequests = new Map();
  for (let start = 0; start < numbers.length; start += 50) {
    const fields = numbers
      .slice(start, start + 50)
      .map(
        (number) =>
          `pr${number}: pullRequest(number: ${number}) { title body additions deletions changedFiles author { __typename login ... on User { name } } }`,
      )
      .join('\n');
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const response = JSON.parse(
      run('gh', [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
      ]),
    );
    for (const [alias, pullRequest] of Object.entries(response.data.repository))
      if (pullRequest) pullRequests.set(Number(alias.slice(2)), pullRequest);
  }
  return pullRequests;
}

function readFullChangelog({ repository, tag, ref, previousTag }) {
  const args = [
    'api',
    `repos/${repository}/releases/generate-notes`,
    '-f',
    `tag_name=${tag}`,
    '-f',
    `target_commitish=${ref}`,
  ];
  if (previousTag) args.push('-f', `previous_tag_name=${previousTag}`);
  return JSON.parse(run('gh', args)).body;
}

function readEntries({ repository, ref, previousTag }) {
  const commits = readCommits(previousTag ? `${previousTag}..${ref}` : ref);
  if (!commits.length) throw new Error(`No commits in ${previousTag}..${ref}`);
  const numbers = [...new Set(commits.flatMap(({ subject }) => pullRequestNumber(subject) ?? []))];
  return releaseEntries(commits, readPullRequests(repository, numbers));
}

const USAGE = `Usage:
  node scripts/release-notes.mjs changes --repository owner/name --tag vX.Y.Z [--ref <commit>] --previous-tag vX.Y.Z
  node scripts/release-notes.mjs write --repository owner/name --tag vX.Y.Z [--ref <commit>] [--previous-tag vX.Y.Z] [--highlights <file>] --output <file>`;

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repository: { type: 'string' },
      tag: { type: 'string' },
      ref: { type: 'string' },
      'previous-tag': { type: 'string' },
      highlights: { type: 'string' },
      output: { type: 'string' },
    },
  });
  const [command] = positionals;
  const { repository, tag, output } = values;
  const ref = values.ref ?? tag;
  const previousTag = values['previous-tag'];
  if (!repository || !tag || !ref) throw new Error(USAGE);
  if (command === 'changes') {
    if (!previousTag) throw new Error(USAGE);
    process.stdout.write(
      `${RULES}\n\nChanges:\n${changeList(readEntries({ repository, ref, previousTag }))}\n`,
    );
    return;
  }
  if (command !== 'write' || !output) throw new Error(USAGE);
  const fullChangelog = readFullChangelog({ repository, tag, ref, previousTag });
  let notes;
  if (previousTag) {
    if (!values.highlights)
      throw new Error(`${USAGE}\nA release after ${previousTag} needs --highlights`);
    if (!existsSync(values.highlights))
      throw new Error(
        `${values.highlights} is missing. Run \`node scripts/release-notes.mjs changes --repository ${repository} --tag ${tag} --ref <commit> --previous-tag ${previousTag}\`, write the highlights it asks for, and commit them in the release pull request.`,
      );
    const entries = readEntries({ repository, ref, previousTag });
    notes = assembleNotes(
      releaseHeader(tag, entries.length, countContributors(entries)),
      formatSummary(entries, readHighlights(readFileSync(values.highlights, 'utf8'), tag)),
      fullChangelog,
    );
  } else {
    notes = assembleNotes(`**v${tag.replace(/^v/, '')}** · Initial release`, '', fullChangelog);
  }
  writeFileSync(`${output}.tmp`, notes);
  renameSync(`${output}.tmp`, output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
