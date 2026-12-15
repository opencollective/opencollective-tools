require('../env');

const fs = require('fs');

const { Command } = require('commander');
const csvParseSync = require('csv-parse/sync'); // eslint-disable-line node/no-missing-require
const prompt = require('prompt');

const { request, gql } = require('graphql-request');
const { pRateLimit } = require('p-ratelimit');

const { get2FAHeadersFromPrompt } = require('../1kproject/lib');
const { checkManifest } = require('./reconcile-manifest');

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
    if (page.nodes.length === 0 && nodes.length < page.totalCount) {
      throw new Error(`Incomplete OC response: received ${nodes.length} of ${page.totalCount} records`);
    }
    if (nodes.length >= page.totalCount) {
      return nodes;
    }
  }
};

const readyToPayExpensesQuery = gql`
  query ReadyToPayExpenses($slug: String!, $offset: Int!) {
    expenses(
      account: { slug: $slug }
      includeChildrenExpenses: true
      status: READY_TO_PAY
      limit: 100
      offset: $offset
      orderBy: { field: CREATED_AT, direction: ASC }
    ) {
      totalCount
      nodes {
        id
        legacyId
        amountV2 {
          valueInCents
          currency
        }
        account {
          slug
        }
        host {
          currency
        }
        payoutMethod {
          type
          name
          data
        }
      }
    }
  }
`;

const paidExpenseTransactionsQuery = gql`
  query PaidExpenseTransactions($slug: String!, $dateFrom: DateTime!, $offset: Int!) {
    account(slug: $slug) {
      transactions(
        type: DEBIT
        kind: [EXPENSE]
        hasExpense: true
        includeChildrenTransactions: true
        dateFrom: $dateFrom
        limit: 100
        offset: $offset
        orderBy: { field: CREATED_AT, direction: DESC }
      ) {
        totalCount
        nodes {
          createdAt
          isRefunded
          expense {
            legacyId
            amountV2 {
              valueInCents
              currency
            }
            account {
              slug
            }
            payoutMethod {
              type
              name
              data
            }
          }
        }
      }
    }
  }
`;

const payExpenseMutation = gql`
  mutation PayExpense($expense: ExpenseReferenceInput!, $paymentParams: ProcessExpensePaymentParams!) {
    processExpense(expense: $expense, action: PAY, paymentParams: $paymentParams) {
      id
      status
    }
  }
`;

// GitHub Sponsors charges 3% on payments, paid by the collective on top of the expense amount
const GITHUB_SPONSORS_FEE_RATE = 0.03;
const getFeeInCents = (cents) => Math.round(cents * GITHUB_SPONSORS_FEE_RATE);

// Payout methods hold either github.com/<user> or github.com/sponsors/<user>
const GITHUB_URL_REGEX = /github\.com\/(?:sponsors\/)?([A-Za-z0-9][A-Za-z0-9-]*)/i;

/** GitHub username from a link in the payout method (name first, then the raw data), lowercased */
const getGithubUsername = (payoutMethod) => {
  for (const text of [payoutMethod?.name, payoutMethod?.data && JSON.stringify(payoutMethod.data)]) {
    const match = text && String(text).match(GITHUB_URL_REGEX);
    if (match) {
      return match[1].toLowerCase();
    }
  }
  return null;
};

const parseAmountInCents = (s) => {
  const cleaned = String(s ?? '').replace(/[$,\s]/g, '');
  return /^\d+(\.\d+)?$/.test(cleaned) ? Math.round(parseFloat(cleaned) * 100) : null;
};

const normalizeUsername = (s) =>
  String(s ?? '')
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/+$/, '')
    .toLowerCase();

const formatCents = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

/** Returns the CSV rows (username, cents, line) and the rows that could not be read */
const parseCsv = (input) => {
  const records = csvParseSync.parse(input, { columns: true, bom: true, skip_empty_lines: true, trim: true });
  const rows = [];
  const malformed = [];
  records.forEach((record, i) => {
    const line = i + 2; // header is line 1
    const username = normalizeUsername(record['Maintainer username']);
    const cents = parseAmountInCents(record['Sponsorship amount in USD']);
    if (!username || cents === null) {
      malformed.push({ line, reason: !username ? 'missing username' : 'invalid amount' });
    } else {
      rows.push({ username, cents, line });
    }
  });
  return { rows, malformed };
};

