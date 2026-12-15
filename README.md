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

### Put the ready to pay expenses on hold

Puts all the expenses of the "pay disbursements" queue (the ready to pay expenses of https://opencollective.com/ecosystem-funds and its child accounts) on hold, so they cannot be paid until they are released.

`API_URL=https://api.opencollective.com node ecosystem-funds/hold-ready-to-pay.js --message "Payments paused"`

The script lists the expenses (count, total, links) and asks for confirmation before changing anything. Nothing is changed in a non-interactive terminal, or if the answer is not `y`. The 2FA code is asked when needed (`--yubikey` to use a YubiKey).

- `--account <slug>` to process another account (default `ecosystem-funds`)
- `--message <text>` is attached to the hold of each expense
- `--limit <n>` only offers the first n expenses, to try it on one first
- `--release` releases the expenses that are on hold instead (all of them, including the ones put on hold by hand)
- Expenses that are already on hold, or that you are not allowed to put on hold, are skipped (the latter are listed). The script can be run again safely.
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
