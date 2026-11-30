# TFEX scheduled feed

Public TFEX pages are read by Playwright at 10:00, 10:30, …, 17:00 Bangkok time every day. The workflow checks totals and dates before writing two JSON snapshots. On an error, the workflow fails and the previous published files remain intact. No API key is used.

## Activation

1. Create a GitHub repository and copy these files to its default branch. Commit `package-lock.json` after `npm install --package-lock-only`.
2. In Settings → Pages, set **Build and deployment → Source: GitHub Actions**. Ensure Actions has permission to write repository contents.
3. Run **Actions → Update TFEX data → Run workflow** once, confirm the page URL and both JSON files.
4. Set the dashboard's TFEX feed base URL to the resulting `https://<owner>.github.io/<repository>/`. The dashboard must use the two files as one validated snapshot and keep its bundled data on network or validation failure.

GitHub's scheduled runs can be delayed; the displayed source timestamp is authoritative. Block Trade is delayed by 15 minutes, and intraday Open Interest follows TFEX's stated reporting cycle. The Pages files are public even if a separate dashboard is private.