const groupBy = (items, key) => {
  const groups = new Map();
  for (const item of items) {
    groups.set(item[key], [...(groups.get(item[key]) || []), item]);
  }
  return groups;
};

// The CSV amounts are whole dollars
const sameAmount = (a, b) => Math.floor(a.cents / 100) === Math.floor(b.cents / 100);

/**
 * Matches expenses to CSV rows on username AND amount, never summing. Amounts are compared as whole dollars (floored). Per username, expenses and rows with an equal
 * amount are paired one-to-one first. Whatever is left is paired in order as amount mismatches, and the remainder is
 * reported as missing on one side.
 */
const compare = (expenses, rows) => {
  const result = { matched: [], mismatched: [], missingFromCsv: [], missingOnOC: [] };
  const expensesByUser = groupBy(expenses, 'username');
  const rowsByUser = groupBy(rows, 'username');

  for (const username of new Set([...expensesByUser.keys(), ...rowsByUser.keys()])) {
    const leftoverExpenses = [...(expensesByUser.get(username) || [])];
    const leftoverRows = [...(rowsByUser.get(username) || [])];

    for (const expense of [...leftoverExpenses]) {
      const rowIndex = leftoverRows.findIndex((row) => sameAmount(row, expense));
      if (rowIndex !== -1) {
        result.matched.push({ expense, row: leftoverRows[rowIndex] });
        leftoverRows.splice(rowIndex, 1);
        leftoverExpenses.splice(leftoverExpenses.indexOf(expense), 1);
      }
    }

    const pairs = Math.min(leftoverExpenses.length, leftoverRows.length);
    for (let i = 0; i < pairs; i++) {
      result.mismatched.push({ expense: leftoverExpenses[i], row: leftoverRows[i] });
    }
    result.missingFromCsv.push(...leftoverExpenses.slice(pairs));
    result.missingOnOC.push(...leftoverRows.slice(pairs));
  }
  return result;
};

/**
 * Splits the CSV rows that have no ready to pay expense into the ones that were already paid (same username and
 * amount, one-to-one) and the ones that are still missing.
 */
const matchAlreadyPaid = (rows, paidExpenses) => {
  const unused = [...paidExpenses];
  const alreadyPaid = [];
  const stillMissing = [];
  for (const row of rows) {
    const index = unused.findIndex((expense) => expense.username === row.username && sameAmount(expense, row));
    if (index === -1) {
      stillMissing.push(row);
    } else {
      alreadyPaid.push({ expense: unused[index], row });
      unused.splice(index, 1);
    }
  }
  return { alreadyPaid, stillMissing, unused };
};

/**
 * Splits the matched expenses into the ones that can be paid and the ones whose username and amount were already
 * paid before (one-to-one with the paid expenses that are left), which would be a double payment.
 */
const splitPreviouslyPaid = (matched, paidExpenses) => {
  const unused = [...paidExpenses];
  const payable = [];
  const previouslyPaid = [];
  for (const pair of matched) {
    const index = unused.findIndex((paid) => paid.username === pair.expense.username && sameAmount(paid, pair.expense));
    if (index === -1) {
      payable.push(pair);
    } else {
      previouslyPaid.push({ ...pair, paidExpense: unused[index] });
      unused.splice(index, 1);
    }
  }
  return { payable, previouslyPaid };
};

/** Expenses paid (not refunded, in USD, with a GitHub link in the payout method) from their expense transactions */
const getPaidExpenses = (transactions) => {
  const byId = new Map();
  for (const { createdAt, isRefunded, expense } of transactions) {
    const username = expense && getGithubUsername(expense.payoutMethod);
    if (!expense || isRefunded || !username || expense.amountV2.currency !== 'USD' || byId.has(expense.legacyId)) {
      continue;
    }
    byId.set(expense.legacyId, {
      legacyId: expense.legacyId,
      account: expense.account.slug,
      cents: expense.amountV2.valueInCents,
      currency: expense.amountV2.currency,
      username,
      paidAt: createdAt,
    });
  }
  return [...byId.values()];
};

const formatDate = (date) => new Date(date).toISOString().slice(0, 10);

