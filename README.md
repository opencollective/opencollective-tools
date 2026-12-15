# Open Collective CLI Tools

## Prerequisite

1. Add a Personal Token (API Key) and production API URL in a `.env` file.

```
# For GitHub Sponsors AND 1kproject scripts
PERSONAL_TOKEN=XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
API_URL=https://api.opencollective.com

# For Slack scripts
# Secrets available on: https://api.slack.com/apps/A04249P7C0N/oauth
SLACK_SIGNING_SECRET=XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
SLACK_BOT_TOKEN=XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
SLACK_USER_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxx

# Optional, for scripts using ecosyste.ms (osc/application-filter.ts)
ECOSYSTEMS_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxxx
```

2. Run `npm install`

## GitHub Sponsors

### CSV Import

1. Download the CSV file

2. Launch the dry run with:

`node github-sponsors/csv-import.js {CSV_FILE}`

If you see:

- "Detected a new Collective ...", it's recommended to quickly review it and add it to the `csv-import-mapping.json` file.
- "Error finding a matching Collective for GitHub Organization ...", you need to investigate and add an entry in the `csv-import-mapping.json` file.

3. Happy with the dry run?

`node github-sponsors/csv-import.js {CSV_FILE} --run`

## 1kproject

To run the scripts, you need to be an admin of https://opencollective.com/ukrainian-families-1k and https://opencollective.com/foundation. Ask someone to invite you beforehand if necessary.

All scripts support the `--yubikey` option to use a yubikey instead of TOTP for 2FA.

1. Download the CSV file and name it with a shorter name like `Bulk_07_21.csv`

2. Launch the dry run for Expense Creation with:

`node 1kproject/create-expenses.js Bulk_07_21.csv`

Check any warning before proceeding, if there is a problem remove the entries from the CSV.

3. Once happy with the dry run, launch Expense Creation with:

`node 1kproject/create-expenses.js Bulk_07_21.csv --run`

4. Trigger the dry run for Expense Payment with:

`node 1kproject/pay-expenses.js`

Check that the number of approved Expenses is the expected one and that there is no warning.

5. Proceed Expense Payments with, enter your 2FA token when asked.

`node 1kproject/pay-expenses.js --run`

## Ecosystem Funds

### Check ready to pay expenses against the GitHub Sponsors CSV

Check of the "ready to pay" expenses of https://opencollective.com/ecosystem-funds (and its child accounts) against the CSV used to pay maintainers through GitHub Sponsors, which then offers to mark the matched expenses as paid. The CSV needs the columns `Maintainer username` and `Sponsorship amount in USD`.

`API_URL=https://api.opencollective.com node ecosystem-funds/check-ready-to-pay.js payments.csv`

Use `--account <slug>` to check another account, and `--output <file.csv>` to also write the results to a CSV (one line per CSV row or expense with its status, columns: status, username, csv_amount_usd, csv_line, oc_amount, oc_currency, expense_id, expense_url, paid_at, previous_expense_url). Expenses are matched to CSV rows on the GitHub username (taken from the GitHub link in the expense's payout method) and the amount (amounts are compared as whole dollars, rounded down), expenses are never summed, each one is paired with a CSV row of the same username and amount. The output lists:

- Expenses ready to pay that are missing from the CSV
- CSV rows that have no ready to pay expense
- Amount mismatches
- Expenses without a GitHub link in the payout method, and malformed CSV rows
- Matches whose username and amount were already paid in the last 30 days (a possible double payment). They count as discrepancies and are never offered for payment
- The matched CSV rows and expenses (CSV line, amounts and expense link), to validate them by hand
- CSV rows without a ready to pay expense that match an expense already paid (same username and amount) in the last 30 days, with the paid date. This is a warning only and does not change the exit code. Use `--paid-since <date>` to change the start of the window (default: 30 days ago)

The exit code is 1 if there is any discrepancy.

#### Marking the matched expenses as paid

After the report, if there are matched expenses, the script lists them with the total and asks whether to mark them as paid on Open Collective. Run it once the maintainers have been paid through GitHub Sponsors. Answering anything but `y` marks nothing as paid.

- Only exact matches (the MATCHED section) are ever marked as paid, and not the ones whose username and amount were already paid since `--paid-since`, other expenses are never touched, whatever the rest of the report says.
- The 2FA code is asked when needed (`--yubikey` to use a YubiKey).
- The collective pays the 3% GitHub Sponsors fee, which is recorded as the payment processor fee of the expense (`feesPayer: COLLECTIVE`). Nothing is paid if a matched expense has a host currency other than USD.
- `--limit <n>` only offers to mark the first n matched expenses as paid, to try it on one expense first.
- Nothing is asked or paid when the script is not run in an interactive terminal.
- Expenses that were marked as paid leave the ready to pay queue, so the script can safely be run again.

## Missing contributor information

Emails individuals and organizations that are missing a legal name or an address, and that contributed to, or were paid by, a fiscal host above an amount during a year. Requires the `PERSONAL_TOKEN` of a host admin, with the `host` scope.

Dry run:

`node contributor-info/request-missing-info.js {HOST_SLUG} --limit 50 --min-contributed 250 --min-received 600`

Add `--run` to send the emails.

- `--limit`: maximum number of emails (each admin of an organization receives one)
- `--min-contributed`, `--min-received`: amounts in the host currency. At least one is required, an account matching either is selected
- `--year`: defaults to the current year (UTC)
- `--fields`: `legal-name,address` (default: both)
- `--type`: `individual,organization` (default: both)
- `--message`: plain text added to the email

Information already requested and still pending is not requested again.
