'use strict';
// Offline checks for the paper bot's rule: entry after 3 same-colour candles, ATR stop, trailing stop that only tightens.
const assert = require('assert');
const { step } = require('./bot');
const S = 900e3;
const mk = (n, f) => { const a = []; let p = 100; for (let i = 0; i < n; i++) { const o = p, c = f(i, p); a.push({ t: i * S, o, c, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2 }); p = c; } a.coin = 'T'; return a; };
// mixed candles then 3 green → long
let closed = mk(40, (i, p) => i >= 37 ? p + 1 : (i % 2 ? p + 0.5 : p - 0.5));
let r = step(null, { price: 103, closed, now: 1 });
assert(r.opened && r.pos.side === 1, 'opens long after 3 green');
const atrStop = r.pos.stop; assert(atrStop < 103 && atrStop > 95, 'stop below entry: ' + atrStop);
// same signal candle again → no second entry after a stop
let pos = r.pos;
r = step(pos, { price: 110, closed, now: 2 }); pos = r.pos;
assert(pos.stop > atrStop, 'trail tightened after run-up');
const s1 = pos.stop;
r = step(pos, { price: 108, closed, now: 3 }); pos = r.pos;
assert.strictEqual(pos.stop, s1, 'trail never loosens');
r = step(pos, { price: s1 - 0.01, closed, now: 4 });
assert(r.closedTrade && r.closedTrade.ret > 0 && !r.pos, 'stopped in profit');
r = step(null, { price: 105, closed, now: 5 });
assert(!r.opened, 'no re-entry on the same signal candle');
// red streak on a new candle → short
closed = mk(44, (i, p) => i >= 41 ? p - 1 : (i % 2 ? p + 0.5 : p - 0.5));
r = step(null, { price: 99, closed, now: 6 });
assert(r.opened && r.pos.side === -1, 'opens short after 3 red');
r = step(r.pos, { price: 120, closed, now: 7 });
assert(r.closedTrade && r.closedTrade.ret < 0 && r.closedTrade.reason === 'stop', 'short stopped at a loss');
console.log('Bot checks passed');
