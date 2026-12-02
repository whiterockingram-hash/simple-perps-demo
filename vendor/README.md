# vendor/

Third-party browser code, served from simpleperps.com at fixed versions (no outside CDN can change it).

- `wallet-hl0.33.3-viem2.58.8.js`: `@nktkas/hyperliquid@0.33.3` + `viem@2.58.8`, only what the page uses
  (see `wallet.src.mjs`). Rebuild:
  `npm i esbuild@0.24.2 @nktkas/hyperliquid@0.33.3 viem@2.58.8 && npx esbuild vendor/wallet.src.mjs --bundle --format=esm --minify --target=es2020 --legal-comments=none --outfile=vendor/wallet-hl<ver>-viem<ver>.js`
- `lightweight-charts-4.2.0.js`: `lightweight-charts@4.2.0` `dist/lightweight-charts.standalone.production.js`

To upgrade, build a file with a new versioned name, update the two references in index.html, and test trades.
Versioned names mean browsers can cache these forever.
- `walletconnect-2.26.1.js`: `@walletconnect/ethereum-provider@2.26.1` (without the optional Reown QR modal) + `qrcode-generator@1.4.4`
  (see `walletconnect.src.mjs`). Lets phone browsers and laptops without MetaMask connect to the MetaMask app. Loaded only when needed. Rebuild:
  `npm i esbuild @walletconnect/ethereum-provider@2.26.1 qrcode-generator@1.4.4 && npx esbuild vendor/walletconnect.src.mjs --bundle --format=esm --minify --platform=browser --target=es2020 --define:process.env.NODE_ENV='"production"' --define:global=globalThis --external:@reown/appkit --external:'@reown/appkit/*' --outfile=vendor/walletconnect-<ver>.js`
