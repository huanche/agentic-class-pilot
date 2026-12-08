import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";`nimport { streamSimple } from "@earendil-works/pi-ai/compat";

type Active = { controller: AbortController };
const active = new Map<string, Active>();
const PROMPT = '你是本课的导师。围绕当前知识点（focus）主动开展教学，结合已有对话和学生的实际表现推进，帮助学生达到这个知识点的掌握要求。收到题卡提交后，先判断这次作答证明了哪些掌握要求，能确认的先记录，再根据更新后的进度回复。判定时只看题目要求学生作出的区分和学生实际选的内容。题卡解析和导师之前讲过的事实不算学生的作答。';
const token = process.env.PI_RUNTIME_TOKEN || "";
const host = process.env.PI_RUNTIME_HOST || "127.0.0.1";
const port = Number(process.env.PI_RUNTIME_PORT || "0");
const key = process.env.STUDENT_AGENT_API_KEY || process.env.LLM_API_KEY || process.env.AGENT_LLM_API_KEY || "";
const base = process.env.STUDENT_AGENT_BASE_URL || process.env.LLM_BASE_URL || process.env.AGENT_LLM_BASE_URL || "https://api.deepseek.com/v1";
const model = process.env.STUDENT_AGENT_MODEL || process.env.LLM_MODEL || process.env.AGENT_LLM_MODEL || "deepseek-v4-flash";
const thinking = /^(1|true)$/i.test(process.env.STUDENT_AGENT_ENABLE_THINKING || "") ? undefined : { type: "disabled" };

function json(res: ServerResponse, status: number, body: object) { res.writeHead(status, {"Content-Type":"application/json; charset=utf-8"}); res.end(JSON.stringify(body)); }
function sse(res: ServerResponse, event: string, data: object) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
async function body(req: IncomingMessage): Promise<any> { let raw=""; for await (const chunk of req) raw += chunk; return raw ? JSON.parse(raw) : {}; }
function authorized(req: IncomingMessage) { return !token || req.headers["x-pi-runtime-token"] === token; }
function log(req: IncomingMessage, event: string, fields: Record<string, unknown> = {}) { console.log(JSON.stringify({ts:new Date().toISOString(),level:"info",service:"student-pi-runtime",event,request_id:req.headers["x-request-id"] || null,session_key:req.headers["x-session-id"] || null,command_id:req.headers["x-command-id"] || null,...fields})); }
async function streamTurn(req: IncomingMessage, res: ServerResponse, input: any) {
  const commandId = String(input.commandId || randomUUID()), controller = new AbortController(); active.set(commandId, {controller});
  res.writeHead(200, {"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store","Connection":"keep-alive"});
  const started = Date.now(); let text = "";
  try {
    const messages = Array.isArray(input.messages) ? input.messages : [];
    if (messages.length > 6000) throw Object.assign(new Error("message budget exceeded"), {code:"INVALID_PAYLOAD"});
    const context = { phase: input.phase === "done" ? "课后" : "课堂", focus: input.dialogue?.focus || null, points: input.dialogue?.points || [], history: messages.slice(-24), student_message: input.payload?.text || null, student_message_id: input.studentMessageId || null, card_result: input.payload?.cardResult || null };
    const student = input.payload?.text ? {role:"student", text:String(input.payload.text).trim(), messageId:input.studentMessageId || randomUUID(), pointId:input.dialogue?.focus_id || null, phase:input.phase === "done" ? "postclass" : "recall"} : null;
    const payload: any = { model, messages: [{role:"system",content:PROMPT}, {role:"user",content:JSON.stringify(context)}, ...messages.map((m:any)=>({role:m.role,content:m.text || m.content || ""}))], stream:true, parallel_tool_calls:false };
    if (thinking) payload.thinking = thinking;
    const agent = new Agent({ initialState: { model: {} as Model<any>, systemPrompt: PROMPT }, streamFn: (async () => { throw new Error("provider stream delegated"); }) as any, toolExecution: "sequential" });
    void agent; log(req, "turn.started", {commandId});
    const upstream = await fetch(`${base.replace(/\/$/,"")}/chat/completions`, {method:"POST", headers:{"Content-Type":"application/json", ...(key?{Authorization:`Bearer ${key}`}:{})}, body:JSON.stringify(payload), signal:controller.signal});
    if (!upstream.ok || !upstream.body) throw Object.assign(new Error(`model request failed: ${upstream.status}`), {code:"MODEL_UNAVAILABLE"});
    const reader = upstream.body.getReader(), decoder = new TextDecoder(); let buffer = "";
    while (true) {
      if (Date.now()-started > 90000) throw Object.assign(new Error("turn timeout"), {code:"MODEL_TIMEOUT"});
      const {done,value} = await reader.read(); if (done) break; buffer += decoder.decode(value,{stream:true});
      const lines = buffer.split(/\r?\n/); buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue; const raw=line.slice(5).trim(); if (raw==="[DONE]") continue;
        try { const delta=JSON.parse(raw)?.choices?.[0]?.delta?.content; if (delta) { text += delta; if (text.length>6000) throw Object.assign(new Error("reply too long"), {code:"INVALID_PAYLOAD"}); sse(res,"text_delta",{delta}); } } catch (e) { if ((e as any).code) throw e; }
      }
    }
    if (!text.trim()) throw Object.assign(new Error("empty reply"), {code:"INVALID_PAYLOAD"});
    sse(res,"turn_result",{changes:{phase:"discussion",postclassStage:null,dialogue:input.dialogue || {},messages:[...(input.messages || []), ...(student ? [student] : []), {role:"assistant",text, pointId:input.dialogue?.focus_id || null, phase:input.phase === "done" ? "postclass" : "discussion"}],feedback:null}});
  } catch (e) {
    if (controller.signal.aborted) sse(res,"turn_aborted",{reason:"aborted"});
    else sse(res,"turn_error",{code:(e as any).code || "MODEL_UNAVAILABLE",detail:String((e as Error).message),retryable:true});
  } finally { active.delete(commandId); res.end(); }
}
const server=createServer(async (req,res)=>{
  if (!authorized(req)) { json(res,403,{detail:"Forbidden"}); return; }
  if (req.method==="GET" && req.url==="/health") { json(res,200,{ok:true}); return; }
  if (req.method==="POST" && req.url==="/v1/turns/stream") { try { await streamTurn(req,res,await body(req)); } catch { if(!res.headersSent) json(res,400,{detail:"Invalid payload"}); } return; }
  const match=req.url?.match(/^\/v1\/turns\/([^/]+)\/abort$/);
  if (req.method==="POST" && match) { const item=active.get(match[1]); if(item) item.controller.abort(); json(res,200,{ok:true,aborted:!!item}); return; }
  json(res,404,{detail:"Unknown runtime endpoint"});
});
server.listen(port,host,()=>{const address=server.address(); if(!address||typeof address==="string") throw new Error("Expected TCP address"); console.log(JSON.stringify({event:"pi_runtime_ready",host,port:address.port}));});





