export type Requirement={id:string,text:string,status:string,evidence:string,studentText:string,gap:string,sources?:any[]};
export function initial(point:any):Requirement[]{
 const fields=({memory:['requiredElements'],concept:['understandingPoints'],design:['capability','constraints','successCriteria']} as Record<string,string[]>)[point.type]||[]; const out:any[]=[];
 for(const field of fields){const vals=field==='capability'?[point.details?.[field]]:point.details?.[field]||[]; vals.filter(Boolean).forEach((text:string,i:number)=>out.push({id:`${field}:${i+1}`,text,status:'unconfirmed',evidence:'',studentText:'',gap:''}));} return out;
}
export function apply(point:any,assessment:any,studentText:string,turns?:string[]){
 const updates=assessment?.updates||[], by=new Map((point.requirements||[]).map((x:any)=>[x.id,x])), ts=turns??[...(point.assessment_history||[]).map((x:any)=>x.studentText),studentText], seen=new Set<string>();
 for(const u of updates){const r=by.get(u.requirement_id) as any;if(!r||seen.has(u.requirement_id))throw Error('requirement must belong to point and be unique');seen.add(u.requirement_id);if(!['demonstrated','needs_help'].includes(u.status)||!u.evidence?.trim())throw Error('requirement update must include status and evidence');if(u.status==='needs_help'&&!u.gap?.trim())throw Error('gap required');if(!u.sources?.length)throw Error('student evidence sources required');for(const s of u.sources){if(!(s.turn>=1&&s.turn<=ts.length&&s.quote?.trim()&&ts[s.turn-1]?.includes(s.quote)))throw Error('evidence quote must match student turn');}Object.assign(r,{sources:structuredClone(u.sources),status:u.status,evidence:u.evidence,studentText,gap:u.status==='needs_help'?u.gap:''});}
 const items=[...(point.requirements||[])],known=items.filter((x:any)=>x.status==='demonstrated').map((x:any)=>x.text),gaps=items.filter((x:any)=>x.status!=='demonstrated').map((x:any)=>x.status==='needs_help'?x.gap:'\u5c1a\u672a\u786e\u8ba4：'+x.text),ar=assessment?.answer_result||'unclear';
 return {result:items.length&&items.every((x:any)=>x.status==='demonstrated')?'mastered':ar==='misconception'?'misconception':known.length||items.some((x:any)=>x.status==='needs_help')?'partial':ar==='unanswered'?'unanswered':'unclear',evidence:assessment?.evidence||'',known_parts:known,gaps,next_step:assessment?.next_step??point.next_step};
}
export const publicRequirements=(point:any)=>structuredClone(point.requirements||[]); export {publicRequirements as public};

