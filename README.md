# Metric Playbook

How the top Metric LPs farm: pools, ranges, results against holding, and Hyperliquid hedges. Rebuilt once a day.

## How it works

- `scanner/scan.mjs` runs daily on GitHub Actions.
  1. Loads every Metric pool on Ethereum, BNB Chain and Robinhood.
  2. Finds LP wallets from add-liquidity events (first run looks back 30 days, then only new blocks).
  3. Scans each wallet's open positions and its 7d / 30d trading P&L vs holding through the public Metric API. Requests are spread out and the scanner waits whenever Metric's rate limit kicks in. Wallets that were not reached today are scanned on the next run.
  4. For wallets above $5K, checks Hyperliquid (main + HIP-3 markets) for shorts on the same tokens.
  5. Writes `site/data.json`, and the site is published to GitHub Pages.
- `site/index.html` is the whole website (no build step).

## Setup (once)

1. Create a new public repository on GitHub and upload all files from this folder (keep the folder structure, including `.github/workflows/scan.yml`).
2. Repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. **Actions** tab → enable workflows if asked → open **Daily scan** → **Run workflow**.
4. When the run finishes, the site is at `https://<your-github-name>.github.io/<repo-name>/`.

The first run takes the longest (wallet discovery over 30 days). After that it runs by itself every day at 02:17 UTC.

## Settings (env vars in the workflow)

| Name | Default | What it does |
| --- | --- | --- |
| `BUDGET_MINUTES` | 320 | Max scan time per run |
| `HEDGE_MIN_VALUE` | 5000 | Check Hyperliquid hedges only above this LP value |
| `SITE_MIN_VALUE` | 1000 | Hide wallets below this LP value |
| `RESCAN_HOURS` | 20 | Don't rescan a wallet more often than this |
