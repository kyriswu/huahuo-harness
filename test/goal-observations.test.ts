import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { setObjective } from '../src/cloud/goal/runtime.js';
import { complete, results, selectBranch, pendingReturn } from '../src/cloud/goal/explore.js';
import { observe } from '../src/cloud/goal/observations.js';
import { guidance, transition } from '../src/cloud/goal/navigation.js';
import type { Receipt } from '../src/cloud/goal/transport.js';

function mission(goal:string) {
  return newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal},1);
}
function view(frame:number,...labels:string[]):Receipt {
  return {frame,seq:frame,version:'1',applied:true,items:labels.map((label,i)=>({
    id:frame+'.'+(i+1),label,kind:'Button',tap:true,bounds:[0,10,100,60],
  }))};
}

test('the original objective survives a shorter declaration and a successful round trip without content',()=>{
  const s=mission('检查说明页的正文并返回');
  assert.ok(setObjective(s,{name:'说明页',risk:'正文空白',needs:['opened','content','return'],target:'说明页'}));
  const key=s.objective!;
  assert.equal(setObjective(s,{name:'说明页',risk:'打开',needs:['opened'],target:'说明页'}),false);
  selectBranch(s,'说明页','打开',['opened']);
  assert.deepEqual(s.branches[key].needs,['opened','content','return']);
  s.visits=[{branch:key,frame:9,via:'说明页',from:'a',to:'b',restored:12}];
  assert.match(results(s)[0],/未核实.*目标页可见段落/);
  s.observations=[{branch:key,frame:12,op:'tap',content:true}];
  assert.equal(complete(s,key),false);
  s.observations[0].frame=10;
  assert.equal(complete(s,key),true);
  s.visits.push({branch:key,frame:10,via:'其他',from:'b',to:'c'});
  assert.equal(complete(s,key),false);
});

test('the middle observation must prove movement in this branch',()=>{
  const s=mission('滑动后回到顶部');
  assert.ok(setObjective(s,{name:'列表',risk:'顺序变化',needs:['roundTrip'],target:'回到顶部'}));
  const key=s.objective!;
  s.baselineFrame=2;
  s.observations=[{op:'tap',branch:key,via:'回到顶部',rows:'unchanged',frame:8}];
  assert.match(results(s)[0],/滚动中途列表变化证据/);
  s.observations.unshift({op:'scroll',branch:'other',rows:'different',frame:6});
  assert.equal(complete(s,key),false);
  s.observations[0].branch=key;
  assert.match(results(s)[0],/已核实.*现场 2.*现场 6.*现场 8/);
  s.observations[1].via='其他';
  assert.equal(complete(s,key),false);
});

test('a change and restoration need the same visible field and independent object marker',()=>{
  const s=mission('检查备注撤销重做后的内容');
  assert.ok(setObjective(s,{name:'撤销和重做',risk:'内容丢失',needs:['cycle'],target:'备注',steps:['撤销','重做']}));
  const key=s.objective!,object=s.tag+'-1',value=s.tag+'-note';
  s.facts=[{action:'write',object,branch:key,value:object,field:'input',verified:true,frame:9},
    {action:'write',object,branch:key,value,field:'editor',hint:'备注',verified:true,frame:14}];
  const fields=(v:string)=>[{kind:'input',value:object},{kind:'custom',hint:'备注',value:v}];
  s.observations=[{op:'type',branch:key,frame:14,fields:fields(value)},
    {op:'tap',via:'撤销',branch:key,frame:16,fields:fields('')},
    {op:'tap',via:'重做',branch:key,frame:18,fields:fields(value)}];
  assert.match(results(s).at(-1)!,/已核实.*现场 14.*现场 16.*现场 18/);
  s.observations[2].fields=fields('');
  assert.match(results(s).at(-1)!,/疑似缺陷.*实际 空值/);
  s.observations[2].fields=fields(value);
  s.observations[1].fields=undefined;
  assert.equal(complete(s,key),false);
  s.observations[1].fields=fields('');
  s.observations[1].fields[0].value='different';
  assert.equal(complete(s,key),false);
});

