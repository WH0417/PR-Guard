'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {scan,focus}=require('../.agents/skills/pr-review/scripts/boundaries.cjs');
function hints(...rows){
  const patch=['diff --git a/c.py b/c.py','--- a/c.py','+++ b/c.py','@@ -1 +1 @@',...rows].join('\n');
  return scan(['c.py'],patch);
}
test('distinct access sites: immutable numeric coordinates, minimal sequence lengths, same-hunk moves',()=>{
  const c=hints('-old=a[0]','+old=a[0]','+first = parts[0]','+second = parts[1]','+t=values[-2]','+items[3][0]');
  assert.deepEqual(c.accesses,[[10,3,4],[8,1,2],[9,-2,2],[7,0,1],[10,0,1]]);
  for(const name of ['main','risk','verify','vote'])assert.equal(focus(c,name),undefined);
  for(const name of ['edge','final']){
    assert.match(focus(c,name),/最少长度/);
    assert.doesNotMatch(focus(c,name),/parts|values|items/);
  }
});
test('missing member hints are distinct from sequence indices',()=>{
  assert.deepEqual(hints('+v=x.get(key).value','+del ns[k]').accesses,[[5],[6]]);
  for(const s of ['+x = "a[3]"','+s = [2]',"+s='x.get(key).v'",'+ # xs[4]','+x = data[a:b]','-x=data[2]']){
    assert.equal(hints(s).accesses,undefined);
  }
  assert.equal(hints(...Array.from({length:500},(_,i)=>'+v=data['+i+']')).accesses.length,12);
});