const expenseUrl = (expense) => `https://opencollective.com/${expense.account}/expenses/${expense.legacyId}`;

const csvField = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const REPORT_COLUMNS = [
  'status',
  'username',
  'csv_amount_usd',
  'csv_line',
  'oc_amount',
  'oc_currency',
  'expense_id',
  'expense_url',
  'paid_at',
  'previous_expense_url',
];

/** One line per CSV row / expense, with its status, so the result can be sorted and filtered in a spreadsheet */
const buildReportCsv = ({
  matched,
  previouslyPaid,
  mismatched,
  missingFromCsv,
  missingOnOC,
  alreadyPaid,
  unmatchable,
  malformed,
}) => {
  const line = (status, { expense, row, malformedRow, paidExpense } = {}) => ({
    status,
    username: expense?.username || row?.username || '',
    csv_amount_usd: row ? row.cents / 100 : '',
    csv_line: row?.line ?? malformedRow?.line ?? '',
    oc_amount: expense ? expense.cents / 100 : '',
    oc_currency: expense?.currency || '',
    expense_id: expense?.legacyId || '',
    expense_url: expense ? expenseUrl(expense) : '',
    paid_at: (paidExpense || expense)?.paidAt ? formatDate((paidExpense || expense).paidAt) : '',
    previous_expense_url: paidExpense ? expenseUrl(paidExpense) : '',
  });
  const lines = [
    ...matched.map(({ expense, row }) => line('matched', { expense, row })),
    ...previouslyPaid.map(({ expense, row, paidExpense }) =>
      line('matched_but_previously_paid', { expense, row, paidExpense }),
    ),
    ...mismatched.map(({ expense, row }) => line('amount_mismatch', { expense, row })),
    ...missingFromCsv.map((expense) => line('missing_from_csv', { expense })),
    ...missingOnOC.map((row) => line('missing_on_open_collective', { row })),
    ...alreadyPaid.map(({ expense, row }) => line('already_paid', { expense, row })),
    ...unmatchable.map((expense) => line('cannot_be_checked', { expense })),
    ...malformed.map((malformedRow) => line(`malformed_csv_row: ${malformedRow.reason}`, { malformedRow })),
  ];
  return [REPORT_COLUMNS, ...lines.map((l) => REPORT_COLUMNS.map((c) => l[c]))]
    .map((fields) => fields.map(csvField).join(','))
    .join('\n');
};

const printSection = (title, items, format) => {
  console.log(`\n${title} (${items.length})`);
  if (items.length === 0) {
    console.log('  none');
  }
  items.forEach((item) => console.log(`  - ${format(item)}`));
};

/**
 * Marks the given expenses as paid. Not retried on network errors, as the payment may have gone through.
 * Returns the number of expenses that failed.
 */
async function markAsPaid(expenses, options) {
  const totalFee = expenses.reduce((total, e) => total + getFeeInCents(e.cents), 0);
  const totalAmount = expenses.reduce((total, e) => total + e.cents, 0);

  console.log(
    `\nMark as paid: ${expenses.length} matched expenses, total ${formatCents(totalAmount)}, fees paid by the collective ${formatCents(totalFee)}`,
  );

  if (!process.stdin.isTTY) {
    console.log('\nNot an interactive terminal, nothing was marked as paid.');
    return 0;
  }

  prompt.start();
  const { answer } = await prompt.get({
    name: 'answer',
    description: `Mark ${expenses.length} expenses as paid? (y/N)`,
  });
  if (!/^y(es)?$/i.test(String(answer).trim())) {
    console.log('Not confirmed, nothing was marked as paid.');
    return 0;
  }

  let headers;
  const send = (variables) => rateLimiter(() => request(endpoint, payExpenseMutation, variables, headers));
  const failures = [];
  let paid = 0;
  for (const expense of expenses) {
    const variables = {
      expense: { id: expense.id },
      paymentParams: { feesPayer: 'COLLECTIVE', paymentProcessorFeeInHostCurrency: getFeeInCents(expense.cents) },
    };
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
      paid++;
      console.log(`  Paid ${expense.username} ${expenseUrl(expense)}`);
    } catch (e) {
      failures.push(expense);
      console.log(`  FAILED ${expense.username} ${expenseUrl(expense)}: ${errorMessage(e)}`);
    }
  }

  console.log(`\nMarked ${paid} expenses as paid, ${failures.length} failed.`);
  return failures.length;
}