test('renamed entry behind a reordered menu must reach the matching header and show the option',()=>{
  for (const labels of [['其他','选项'],['选项','其他']]) {
    const s=mission('打开声音设置看看有没有均衡器');
    assert.ok(setObjective(s,{name:'声音',risk:'选项缺失',needs:['opened'],target:'声音设置',observations:['均衡器']}));
    const key=s.objective!;
    s.page=view(1,...labels);
    const go=(target:string,page:Receipt)=>{
      const command={op:'tap',id:s.page!.items.find(c=>c.label===target)!.id,frame:s.page!.frame,seq:page.seq};
      observe(s,page,command);
      transition(s,command,page);
      s.page=page;
    };
    go('选项',view(2,'返回','更多','音效'));
    assert.equal(complete(s,key),false);
    s.branches[key].alias='音效';
    const page=view(3,'返回','音效','均衡器');
    page.items[1].region='header';
    page.items[1].tap=false;
    go('音效',page);
    assert.equal(complete(s,key),true);
    assert.match(results(s)[0],/可见 均衡器/);
    assert.ok(!guidance(s).fresh.includes('音效'));
    s.visits![1].aliasSeen=false;
    assert.equal(complete(s,key),false);
  }
});

test('an exit that opens a modal can be checked without committing it',()=>{
  const s=mission('检查返回时能否看到继续编辑并关闭');
  assert.ok(setObjective(s,{name:'返回确认',risk:'选项缺失',needs:['opened','return'],target:'返回',observations:['继续编辑']}));
  const start=view(1,'返回','工具');
  s.page=start;
  const dialog=view(2,'关闭','继续编辑');
  dialog.items[0].role='dismiss';
  const open={op:'tap',seq:2,frame:1,id:'1.1'};
  observe(s,dialog,open);
  transition(s,open,dialog);
  s.page=dialog;
  assert.equal(complete(s,s.objective!),false);
  transition(s,{op:'tap',seq:3,frame:2,id:'2.1'},view(3,'返回','工具'));
  assert.equal(complete(s,s.objective!),true);
});

test('a comparison is anchored to a unique control and a real change on the same surface',()=>{
  const s=mission('检查切换后另一项是否仍可用');
  s.page=view(1,'切换','预览');
  s.page.items[1].disabled=false;
  assert.ok(setObjective(s,{name:'状态',risk:'联动错误',compare:[{action:'切换',label:'预览',property:'disabled',relation:'same'}]}));
  const page=view(2,'切换','预览');
  page.items[1].disabled=false;
  observe(s,page,{op:'tap',id:'1.1',seq:2,frame:1});
  assert.ok(complete(s,s.objective!));
  s.observations![1].controls![0].disabled=true;
  assert.match(results(s)[0],/疑似缺陷/);
  page.items.push({...page.items[1],id:'2.3'});
  s.observations!.pop();
  observe(s,page,{op:'tap',id:'1.1',seq:2,frame:1});
  assert.equal(complete(s,s.objective!),false);
});

test('unexpressed requirements survive execution and cannot become a green result',()=>{
  const s=mission('核对动画是否流畅');
  assert.ok(setObjective(s,{name:'动画',risk:'卡顿',question:'动画流畅度'}));
  assert.equal(complete(s,s.objective!),false);
  assert.match(results(s)[0],/未核实.*动画流畅度/);
});

test('a visible icon hint authorizes inspection and return, but a changed draft cannot pass',()=>{
  const s=mission('检查工具栏有没有对齐图标，关闭后返回');
  assert.ok(setObjective(s,{name:'工具栏',risk:'缺少按钮',needs:['opened','return'],target:'工具栏',observations:['对齐']}));
  s.page={...view(1,'工具栏','编辑'),protected:'initial'};
  const toolbar=view(2,'关闭','对齐');
  toolbar.items[0].role='dismiss';
  toolbar.items[1].iconHint=true;
  toolbar.items[1].tap=false;
  const open={op:'tap',seq:2,frame:1,id:'1.1'};
  observe(s,toolbar,open);
  transition(s,open,toolbar);
  s.page=toolbar;
  assert.equal(pendingReturn(s),true);
  assert.match(results(s)[0],/图标提示 对齐/);
  const back={op:'tap',seq:3,frame:2,id:'2.1'};
  transition(s,back,{...view(3,'工具栏','编辑'),protected:'different'});
  assert.equal(complete(s,s.objective!),false);
  transition(s,back,{...view(4,'工具栏','编辑'),protected:'unchanged'});
  assert.equal(complete(s,s.objective!),true);
});
