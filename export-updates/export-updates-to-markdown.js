require('../env');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { Command } = require('commander');
const { request, gql } = require('graphql-request');
const TurndownService = require('turndown');
const { gfm } = require('turndown-plugin-gfm');

const endpoint = process.env.PERSONAL_TOKEN
  ? `${process.env.API_URL}/graphql?personalToken=${process.env.PERSONAL_TOKEN}`
  : `${process.env.API_URL}/graphql/${process.env.API_KEY}`;

const PAGE_SIZE = 100;

const updatesQuery = gql`
  query Updates($slug: String!, $limit: Int!, $offset: Int!) {
    account(slug: $slug) {
      slug
      updates(limit: $limit, offset: $offset, onlyPublishedUpdates: true) {
        totalCount
        nodes {
          slug
          title
          summary
          html
          tags
          publishedAt
          createdAt
          fromAccount {
            name
          }
        }
      }
    }
  }
`;

const fetchAllUpdates = async (slug) => {
  const updates = [];
  let totalCount = Infinity;
  while (updates.length < totalCount) {
    const result = await request(endpoint, updatesQuery, { slug, limit: PAGE_SIZE, offset: updates.length });
    if (!result.account) {
      throw new Error(`Account "${slug}" not found`);
    }
    const { nodes, totalCount: total } = result.account.updates;
    totalCount = total;
    if (!nodes.length) {
      break;
    }
    updates.push(...nodes);
  }
  return { updates, totalCount };
};

const buildTurndown = () => {
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  turndown.use(gfm);
  // Keep embeds (videos etc.) instead of silently dropping them
  turndown.keep(['iframe', 'video', 'audio']);
  return turndown;
};

const yamlString = (value) => JSON.stringify(value ?? '');

const toFrontMatter = (update, slug) => {
  const date = update.publishedAt || update.createdAt;
  return [
    '---',
    `title: ${yamlString(update.title)}`,
    `slug: ${yamlString(update.slug)}`,
    `date: ${yamlString(date)}`,
    `author: ${yamlString(update.fromAccount?.name)}`,
    `tags: [${(update.tags || []).map(yamlString).join(', ')}]`,
    `original_url: ${yamlString(`https://opencollective.com/${slug}/updates/${update.slug}`)}`,
    '---',
    '',
  ].join('\n');
};

const objectId = () => crypto.randomBytes(12).toString('hex');

const slugify = (value) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * Build a Ghost JSON import (Settings > Labs > Import) from the original update HTML.
 * Authors are kept as hidden internal tags (`#byline-<name>`) so they can be bulk-reassigned in Ghost afterwards.
 */
/* eslint-disable camelcase -- Ghost's import schema uses snake_case */
const toGhostImport = (updates, slug) => {
  const tags = new Map();
  const postsTags = [];
  const getTag = (name, visibility) => {
    if (!tags.has(name)) {
      tags.set(name, { id: objectId(), name, slug: slugify(name), visibility });
    }
    return tags.get(name);
  };

  const posts = updates.map((update) => {
    const id = objectId();
    const publishedAt = update.publishedAt || update.createdAt;
    const tagNames = (update.tags || []).map((name) => getTag(name, 'public'));
    if (update.fromAccount?.name) {
      tagNames.push(getTag(`#byline-${update.fromAccount.name}`, 'internal'));
    }
    tagNames.forEach((tag, sortOrder) => postsTags.push({ post_id: id, tag_id: tag.id, sort_order: sortOrder }));

    return {
      id,
      title: update.title,
      slug: update.slug,
      html: update.html || '',
      type: 'post',
      status: 'published',
      visibility: 'public',
      custom_excerpt: update.summary || null,
      canonical_url: `https://opencollective.com/${slug}/updates/${update.slug}`,
      created_at: update.createdAt,
      updated_at: update.createdAt,
      published_at: publishedAt,
    };
  });

  return {
    db: [
      {
        meta: { exported_on: Date.now(), version: '5.0.0' },
        data: { posts, tags: [...tags.values()], posts_tags: postsTags },
      },
    ],
  };
};

/* eslint-enable camelcase */

const main = async (options) => {
  if (process.env.API_URL.includes('staging')) {
    console.warn(
      `Warning: API_URL is ${process.env.API_URL}. Set API_URL=https://api.opencollective.com for production.`,
    );
  }

  const { slug } = options;
  const outDir = path.resolve(options.out);
  fs.mkdirSync(outDir, { recursive: true });

  const { updates, totalCount } = await fetchAllUpdates(slug);
  console.log(`Fetched ${updates.length}/${totalCount} published updates from ${slug}`);

  if (options.format === 'ghost') {
    const file = path.join(outDir, 'ghost-import.json');
    fs.writeFileSync(file, JSON.stringify(toGhostImport(updates, slug), null, 2));
    console.log(`Wrote Ghost import for ${updates.length} updates to ${file}`);
    return;
  }

  const turndown = buildTurndown();
  const index = [];
  for (const update of updates) {
    const date = (update.publishedAt || update.createdAt).slice(0, 10);
    const filename = `${date}-${update.slug}.md`;
    // Drop trailing whitespace left by <br> tags and collapse the resulting runs of blank lines
    const body = turndown
      .turndown(update.html || '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    fs.writeFileSync(path.join(outDir, filename), `${toFrontMatter(update, slug)}\n# ${update.title}\n\n${body}\n`);
    index.push(`- ${date} — [${update.title}](${filename})`);
  }

  fs.writeFileSync(path.join(outDir, 'index.md'), `# ${slug} updates\n\n${index.join('\n')}\n`);
  console.log(`Wrote ${updates.length} files to ${outDir}`);
};

const program = new Command();
program
  .description('Export all published updates of a collective to Markdown files or a Ghost JSON import')
  .option('--slug <slug>', 'Account slug', 'opensource')
  .option('--format <format>', 'Output format: "markdown" or "ghost" (Ghost JSON import file)', 'markdown')
  .option('--out <dir>', 'Output directory', path.join(__dirname, '..', '..', 'osc-updates'))
  .action((options) => {
    main(options).catch((e) => {
      console.error(e);
      process.exit(1);
    });
  });

program.parse();