const getProgram = (argv) => {
  const program = new Command();
  program.exitOverride();
  program
    .description(
      'Check the ready to pay expenses of an account against a GitHub Sponsors payments CSV, then offer to mark the matched ones as paid',
    )
    .option('--manifest <file>', 'Reconcile the Funds JSON export by expense ID (read only)')
    .option('--yubikey', 'To use a Yubikey for 2FA instead of TOPT.')
    .option('--limit <n>', 'Only offer to mark the first n matched expenses as paid', (v) => parseInt(v, 10))
    .argument('<csv>', "CSV with the columns 'Maintainer username' and 'Sponsorship amount in USD'")
    .option('--account <slug>', 'Account whose ready to pay expenses (and its children) are checked', 'ecosystem-funds')
    .option(
      '--paid-since <date>',
      'CSV rows without a ready to pay expense are checked against expenses paid since this date (default: 30 days ago)',
    )
    .option(
      '--output <file>',
      'Also write the results (one line per row or expense, with its status) to this CSV file',
    );
  program.parse(argv);
  return program;
};

async function main(argv = process.argv) {
  const program = getProgram(argv);
  const [csvPath] = program.args;
  const options = program.opts();
  const { account, output } = options;
  if (options.limit !== undefined && !(options.limit > 0)) {
    throw new Error('--limit must be a positive number');
  }

  const paidSince = options.paidSince ? new Date(options.paidSince) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(paidSince.getTime())) {
    throw new Error('--paid-since must be a valid date, e.g. 2026-11-01');
  }

  const { rows, malformed } = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  console.log(`Read ${rows.length} rows from the CSV`);
  if (options.manifest) {
    if (malformed.length) {
      throw new Error('Cannot reconcile a malformed CSV with the Funds manifest');
    }
    const manifest = JSON.parse(fs.readFileSync(options.manifest, 'utf8'));
    process.exitCode = await checkManifest({ manifest, rows, account, output, fetchAll, getGithubUsername, csvField });
    return;
  }
  console.log(`Fetching ready to pay expenses of ${account} (including children) from ${process.env.API_URL}...`);

  const nodes = await fetchAll(readyToPayExpensesQuery, { slug: account }, (data) => data.expenses);
  const all = nodes.map((node) => ({
    id: node.id,
    legacyId: node.legacyId,
    account: node.account.slug,
    cents: node.amountV2.valueInCents,
    currency: node.amountV2.currency,
    hostCurrency: node.host?.currency,
    username: getGithubUsername(node.payoutMethod),
  }));
  const unmatchable = all.filter((expense) => !expense.username || expense.currency !== 'USD');
  const expenses = all.filter((expense) => !unmatchable.includes(expense));
  console.log(`Found ${all.length} ready to pay expenses`);

  const { matched: allMatched, mismatched, missingFromCsv, missingOnOC: notReadyToPay } = compare(expenses, rows);

  // CSV rows without a ready to pay expense may have been paid already, and matches may be a double payment
  let alreadyPaid = [];
  let missingOnOC = notReadyToPay;
  let matched = allMatched;
  let previouslyPaid = [];
  if (notReadyToPay.length > 0 || allMatched.length > 0) {
    console.log(`Checking expenses of ${account} paid since ${formatDate(paidSince)}...`);
    const transactions = await fetchAll(
      paidExpenseTransactionsQuery,
      { slug: account, dateFrom: paidSince.toISOString() },
      (data) => data.account.transactions,
    );
    const result = matchAlreadyPaid(notReadyToPay, getPaidExpenses(transactions));
    alreadyPaid = result.alreadyPaid;
    missingOnOC = result.stillMissing;
    const split = splitPreviouslyPaid(allMatched, result.unused);
    matched = split.payable;
    previouslyPaid = split.previouslyPaid;
  }

  printSection(
    'Ready to pay on Open Collective but MISSING FROM THE CSV',
    missingFromCsv,
    (e) => `${e.username}  ${formatCents(e.cents)}  ${expenseUrl(e)}`,
  );
  printSection(
    'In the CSV but MISSING ON OPEN COLLECTIVE',
    missingOnOC,
    (r) => `${r.username}  ${formatCents(r.cents)}  (CSV line ${r.line})`,
  );
  printSection(
    `ALREADY PAID on Open Collective since ${formatDate(paidSince)} (warning only)`,
    alreadyPaid,
    ({ expense, row }) =>
      `${row.username}  CSV ${formatCents(row.cents)} (line ${row.line})  Open Collective ${formatCents(expense.cents)} paid ${formatDate(expense.paidAt)}  ${expenseUrl(expense)}`,
  );
  printSection(
    `MATCHED but the same username and amount were already PAID since ${formatDate(paidSince)} (NOT offered for payment)`,
    previouslyPaid,
    ({ expense, row, paidExpense }) =>
      `${expense.username}  CSV ${formatCents(row.cents)} (line ${row.line})  ready to pay ${expenseUrl(expense)}  previously paid ${formatDate(paidExpense.paidAt)} ${expenseUrl(paidExpense)}`,
  );
  printSection(
    'AMOUNT MISMATCHES',
    mismatched,
    ({ expense, row }) =>
      `${expense.username}  Open Collective ${formatCents(expense.cents)} vs CSV ${formatCents(row.cents)} (line ${row.line})  ${expenseUrl(expense)}`,
  );
  printSection(
    'Expenses that CANNOT BE CHECKED (no GitHub link in the payout method, or not USD)',
    unmatchable,
    (e) => `${e.username || 'no GitHub link'}  ${e.cents / 100} ${e.currency}  ${expenseUrl(e)}`,
  );
  printSection('Malformed CSV rows', malformed, (m) => `line ${m.line}: ${m.reason}`);
  printSection(
    'MATCHED (CSV row and Open Collective expense, can be marked as paid)',
    matched,
    ({ expense, row }) =>
      `${expense.username}  CSV $${row.cents / 100} (line ${row.line})  Open Collective ${formatCents(expense.cents)}  ${expenseUrl(expense)}`,
  );

  const sum = (items) => items.reduce((total, item) => total + item.cents, 0);
  console.log('\nSummary');
  console.log(`  Maintainers matched:      ${matched.length}`);
  console.log(`  Already paid (warning):   ${alreadyPaid.length}`);
  console.log(`  Open Collective total:    ${formatCents(sum(expenses))} (${expenses.length} expenses)`);
  console.log(`  CSV total:                ${formatCents(sum(rows))} (${rows.length} rows)`);

  if (output) {
    const report = {
      matched,
      previouslyPaid,
      mismatched,
      missingFromCsv,
      missingOnOC,
      alreadyPaid,
      unmatchable,
      malformed,
    };
    fs.writeFileSync(output, `${buildReportCsv(report)}\n`);
    console.log(`\nWrote the results to ${output}`);
  }

  const problems =
    missingFromCsv.length +
    missingOnOC.length +
    mismatched.length +
    previouslyPaid.length +
    unmatchable.length +
    malformed.length;
  console.log(
    problems === 0 ? '\nAll good: the CSV matches the ready to pay queue.' : `\n${problems} discrepancies found.`,
  );

  let paymentFailures = 0;
  if (matched.length > 0) {
    // Only exact matches are ever paid
    const toPay = matched.map(({ expense }) => expense).slice(0, options.limit);
    const otherCurrency = toPay.filter((e) => e.hostCurrency !== 'USD');
    if (otherCurrency.length > 0) {
      console.error(
        `\nNot marking anything as paid: ${otherCurrency.length} matched expenses have a host currency other than USD, and the fee is recorded in host currency.`,
      );
      process.exit(1);
    }
    paymentFailures = await markAsPaid(toPay, options);
  }

  process.exit(problems === 0 && paymentFailures === 0 ? 0 : 1);
}

module.exports = {
  getGithubUsername,
  parseAmountInCents,
  parseCsv,
  compare,
  matchAlreadyPaid,
  splitPreviouslyPaid,
  getPaidExpenses,
  getFeeInCents,
};

if (!module.parent) {
  main().catch((e) => {
    if (e instanceof Error && e.name === 'CommanderError') {
      return;
    }
    console.error(errorMessage(e));
    process.exit(1);
  });
}
