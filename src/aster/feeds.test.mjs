import test from 'node:test';import assert from 'node:assert/strict';import {AsterFeeds} from './feeds.mjs';
test('Aster uses Binance 100 bps jumps with fresh venue books without requiring a positive gap',()=>{
 let now=10000;const entries=[];const f=new AsterFeeds({now:()=>now,onCandidate:e=>entries.push(e)});f.markets.set('BTCUSDT',{});
 f.handle('aster',{s:'BTCUSDT',b:'109',a:'110',E:now});f.handle('binance',{s:'BTCUSDT',b:'101',a:'101.1',E:now});
 f.handle('binance',{e:'trade',s:'BTCUSDT',p:'100',t:1,T:now});now+=100;
 f.handle('binance',{e:'trade',s:'BTCUSDT',p:'101.1',t:2,T:now});
 assert.equal(entries.length,1);assert.equal(entries[0].side,'buy');assert.ok(entries[0].gapBps<0);assert.equal(entries[0].thresholdBps,100);
 now+=2000;assert.equal(f.quote('BTCUSDT').aster,null);assert.equal(f.quote('BTCUSDT').binance,null);
});

test('Aster mark prices have their own freshness and never overwrite the book',()=>{
 let now=10000;const f=new AsterFeeds({now:()=>now});f.markets.set('BTCUSDT',{});f.handle('aster',{s:'BTCUSDT',b:'100',a:'101',E:now});f.handle('aster',{e:'markPriceUpdate',s:'BTCUSDT',p:'99',E:now});assert.equal(f.quote('BTCUSDT').mark.price,99);assert.equal(f.quote('BTCUSDT').aster.ask,101);now+=3001;assert.equal(f.quote('BTCUSDT').mark,null);
});
