// node test-markets.js — checks the market quality rules in markets.js
const assert = require('assert');
const { buildMarkets } = require('./markets');

const u = (name, maxLeverage, extra = {}) => ({ name, maxLeverage, szDecimals: 2, ...extra });
const c = (vol, oi = 0, px = 1) => ({ dayNtlVlm: String(vol), openInterest: String(oi / px), markPx: String(px) });
const rows = {
  '': [{ universe: [u('BTC', 40), u('SOL', 20), u('DOGE', 10), u('JUNK', 3), u('THIN', 10), u('kPEPE', 10), u('DEAD', 10, { isDelisted: true })] },
       [c(4e9), c(100), c(5e6), c(50e6), c(100e3), c(10e6), c(9e9)]],
  xyz: [{ universe: [u('xyz:TSLA', 20), u('xyz:ANT', 10), u('xyz:GOLD', 25), u('xyz:TINY', 10), u('xyz:WHALE', 10)] },
        [c(20e6), c(150e6), c(60e6), c(1e3), c(5e3, 3e6)]],
  io: [{ universe: [u('io:ANTH', 15), u('io:OAI', 6)] }, [c(10e6), c(1e6)]],
};
const l = buildMarkets(rows), ids = l.map(m => m.id), by = id => l.find(m => m.id === id);
let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok   ' + name); };

t('BTC and SOL always in, even on a quiet day', () => { assert.ok(ids.includes('BTC')); assert.ok(ids.includes('SOL')); });
t('3x junk is out even with big volume', () => assert.ok(!ids.includes('JUNK')));
t('thin coins are out', () => assert.ok(!ids.includes('THIN')));
t('delisted is out', () => assert.ok(!ids.includes('DEAD')));
t('big meme coins are in', () => { assert.ok(ids.includes('DOGE')); assert.ok(ids.includes('kPEPE')); });
t('k-coins show the plain name and a per-1,000 note', () => { assert.strictEqual(by('kPEPE').short, 'PEPE'); assert.strictEqual(by('kPEPE').name, 'Pepe'); assert.match(by('kPEPE').note, /1,000/); });
t('low volume is labelled', () => { assert.ok(by('SOL').low); assert.ok(!by('BTC').low); assert.ok(by('io:OAI').low === false); });
t('stocks, commodities and pre-IPO are grouped and tagged', () => {
  assert.strictEqual(by('xyz:TSLA').group, 'stocks'); assert.strictEqual(by('xyz:TSLA').tag, 'Stock');
  assert.strictEqual(by('xyz:GOLD').kind, 'commodity'); assert.strictEqual(by('io:OAI').tag, 'Pre-IPO');
});
t('dead stock markets are out, but big open interest keeps one in', () => { assert.ok(!ids.includes('xyz:TINY')); assert.ok(ids.includes('xyz:WHALE')); });
t('same company on two providers: the busier one wins', () => { assert.ok(ids.includes('xyz:ANT')); assert.ok(!ids.includes('io:ANTH')); });
t('a missing provider does not break the list', () => assert.ok(buildMarkets({ '': rows[''] }).length >= 3));
console.log(`all ${n} market checks passed`);
