import { ConfirmedJumpSignals } from '../live/confirmed-jump-signals.mjs';
export class AsterFeeds {
  constructor({client,onCandidate=()=>{},priceWindows,WebSocketImpl=WebSocket,fetcher=fetch,now=Date.now}={}){
    this.client=client;this.onCandidate=onCandidate;this.priceWindows=priceWindows;this.WS=WebSocketImpl;this.fetcher=fetcher;this.now=now;
    this.detector=new ConfirmedJumpSignals({confirmations:1});this.detector.setThreshold(100);
    this.state={thresholdBps:100,requiredObservations:1,pairs:0,symbols:[],observed:0,evaluated:0,candidates:0,binanceBookPairs:0,asterBookPairs:0,lastTradeAt:0,lastAsterBookAt:0,lastError:null};
    this.marks=new Map();this.venue=new Map();this.reference=new Map();this.sockets=new Set();this.timers=new Set();this.stopped=true;this.markets=new Map();
  }
  setThreshold(value){this.detector.setThreshold(value);this.state.thresholdBps=value;}
  quote(symbol){const time=this.now(),fresh=(r,max)=>r&&time-r.at>=0&&time-r.at<=max&&time-r.exchangeMs>=-500&&time-r.exchangeMs<=max;
    const a=this.venue.get(symbol),b=this.reference.get(symbol);const mark=this.marks.get(symbol);return{aster:fresh(a,1500)?a:null,binance:fresh(b,500)?b:null,mark:fresh(mark,3000)?mark:null};}
  async start(){
    const [a,r]=await Promise.all([this.client.public('/fapi/v3/exchangeInfo'),this.fetcher('https://fapi.binance.com/fapi/v1/exchangeInfo',{signal:AbortSignal.timeout(8000)})]);
    if(!r.ok)throw Error('Binance exchange catalog unavailable');const b=await r.json();
    const supported=new Set(b.symbols.filter(x=>x.status==='TRADING'&&x.contractType==='PERPETUAL'&&x.quoteAsset==='USDT').map(x=>x.symbol));
    const markets=a.symbols.filter(x=>x.status==='TRADING'&&x.contractType==='PERPETUAL'&&x.quoteAsset==='USDT'&&supported.has(x.symbol));
    this.markets=new Map(markets.map(x=>[x.symbol,x]));this.state.symbols=markets.map(x=>x.symbol);this.state.pairs=markets.length;this.stopped=false;
    for(let i=0;i<markets.length;i+=50){const symbols=markets.slice(i,i+50).map(x=>x.symbol);this.connect('aster',symbols);this.connect('binance',symbols);}
    return this.state;
  }
  connect(venue,symbols){
    if(this.stopped)return;
    const streams=symbols.flatMap(s=>venue==='binance'?[s.toLowerCase()+'@trade',s.toLowerCase()+'@bookTicker']:[s.toLowerCase()+'@bookTicker',s.toLowerCase()+'@markPrice@1s']).join('/');
    const host=venue==='aster'?'fstream.asterdex.com':'fstream.binance.com';
    const ws=new this.WS('wss://'+host+'/stream?streams='+streams);this.sockets.add(ws);
    ws.addEventListener('message',e=>{try{const msg=JSON.parse(e.data),row=msg.data??msg;this.handle(venue,row,msg.stream??'');}catch{}});
    ws.addEventListener('error',()=>{this.state.lastError=venue+' websocket error';try{ws.close()}catch{}});
    ws.addEventListener('close',()=>{
      this.sockets.delete(ws);for(const symbol of symbols){(venue==='aster'?this.venue:this.reference).delete(symbol);if(venue==='aster')this.marks.delete(symbol);if(venue==='binance')this.detector.invalidate(symbol);}
      if(!this.stopped){const timer=setTimeout(()=>{this.timers.delete(timer);this.connect(venue,symbols)},2000+Math.random()*1000);timer.unref?.();this.timers.add(timer);}
    });
  }
  handle(venue,row,stream=''){
    const symbol=row?.s;if(!this.markets.has(symbol))return;const time=this.now(),at={wallMs:time,monoMs:performance.now()};
    if(venue==='aster'&&row.e==='markPriceUpdate'){const price=Number(row.p),exchangeMs=Number(row.E);if(price>0&&Number.isFinite(exchangeMs)){this.marks.set(symbol,{price,at:time,exchangeMs});this.state.markPairs=this.marks.size;}return;}
    if(venue==='binance'&&(row.e==='trade'||stream.endsWith('@trade'))){
      const price=Number(row.p);if(!(price>0))return;this.state.observed++;this.state.lastTradeAt=time;
      this.priceWindows?.push({symbol,venue:'binance',kind:'trade',price,receiptMs:time,exchangeMs:Number(row.T)});
      this.detector.observe(symbol,{id:Number(row.t),price,exchangeMs:Number(row.T),at});
      this.state.signalStats={...this.detector.stats};
      if(!this.detector.hasPendingConfirmation(symbol,at))return;
      const q=this.quote(symbol);if(!q.aster||!q.binance)return;
      this.state.evaluated++;const signal=this.detector.take(symbol,at,()=>true);if(!signal)return;
      const priceAtVenue=signal.side==='buy'?q.aster.ask:q.aster.bid;
      const gapBps=(signal.side==='buy'?q.binance.bid/priceAtVenue-1:priceAtVenue/q.binance.ask-1)*10000;
      const entry={...signal,at:time,signalId:signal.id,price:priceAtVenue,referencePrice:signal.side==='buy'?q.binance.bid:q.binance.ask,gapBps,
        thresholdBps:this.state.thresholdBps,size:1};
      this.state.candidates++;this.onCandidate(entry);return;
    }
    const bid=Number(row.b),ask=Number(row.a),exchangeMs=Number(row.E??row.T??time);
    if(!(bid>0)||!(ask>=bid)||!Number.isFinite(exchangeMs))return;
    const book={bid,ask,at:time,exchangeMs};
    (venue==='aster'?this.venue:this.reference).set(symbol,book);
    this.state.asterBookPairs=this.venue.size;this.state.binanceBookPairs=this.reference.size;
    if(venue==='aster'){this.state.lastAsterBookAt=time;this.priceWindows?.push({symbol,venue:'aster',kind:'book',bid,ask,receiptMs:time,exchangeMs});}
  }
  stop(){this.stopped=true;for(const timer of this.timers)clearTimeout(timer);this.timers.clear();for(const socket of this.sockets){try{socket.close()}catch{}}this.sockets.clear();}
}
