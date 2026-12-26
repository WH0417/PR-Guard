'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {prepare,order}=require('../.agents/skills/pr-review/scripts/batch.cjs');
const roots=[__dirname,path.dirname(__dirname)];
test('bounded finite shortest-first batches keep every seat and the original deadline',()=>{
 const groups=[3300,190,190,930].map((bytes,i)=>({bytes,jobs:[1,2,3],i,expires:i+1000}));
 const seq=order(groups);
 assert.deepEqual(seq.map(g=>g.i),[1,2,3,0]);
 assert.deepEqual(groups.map(g=>g.i),[0,1,2,3]);
 for(const g of seq) assert.equal(g,groups[g.i]);
});
test('failed batch member is visible and does not lose a successful dispatch',async()=>{
 const data=await prepare(roots,true,async (root,d)=>{
   assert(d);if(root===__dirname)throw Error('offline');
   return {root,jobs:[1,2],bytes:4};
 });
 assert.equal(data.ready.length,1);assert.equal(data.other[0].reason,'offline');
 assert(data.arrival<=data.prepared);
});
test('aliases rejected before first launch',async()=>{
 let ran=false;
 await assert.rejects(prepare([__dirname,__dirname],true,()=>{ran=true;}),/distinct/);
 assert.equal(ran,false);
});
