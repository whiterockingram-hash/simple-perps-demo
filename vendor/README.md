# vendor/

Third-party browser code, served from simpleperps.com at fixed versions (no outside CDN can change it).

- `wallet-hl0.33.3-viem2.58.8.js`: `@nktkas/hyperliquid@0.33.3` + `viem@2.58.8`, only what the page uses
  (see `wallet.src.mjs`). Rebuild:
  `npm i esbuild@0.24.2 @nktkas/hyperliquid@0.33.3 viem@2.58.8 && npx esbuild vendor/wallet.src.mjs --bundle --format=esm --minify --target=es2020 --legal-comments=none --outfile=vendor/wallet-hl<ver>-viem<ver>.js`
- `lightweight-charts-4.2.0.js`: `lightweight-charts@4.2.0` `dist/lightweight-charts.standalone.production.js`

To upgrade, build a file with a new versioned name, update the two references in index.html, and test trades.
Versioned names mean browsers can cache these forever.
