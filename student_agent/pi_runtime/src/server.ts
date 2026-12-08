import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

type Active = { controller: AbortController };
const active = new Map<string, Active>();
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
async function streamTurn(req: IncomingMessage, res: ServerResponse, input: any) {
  const commandId = String(input.commandId || randomUUID()), controller = new AbortController(); active.set(commandId, {controller});
  res.writeHead(200, {"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store","Connection":"keep-alive"});
  const started = Date.now(); let text = "";
  try {
    const messages = Array.isArray(input.messages) ? input.messages : [];
    if (messages.length > 6000) throw Object.assign(new Error("message budget exceeded"), {code:"INVALID_PAYLOAD"});
    const payload: any = { model, messages: [{role:"system",content:"You are a teaching tutor."}, ...messages.map((m:any)=>({role:m.role,content:m.text || m.content || ""}))], stream:true, parallel_tool_calls:false };
    if (thinking) payload.thinking = thinking;
    if (key) payload.api_key = key;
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
    sse(res,"turn_result",{changes:{phase:"discussion",postclassStage:null,dialogue:input.dialogue || {},messages:[{role:"assistant",text}],feedback:null}});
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
