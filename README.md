This is the repository behind my [personal website](https://scottleechua.com). It is a fork of the [al-folio](https://github.com/alshedivat/al-folio) theme.

New pages under consideration:
- `/translations`
- `/econs` or `/metrics`
- `/workshops`

## Local link checking

Requires Google Chrome. Set `CHROME_PATH` to use a custom installation.

| Command | Use |
| --- | --- |
| `make proof` | Build and check the site. |
| `make proof LINK_CHECK_ARGS=--fresh` | Bypass the stage-two verification cache. |
| `npm run verify-links -- --fresh` | Rerun stage two using the existing stage-one results. |
| `npm run test:links` | Run regression tests. |

Set stage-two cache durations in days:

```sh
node scripts/verifyLinks.mjs --healthy-days 7 --broken-days 1 --uncertain-days 2
```

Defaults: healthy results 14 days; broken and uncertain results 1 day.
HTMLProofer has a separate two-week cache.

Reports:

- `tmp/link-report.html`
- `tmp/link-report.json`
- `tmp/link-report-summary.json`

Exit codes: `0` completed, `1` broken links, `2` incomplete or failed verification.

## License

The theme of this repo (i.e., functionality and layout) is made available under the [MIT License](/LICENSE).

The contents of this repo (i.e., copy, media, content) &copy; 2026 Scott Lee Chua, all rights reserved.
