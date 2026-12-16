const {readFileSync}=require('node:fs')
const {join}=require('node:path')
const {runInNewContext}=require('node:vm')
const html=readFileSync(join(__dirname,'index.html'),'utf8')
const model=html.split('<script>')[1].split('for(const id of')[0]
const cycle=runInNewContext(model+'\ncycle')
const assert=require('node:assert/strict')
for (const [id,l,h] of [['A',10,16],['B',8,14]]) {
 const run=cycle(id)
 const tick=(wallet,pnl=0,fee=0,flat=true,code)=>run({wallet,pnl,fee,flat,code})
 assert.equal(tick(20).entered,false)
 for(let i=0;i<3;i++){
 assert.match(tick(i?h:20,l-(i?h:20)+.01,.01,false).action,/exit/)
 assert.equal(tick(l).phase,'Gap')
 assert.match(tick(l,h-l,.01,false).action,/exit/)
 assert.equal(tick(h).phase,'Fee')
 }
 assert.equal(tick(l-.01).breached,true)
 assert.equal(tick(l,0,0,true,20003).errors,1)
 assert.equal(tick(l,0,0,true,200).errors,0)
 tick(l,0,0,true,20003)
 assert.match(tick(l,0,0,false,20003).action,/exit/)
 assert.match(tick(l,0,0,true,200).action,/power off/)
 assert.match(tick(null).action,/Invalid/)
}
