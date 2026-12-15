const assert = require('node:assert/strict');
const { test } = require('node:test');

const { getGithubUsername } = require('./check-ready-to-pay');
const { reconcileManifest } = require('./reconcile-manifest');

const user = 'Qix-';
const expenses = [
  { legacyId: 51, cents: 5897, account: 'python', status: 'APPROVED' },
  { legacyId: 52, cents: 156912, account: 'django', status: 'PAID' },
].map((e) => ({
  ...e,
  username: getGithubUsername({ name: `https://github.com/sponsors/${user}` }),
  currency: 'USD',
  githubSponsor: true,
}));
const rows = [{ line: 2, username: 'qix-', cents: 162800 }];
const manifest = {
  rows: [
    {
      username: user,
      amount_cents: 162809,
      amount_usd: 1628,
      expenses: expenses.map((e) => ({ expense_id: e.legacyId, amount_cents: e.cents, account: e.account })),
    },
  ],
};

test('one CSV row covers expenses across funds and payment states', () => {
  assert.deepEqual(
    reconcileManifest(manifest, rows, expenses).map((r) => r.status),
    ['approved', 'already_paid'],
  );
});

test('reports a missing expense and an unexpected sponsor expense even when their amounts match', () => {
  const actual = [expenses[0], { ...expenses[1], legacyId: 53 }];
  assert.deepEqual(
    reconcileManifest(manifest, rows, actual).map((r) => r.status),
    ['approved', 'missing_on_open_collective', 'missing_from_manifest'],
  );
});

test('rejects reuse of an expense ID and modified upload amounts', () => {
  assert.throws(
    () => reconcileManifest({ rows: [...manifest.rows, ...manifest.rows] }, [...rows, ...rows], expenses),
    /repeated OC expense ID/,
  );
  assert.throws(() => reconcileManifest(manifest, [{ ...rows[0], cents: 162900 }], expenses), /differs from CSV/);
});
