/**
 * Emails the individuals and organizations that are missing a legal name or an address, and that contributed to
 * and/or were paid by a fiscal host above a given amount during a year.
 *
 * Dry run by default, use --run to send the emails. Requires a PERSONAL_TOKEN (scope "host") of a host admin.
 */

require('../env');

const { Command, InvalidArgumentError } = require('commander');
const { GraphQLClient, gql } = require('graphql-request');
const { pRateLimit } = require('p-ratelimit');

const PAGE_SIZE = 100;

const FIELDS = {
  LEGAL_NAME: 'legal name',
  ADDRESS: 'address',
};

const hostQuery = gql`
  query Host($slug: String!) {
    host(slug: $slug) {
      id
      slug
      currency
    }
  }
`;

const communityQuery = gql`
  query Community(
    $host: AccountReferenceInput!
    $type: [AccountType]
    $missingInformation: [MissingInformationField!]
    $totalContributed: AmountRangeWithYearInput
    $totalExpended: AmountRangeWithYearInput
    $orderBy: OrderByInput
    $limit: Int!
    $offset: Int!
  ) {
    community(
      host: $host
      type: $type
      missingInformation: $missingInformation
      totalContributed: $totalContributed
      totalExpended: $totalExpended
      orderBy: $orderBy
      limit: $limit
      offset: $offset
    ) {
      totalCount
      nodes {
        id
        slug
        type
        ... on Individual {
          isIncognito
        }
        ... on AccountWithHost {
          host {
            id
          }
        }
      }
    }
  }
`;

const accountQuery = gql`
  query AccountContributorInfo($id: String!, $host: AccountReferenceInput!) {
    account(id: $id) {
      id
      communityStats(host: $host) {
        pendingContributorInfoRequest {
          requestedAt
          fields
        }
      }
      ... on Organization {
        admins: members(role: [ADMIN]) {
          totalCount
        }
      }
    }
  }
`;

const requestMutation = gql`
  mutation RequestContributorInfo($input: RequestContributorInfoInput!) {
    requestContributorInfo(input: $input)
  }
`;

const parseInteger = (min, max) => (value) => {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < min || parsed > max) {
    throw new InvalidArgumentError(`Must be an integer between ${min} and ${max}.`);
  }
  return parsed;
};

const parseAmount = (value) => {
  if (!/^\d+(\.\d{1,2})?$/.test(value)) {
    throw new InvalidArgumentError('Must be a positive amount, like 250 or 5000.50.');
  }
  return Number(value);
};

const parseFields = (value) => {
  const choices = { 'legal-name': 'LEGAL_NAME', address: 'ADDRESS' };
  const fields = value.split(',').map((field) => choices[field.trim()]);
  if (fields.some((field) => !field)) {
    throw new InvalidArgumentError(`Must be a comma separated list of: ${Object.keys(choices).join(', ')}.`);
  }
  return [...new Set(fields)];
};

const parseTypes = (value) => {
  const choices = { individual: 'INDIVIDUAL', organization: 'ORGANIZATION' };
  const types = value.split(',').map((type) => choices[type.trim()]);
  if (types.some((type) => !type)) {
    throw new InvalidArgumentError(`Must be a comma separated list of: ${Object.keys(choices).join(', ')}.`);
  }
  return [...new Set(types)];
};

const getProgram = (argv) => {
  const program = new Command();
  program.exitOverride();
  program.showSuggestionAfterError();

  program.argument('<host-slug>', 'Slug of the fiscal host');
  program.requiredOption('--limit <count>', 'Maximum number of emails to send', parseInteger(1, 100000));
  program.option(
    '--year <yyyy>',
    'Year (UTC) the amounts apply to',
    parseInteger(2000, 2100),
    new Date().getUTCFullYear(),
  );
  program.option('--min-contributed <amount>', 'Contributed at least this much, in host currency', parseAmount);
  program.option('--min-received <amount>', 'Was paid at least this much, in host currency', parseAmount);
  program.option('--fields <list>', 'Information to request: legal-name,address (default: both)', parseFields);
  program.option('--type <list>', 'Account types: individual,organization (default: both)', parseTypes);
  program.option('--message <text>', 'Plain text message included in the email');
  program.option('--run', 'Send the emails');

  program.parse(argv);

  return program;
};

const getClient = () => {
  if (!process.env.PERSONAL_TOKEN) {
    throw new Error('Missing environment variable: PERSONAL_TOKEN');
  }

  const client = new GraphQLClient(`${process.env.API_URL}/graphql/v2`, {
    headers: { 'Personal-Token': process.env.PERSONAL_TOKEN },
  });
  const rateLimiter = pRateLimit({ interval: 60 * 1000, rate: 60 });

  return (query, variables) => rateLimiter(() => client.request(query, variables));
};

