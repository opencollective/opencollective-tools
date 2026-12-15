const assert = require('node:assert/strict');
const fs = require('node:fs');

const { gql } = require('graphql-request');

const reconcileManifest = (manifest, rows, expenses) => {
  assert.ok(Array.isArray(manifest.rows) && manifest.rows.length === rows.length, 'Manifest and CSV row counts differ');
  const byId = new Map(expenses.map((expense) => [expense.legacyId, expense]));
  const used = new Set();
  const checkedRows = manifest.rows
    .map((entry, index) => {
      const row = rows[index];
      const { username, amount_cents: cents, amount_usd: dollars } = entry;
      assert.ok(
        typeof username === 'string' &&
          username.toLowerCase() === row.username &&
          Number.isSafeInteger(cents) &&
          cents > 0 &&
          Math.floor(cents / 100) === dollars &&
          dollars * 100 === row.cents,
        `Manifest differs from CSV line ${row.line}`,
      );
      const expected = entry.expenses;
      assert.ok(Array.isArray(expected) && expected.length, `No expenses for CSV line ${row.line}`);
      let total = 0;
      const checked = expected.map(({ expense_id: id, amount_cents: amount, account }) => {
        assert.ok(Number.isSafeInteger(id) && id > 0 && !used.has(id), `Invalid or repeated OC expense ID ${id}`);
        assert.ok(
          Number.isSafeInteger(amount) && amount > 0 && typeof account === 'string' && account,
          `Invalid expense ${id}`,
        );
        used.add(id);
        total += amount;
        const expense = byId.get(id);
        let status;
        if (!expense) {
          status = 'missing_on_open_collective';
        } else if (
          expense.account !== account ||
          expense.username !== row.username ||
          expense.currency !== 'USD' ||
          expense.cents !== amount
        ) {
          status = 'expense_mismatch';
        } else {
          status = { PAID: 'already_paid', APPROVED: 'approved' }[expense.status] || 'unexpected_status';
        }
        return { id, status, expense, expectedCents: amount, row };
      });
      assert.equal(total, cents, `Expense amounts differ from the manifest total on CSV line ${row.line}`);
      return checked;
    })
    .flat();
  for (const expense of expenses) {
    if (!used.has(expense.legacyId) && expense.githubSponsor) {
      checkedRows.push({ id: expense.legacyId, status: 'missing_from_manifest', expense });
    }
  }
  return checkedRows;
};

const runExpenses = gql`
  query RunExpenses($slug: String!, $start: DateTime!, $end: DateTime!, $offset: Int!) {
    expenses(
      account: { slug: $slug }
      includeChildrenExpenses: true
      dateFrom: $start
      dateTo: $end
      limit: 100
      offset: $offset
      orderBy: { field: CREATED_AT, direction: ASC }
    ) {
      totalCount
      nodes {
        legacyId
        status
        tags
        amountV2 {
          valueInCents
          currency
        }
        account {
          slug
        }
        payee {
          name
        }
        payoutMethod {
          name
          data
        }
      }
    }
  }
`;

const checkManifest = async ({ manifest, rows, account, output, fetchAll, getGithubUsername, csvField }) => {
  const { started_at: start, published_at: end } = manifest;
  assert.ok(Date.parse(start) <= Date.parse(end), 'Missing or invalid payout run timestamps');
  const nodes = await fetchAll(runExpenses, { slug: account, start, end }, (data) => data.expenses);
  const expenses = nodes.map((node) => ({
    legacyId: node.legacyId,
    status: node.status,
    username: getGithubUsername(node.payoutMethod) || getGithubUsername({ name: node.payee?.name }),
    account: node.account.slug,
    cents: node.amountV2.valueInCents,
    currency: node.amountV2.currency,
    githubSponsor:
      node.tags.includes('github-sponsors') || /^https?:\/\/github\.com\/sponsors\//i.test(node.payee?.name),
  }));
  assert.equal(
    new Set(expenses.map((e) => e.legacyId)).size,
    expenses.length,
    'Repeated expense in paginated OC results',
  );
  const checked = reconcileManifest(manifest, rows, expenses);
  const records = [
    [
      'csv_line',
      'username',
      'csv_amount_usd',
      'expense_id',
      'expected_oc_usd',
      'actual_oc_amount',
      'currency',
      'oc_status',
      'result',
    ],
    ...checked.map(({ row, id, expectedCents, expense, status }) => [
      row?.line,
      row?.username || expense?.username,
      row && row.cents / 100,
      id,
      expectedCents !== undefined ? expectedCents / 100 : '',
      expense && expense.cents / 100,
      expense?.currency,
      expense?.status,
      status,
    ]),
  ];
  const csv = records.map((record) => record.map(csvField).join(',')).join('\n');
  if (output) {
    fs.writeFileSync(output, `${csv}\n`);
  }
  console.log(csv);
  return checked.some(({ status }) => !['approved', 'already_paid'].includes(status)) ? 1 : 0;
};

module.exports = { checkManifest, reconcileManifest };
