require('../env');

const prompt = require('prompt');

const { Command } = require('commander');

const { request, gql } = require('graphql-request');
const { pRateLimit } = require('p-ratelimit');

const { get2FAHeadersFromPrompt } = require('../1kproject/lib');

const endpoint = process.env.PERSONAL_TOKEN
  ? `${process.env.API_URL}/graphql?personalToken=${process.env.PERSONAL_TOKEN}`
  : `${process.env.API_URL}/graphql/${process.env.API_KEY}`;

const rateLimiter = pRateLimit({
  interval: 60 * 1000, // 1 minute
  rate: 60, // 60 calls per interval
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_RETRIES = 5;

// Network errors from fetch include the request URL, which contains the personal token
const redact = (text) =>
  String(text)
    .replace(/personalToken=[^&\s"')]+/g, 'personalToken=***')
    .replace(/(\/graphql\/)[A-Za-z0-9_-]{16,}/g, '$1***');

const errorMessage = (err) => redact(err?.response?.errors?.[0]?.message || err?.message || err);

const isRetryable = (err) =>
  err?.response?.status === 429 ||
  (!err?.response && /fetch failed|socket hang up|network|timed? ?out|ECONN|ETIMEDOUT|ENOTFOUND/i.test(err?.message));

// Read-only queries, so it is always safe to send them again
async function rateLimitedRequest(query, variables) {
  for (let retry = 0; ; retry++) {
    try {
      return await rateLimiter(() => request(endpoint, query, variables));
    } catch (err) {
      if (!isRetryable(err) || retry >= MAX_RETRIES) {
        throw err;
      }
      const waitMs = 5000 * 2 ** retry;
      console.log(`  Request failed (${errorMessage(err)}), waiting ${waitMs / 1000}s before retry ${retry + 1}...`);
      await sleep(waitMs);
    }
  }
}

const fetchAll = async (query, variables, getPage) => {
  const nodes = [];
  for (let offset = 0; ; offset += 100) {
    const page = getPage(await rateLimitedRequest(query, { ...variables, offset }));
    nodes.push(...page.nodes);
    if (nodes.length >= page.totalCount || page.nodes.length === 0) {
      return nodes;
    }
  }
};

// "Ready to pay" is the pay disbursements queue, held expenses are the ones to release
const expensesQuery = (status) => gql`
  query Expenses($slug: String!, $offset: Int!) {
    expenses(
      account: { slug: $slug }
      includeChildrenExpenses: true
      status: ${status}
      limit: 100
      offset: $offset
      orderBy: { field: CREATED_AT, direction: ASC }
    ) {
      totalCount
      nodes {
        id
        legacyId
        onHold
        amountV2 {
          valueInCents
          currency
        }
        account {
          slug
        }
        permissions {
          canHold
          canRelease
        }
      }
    }
  }
`;

const processExpenseMutation = gql`
  mutation ProcessExpense($expense: ExpenseReferenceInput!, $action: ExpenseProcessAction!, $message: String) {
    processExpense(expense: $expense, action: $action, message: $message) {
      id
      onHold
    }
  }
`;

const expenseUrl = (expense) => `https://opencollective.com/${expense.account}/expenses/${expense.legacyId}`;

const formatAmount = (cents, currency) =>
  `${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${currency}`;

const countBy = (items, getKey) => {
  const counts = new Map();
  for (const item of items) {
    counts.set(getKey(item), (counts.get(getKey(item)) || 0) + 1);
  }
  return counts;
};

const totalsByCurrency = (expenses) => {
  const totals = new Map();
  for (const e of expenses) {
    totals.set(e.currency, (totals.get(e.currency) || 0) + e.cents);
  }
  return [...totals].map(([currency, cents]) => formatAmount(cents, currency)).join(', ');
};

const getProgram = (argv) => {
  const program = new Command();
  program.exitOverride();
  program
    .description('Put the ready to pay expenses (pay disbursements queue) of an account on hold, or release them')
    .option('--account <slug>', 'Account whose expenses (and its children) are processed', 'ecosystem-funds')
    .option('--message <text>', 'Message attached to the hold (or release) of each expense')
    .option('--release', 'Release the expenses that are on hold instead of putting the ready to pay ones on hold')
    .option('--limit <n>', 'Only offer to process the first n expenses', (v) => parseInt(v, 10))
    .option('--yubikey', 'To use a Yubikey for 2FA instead of TOPT.');
  program.parse(argv);
  return program;
};

async function main(argv = process.argv) {
  const program = getProgram(argv);
  const options = program.opts();
  const { account, message, release } = options;
  if (options.limit !== undefined && !(options.limit > 0)) {
    throw new Error('--limit must be a positive number');
  }

  const action = release ? 'RELEASE' : 'HOLD';
  const verb = release ? 'Release' : 'Put on hold';
  console.log(
    `Fetching ${release ? 'expenses on hold' : 'ready to pay expenses'} of ${account} (including children) from ${process.env.API_URL}...`,
  );
  const nodes = await fetchAll(
    expensesQuery(release ? 'ON_HOLD' : 'READY_TO_PAY'),
    { slug: account },
    (data) => data.expenses,
  );
  const all = nodes.map((node) => ({
    id: node.id,
    legacyId: node.legacyId,
    account: node.account.slug,
    cents: node.amountV2.valueInCents,
    currency: node.amountV2.currency,
    onHold: node.onHold,
    allowed: release ? node.permissions.canRelease : node.permissions.canHold,
  }));
  console.log(`Found ${all.length} expenses`);

  // Expenses already in the wanted state are skipped, the ones that are not allowed are listed
  const alreadyDone = all.filter((e) => (release ? !e.onHold : e.onHold));
  const notAllowed = all.filter((e) => !alreadyDone.includes(e) && !e.allowed);
  const todo = all.filter((e) => !alreadyDone.includes(e) && e.allowed);
  const expenses = todo.slice(0, options.limit);

  if (alreadyDone.length > 0) {
    console.log(`\nSkipping ${alreadyDone.length} expenses that are already ${release ? 'released' : 'on hold'}`);
  }
  if (notAllowed.length > 0) {
    console.log(`\nCannot ${release ? 'release' : 'put on hold'} (no permission) (${notAllowed.length})`);
    notAllowed.forEach((e) => console.log(`  - ${expenseUrl(e)}`));
  }

  if (expenses.length === 0) {
    console.log(`\nNothing to ${release ? 'release' : 'put on hold'}.`);
    return notAllowed.length > 0 ? 1 : 0;
  }

  console.log(`\n${verb}: ${expenses.length} expenses, total ${totalsByCurrency(expenses)}`);
  for (const [slug, count] of countBy(expenses, (e) => e.account)) {
    console.log(`  ${slug}: ${count}`);
  }
  expenses.forEach((e) => console.log(`  - ${formatAmount(e.cents, e.currency)}  ${expenseUrl(e)}`));

  if (!process.stdin.isTTY) {
    console.log('\nNot an interactive terminal, nothing was changed.');
    return 0;
  }

  prompt.start();
  const { answer } = await prompt.get({
    name: 'answer',
    description: `${verb} ${expenses.length} expenses? (y/N)`,
  });
  if (!/^y(es)?$/i.test(String(answer).trim())) {
    console.log('Not confirmed, nothing was changed.');
    return 0;
  }

  // Not retried on network errors, the action may have gone through
  let headers;
  const send = (variables) => rateLimiter(() => request(endpoint, processExpenseMutation, variables, headers));
  const failures = [];
  let done = 0;
  for (const expense of expenses) {
    const variables = { expense: { id: expense.id }, action, message };
    try {
      try {
        await send(variables);
      } catch (e) {
        if (!errorMessage(e).includes('Two-factor authentication')) {
          throw e;
        }
        headers = await get2FAHeadersFromPrompt(options);
        await send(variables);
      }
      done++;
      console.log(`  ${release ? 'Released' : 'On hold'} ${expenseUrl(expense)}`);
    } catch (e) {
      failures.push(expense);
      console.log(`  FAILED ${expenseUrl(expense)}: ${errorMessage(e)}`);
    }
  }

  console.log(`\n${done} expenses ${release ? 'released' : 'put on hold'}, ${failures.length} failed.`);
  return failures.length > 0 || notAllowed.length > 0 ? 1 : 0;
}

module.exports = { countBy, totalsByCurrency };

if (!module.parent) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      if (e instanceof Error && e.name === 'CommanderError') {
        return;
      }
      console.error(errorMessage(e));
      process.exit(1);
    });
}
