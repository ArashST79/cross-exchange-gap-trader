import { Wallet } from 'ethers';
export const API = 'https://fapi.asterdex.com';
export const signingDomain = Object.freeze({name:'AsterSignTransaction',version:'1',chainId:1666,verifyingContract:'0x0000000000000000000000000000000000000000'});
export const signingTypes = Object.freeze({Message:[{name:'msg',type:'string'}]});
export class AsterError extends Error {
  constructor(message,{code=null,unknown=false,httpStatus=null}={}) { super(message);this.code=code;this.unknown=unknown;this.httpStatus=httpStatus; }
}
export class AsterClient {
  constructor({agent=()=>null,fetcher=fetch,now=Date.now}={}) { this.agent=agent;this.fetcher=fetcher;this.now=now;this.nonce=0n; }
  async request(method,path,params={},signed=false) {
    if (!/^\/fapi\/v3\/[a-zA-Z/]+$/.test(path)) throw Error('Unsupported Aster endpoint');
    const query=new URLSearchParams();
    for(const [key,value]of Object.entries(params))if(value!==undefined&&value!==null)query.append(key,String(value));
    if(signed){
      const config=this.agent();if(!config)throw Error('Configure the dedicated Aster Agent Wallet first.');
      const next=BigInt(Math.trunc(this.now()))*1000n;this.nonce=next>this.nonce?next:this.nonce+1n;
      if(config.user)query.append('user',config.user);query.append('signer',config.signer);query.append('nonce',String(this.nonce));
      let signature;try{signature=await new Wallet(config.privateKey).signTypedData(signingDomain,signingTypes,{msg:query.toString()});}
      catch{throw Error('Aster Agent signing failed.');}
      query.append('signature',signature);
    }
    const reading=method==='GET';
    const url=API+path+(reading&&query.size?'?'+query:'');
    let response;
    try { response=await this.fetcher(url,{method,headers:{'Content-Type':'application/x-www-form-urlencoded'},
      ...(!reading?{body:query.toString()}:{}),signal:AbortSignal.timeout(8000)}); }
    catch { throw new AsterError('Aster network request failed',{unknown:!reading}); }
    let data;try{data=await response.json();}catch{throw new AsterError('Invalid Aster response',{unknown:!reading,httpStatus:response.status});}
    if(!response.ok||typeof data.code==='number'&&data.code<0){
      throw new AsterError('Aster '+(data.code??response.status)+': '+(data.msg??'Request failed'),
        {code:data.code,httpStatus:response.status,unknown:!reading&&response.status>=500});
    }
    return data;
  }
  public(path,params){return this.request('GET',path,params);}
  private(method,path,params){return this.request(method,path,params,true);}
  async account(){
    const [account,orders,mode]=await Promise.all([this.private('GET','/fapi/v3/account'),this.private('GET','/fapi/v3/openOrders'),this.private('GET','/fapi/v3/positionSide/dual')]);
    if(!Array.isArray(account.assets)||!Array.isArray(account.positions)||!Array.isArray(orders)||typeof mode.dualSidePosition!=='boolean')throw Error('Incomplete Aster account response');
    const asset=account.assets.find(a=>a.asset==='USDT'),available=Number(asset?.availableBalance);
    if(!Number.isFinite(available)||available<0)throw Error('Aster available USDT balance is unavailable');
    const positions=account.positions.filter(p=>Number(p.positionAmt)!==0);
    if(positions.some(p=>!Number.isFinite(Number(p.positionAmt))))throw Error('Invalid Aster positions');
    return {availableMargin:available,walletBalance:Number(asset.walletBalance),positions,openOrders:orders,hedge:mode.dualSidePosition,
      canTrade:account.canTrade===true,observedAt:Date.now(),accountUid:this.agent()?.user??this.agent()?.signer};
  }
  async prepare(symbol,desired=50){
    const [data,fee]=await Promise.all([this.private('GET','/fapi/v3/leverageBrackets',{symbol}),this.private('GET','/fapi/v3/commissionRate',{symbol})]);
    const row=Array.isArray(data)?data.find(r=>r.symbol===symbol):data;
    const max=Math.max(...(row?.brackets??[]).map(b=>Number(b.initialLeverage)).filter(Number.isFinite));
    if(!(max>=1))throw Error('Aster leverage tiers unavailable');
    const wanted=Math.min(desired,max),set=await this.private('POST','/fapi/v3/leverage',{symbol,leverage:wanted});
    if(Number(set.leverage)!==wanted)throw Error('Aster leverage update not confirmed');
    const cap=Number(set.maxNotionalValue),takerFee=Number(fee.takerCommissionRate);
    if(!(cap>0)||!Number.isFinite(cap)||!(takerFee>=0)||!Number.isFinite(takerFee))throw Error('Aster sizing limits unavailable');
    return {leverage:wanted,maxNotional:cap,takerFee};
  }
  order(symbol,id){return this.private('GET','/fapi/v3/order',{symbol,origClientOrderId:id});}
  cancel(symbol,id){return this.private('DELETE','/fapi/v3/order',{symbol,origClientOrderId:id});}
  create(params){return this.private('POST','/fapi/v3/order',{...params,newOrderRespType:'RESULT'});}
}
