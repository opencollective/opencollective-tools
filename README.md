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

## Export updates to Markdown

Exports all published updates of a collective to Markdown files (with front matter), e.g. for migrating to another CMS.
Use the production API (`API_URL=https://api.opencollective.com`).

`node export-updates/export-updates-to-markdown.js --slug opensource --out ../osc-updates`

Add `--format ghost` to write a `ghost-import.json` instead, for Ghost's Settings > Labs > Import. It uses the original
update HTML, keeps images as remote URLs, and stores authors as internal `#byline-<name>` tags.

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
