const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const skills = require('../dist/main/skills');
const paths = require('../dist/main/paths');
const {renderSurfaceIndex} = require('../dist/main/tool-surface');

test('大量技能按用途查找，精确命中取正文，停用项不参与匹配', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ensoul-skill-index-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  t.mock.method(paths,'homeDir',()=>dir);
  t.mock.method(paths,'appPath',(...parts)=>path.join(dir,...parts));
  for(let i=0;i<30;i++){
    const name='fixture-'+i,folder=path.join(dir,'skills',name);
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'SKILL.md'),'---\nname: '+name+'\ndescription: '+(i===1?'验收印前打样':i===2?'印前打样审核':'短片剪辑')+'\n---\nBODY-'+i);
  }
  assert.ok(skills.skillDigest([],true).length<400);
  assert.match(skills.readSkill('印前打样',['fixture-2']),/BODY-1/);
  const many=skills.readSkill('印前打样',[]);
  assert.match(many,/fixture-2/);
  assert.doesNotMatch(many,/BODY-/);
  assert.doesNotMatch(skills.readSkill('fixture-2',['fixture-2']),/BODY-2\b/);
});

test('大工具集有常驻目录才省略逐项索引',()=>{
  const spec=name=>({type:'function',function:{name,parameters:{type:'object',properties:{}}}});
  const all=Array.from({length:160},(_,n)=>spec('feature_'+n));
  const resident=n=>n==='tool_catalog'||n==='tool_find';
  assert.match(renderSurfaceIndex(all,resident),/feature_159/);
  const index=renderSurfaceIndex([...all,spec('tool_catalog'),spec('tool_find')],resident);
  assert.match(index,/tool_catalog/);
  assert.doesNotMatch(index,/feature_159/);
});
