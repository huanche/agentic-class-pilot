import {grade} from './questionCards.js';
export function pendingCard(dialogue:any,focus:any){return [...(dialogue.question_groups||[])].reverse().find((g:any)=>g.point_id===focus?.id&&Object.keys(g.results||{}).length<g.questions.length)||null;}
export function addCard(dialogue:any,group:any,afterClass=false){group.phase=afterClass?'postclass':'discussion';(dialogue.question_groups??=[]).push(group);return group;}
export function gradeSubmission(dialogue:any,focus:any,id:string,answers:any){const g=(dialogue.question_groups||[]).find((x:any)=>x.id===id);if(!focus||!g||g.point_id!==focus.id)throw Error('TASK_CHANGED');const updated=grade(g,answers);Object.assign(g,updated);return g;}

export const pending_card=pendingCard; export const add_card=addCard; export const grade_submission=gradeSubmission;