/**
 * Accounts matching any of the amount conditions and missing any of the fields, with the fields each one is missing.
 * The API filters amounts with "and", so each condition and field is fetched on its own and merged here.
 */
const fetchCandidates = async (request, host, { year, minContributed, minReceived, fields, types }) => {
  const conditions = [];
  if (minContributed !== undefined) {
    conditions.push({ arg: 'totalContributed', orderBy: 'TOTAL_CONTRIBUTED', min: minContributed });
  }
  if (minReceived !== undefined) {
    conditions.push({ arg: 'totalExpended', orderBy: 'TOTAL_EXPENDED', min: minReceived });
  }

  const candidates = new Map();
  for (const { arg, orderBy, min } of conditions) {
    for (const field of fields) {
      let offset = 0;
      let totalCount = 0;
      do {
        const { community } = await request(communityQuery, {
          host: { slug: host.slug },
          type: types,
          missingInformation: [field],
          [arg]: { gte: { value: min, currency: host.currency }, year },
          orderBy: { field: orderBy, direction: 'DESC' },
          limit: PAGE_SIZE,
          offset,
        });

        for (const account of community.nodes) {
          // Same exclusions as the API: incognito profiles, the host itself and the accounts it hosts
          if (account.isIncognito || account.id === host.id || account.host?.id === host.id) {
            continue;
          }
          if (!candidates.has(account.id)) {
            candidates.set(account.id, { ...account, missingFields: new Set() });
          }
          candidates.get(account.id).missingFields.add(field);
        }

        totalCount = community.totalCount;
        offset += PAGE_SIZE;
      } while (offset < totalCount);
    }
  }

  return [...candidates.values()];
};

async function main(argv = process.argv) {
  const program = getProgram(argv);
  const options = program.opts();
  const [hostSlug] = program.args;
  const {
    limit,
    year,
    minContributed,
    minReceived,
    message,
    run,
    fields = Object.keys(FIELDS),
    type: types = ['INDIVIDUAL', 'ORGANIZATION'],
  } = options;

  if (minContributed === undefined && minReceived === undefined) {
    throw new Error('Set at least one of --min-contributed or --min-received');
  }

  if (!run) {
    console.log(`This is a dry run, run the script with --run to send the emails.`);
  }

  const request = getClient();
  const { host } = await request(hostQuery, { slug: hostSlug });
  const candidates = await fetchCandidates(request, host, { year, minContributed, minReceived, fields, types });
  console.log(`${candidates.length} accounts with missing information match for ${host.slug} in ${year}.`);

  let emails = 0;
  const counts = { requested: 0, alreadyRequested: 0, noAdmin: 0, overLimit: 0, failed: 0 };
  for (const candidate of candidates) {
    if (emails >= limit) {
      break;
    }

    const { account } = await request(accountQuery, { id: candidate.id, host: { slug: host.slug } });

    // Don't ask again for information that was already requested, manually or by the API's daily job
    const pending = account.communityStats?.pendingContributorInfoRequest?.fields || [];
    const fields = [...candidate.missingFields].filter((field) => !pending.includes(field));
    if (!fields.length) {
      counts.alreadyRequested++;
      continue;
    }

    // The API emails every admin of an organization
    const recipients = account.admins ? account.admins.totalCount : 1;
    const label = `${candidate.slug}: ${fields.map((field) => FIELDS[field]).join(' and ')}`;
    if (!recipients) {
      counts.noAdmin++;
      console.warn(`Skipping ${label} (no admin)`);
      continue;
    } else if (emails + recipients > limit) {
      counts.overLimit++;
      console.warn(`Skipping ${label} (${recipients} emails would exceed the limit)`);
      continue;
    }

    if (run) {
      try {
        await request(requestMutation, {
          input: { host: { slug: host.slug }, account: { id: candidate.id }, fields, message },
        });
      } catch (e) {
        counts.failed++;
        console.error(`Failed ${label}: ${e.response?.errors?.[0]?.message || e.message}`);
        continue;
      }
    }

    emails += recipients;
    counts.requested++;
    console.log(`${run ? 'Requested' : 'Would request'} ${label} (${recipients} email(s))`);
  }

  console.log(
    `Done: ${emails}/${limit} emails ${run ? 'sent' : 'would be sent'} to ${counts.requested} accounts. Skipped: ` +
      `${counts.alreadyRequested} already requested, ${counts.noAdmin} without admin, ` +
      `${counts.overLimit} over the limit. Failed: ${counts.failed}.`,
  );

  if (counts.failed) {
    process.exitCode = 1;
  }
}

if (!module.parent) {
  main()
    .then(() => process.exit())
    .catch((e) => {
      if (e.name !== 'CommanderError') {
        console.error(e.message);
      }

      process.exit(e.exitCode ?? 1);
    });
}
