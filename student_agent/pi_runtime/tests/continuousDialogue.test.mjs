import test from 'node:test'; import assert from 'node:assert/strict';
import {PROMPT} from '../dist/continuousDialogue.js'; import * as req from '../dist/requirements.js'; import * as cards from '../dist/questionCards.js';
const point=()=>({id:'p',type:'memory',title:'T',details:{requiredElements:['A']},requirements:[{id:'requiredElements:1',text:'A',status:'unconfirmed',evidence:'',gap:''}]});
test('UTF-8 prompt has no mojibake',()=>{assert(!PROMPT.includes('???'));assert(PROMPT.includes('\\u8bf7')||PROMPT.includes('请'))});
test('requirements gap prefix is Chinese',()=>{const p=point();const o=req.apply(p,{updates:[]},'', ['']);assert.equal(o.gaps[0],'尚未确认：A')});
test('requirements initial',()=>assert.equal(req.initial(point()).length,1));
test('requirements apply partial',()=>{const p=point();const o=req.apply(p,{updates:[{requirement_id:'requiredElements:1',status:'demonstrated',evidence:'A',sources:[{turn:1,quote:'A'}]}]},'A',['A']);assert.equal(o.result,'mastered')});
test('requirements rejects assistant turn',()=>{const p=point();assert.throws(()=>req.apply(p,{updates:[{requirement_id:'requiredElements:1',status:'demonstrated',evidence:'A',sources:[{turn:1,quote:'A'}]}]},'A',['']),/quote/)});
test('card validates integer answer',()=>{const g=cards.prepareGroup({questions:[{prompt:'Q',options:['a','b'],answer:1,explanation:'e'}]},point(),{track_requirements:false});assert.equal(g.questions.length,1)});
test('card public hides answer',()=>{const g=cards.prepareGroup({questions:[{prompt:'Q',options:['a','b'],answer:1,explanation:'e'}]},point(),{track_requirements:false});assert.equal('answer' in cards.publicGroup(g).questions[0],false)});
test('card grading deterministic',()=>{const g=cards.prepareGroup({questions:[{prompt:'Q',options:['a','b'],answer:0,explanation:'e'}]},point(),{track_requirements:false});const r=cards.grade(g,{q1:g.questions[0].answer});assert.equal(r.results.q1.correct,true)});
test('card rejects empty answers',()=>{const g=cards.prepareGroup({questions:[{prompt:'Q',options:['a','b'],answer:0,explanation:'e'}]},point(),{track_requirements:false});assert.throws(()=>cards.grade(g,{}))});
test('public requirements clone',()=>{const p=point();const r=req.public(p);r[0].status='x';assert.equal(p.requirements[0].status,'unconfirmed')});
test('gap includes 尚未确认',()=>{const p=point();const o=req.apply(p,{updates:[]},'', ['']);assert.match(o.gaps[0],/尚未确认|\\u5c1a/) });
test('card ids generated',()=>{const g=cards.prepareGroup({questions:[{prompt:'Q',options:['a','b'],answer:0,explanation:'e'}]},point(),{track_requirements:false});assert.ok(g.id)});


