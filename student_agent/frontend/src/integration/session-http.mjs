/** Transport Adapter shared by loading, command recovery, playback and polling. */
let csrfToken = "";
export async function requestSession(path, method = "GET", body, { signal, onStreamEvent } = {}) {
  const stream = path.endsWith("/commands/stream");
  let response;
  try { response = await fetch(`/api${path}`, { method, signal, credentials: "same-origin",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}),
      ...(method !== "GET" && csrfToken ? { "X-CSRF-Token": csrfToken } : {}) },
    body: body ? JSON.stringify(body) : undefined }); }
  catch (error) {
    // Older hosts and existing browser fixtures may not expose the stream route yet.
    if (stream && !signal?.aborted) return requestSession(path.replace("/commands/stream", "/commands"), method, body, { signal });
    throw error;
  }
  if (stream && !response.ok && response.status === 404)
    return requestSession(path.replace("/commands/stream", "/commands"), method, body, { signal });
  if (stream && response.ok) {
    if (!response.body) throw new Error("流式响应不可用，请刷新后重试");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", terminal;
    const parse = chunk => {
      buffer += chunk;
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const event = frame.match(/^event:\s*(\S+)/m)?.[1];
        const raw = frame.match(/^data:\s*(.*)$/m)?.[1];
        if (!event || !raw) continue;
        const data = JSON.parse(raw);
        if (event === "accepted" || event === "text_delta" || event === "tool_card" || event === "debug_trace")
          onStreamEvent?.({ event, data });
        else { terminal = { event, data }; onStreamEvent?.(terminal); }
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parse(decoder.decode(value, { stream: true }));
      if (terminal) break;
    }
    if (!terminal) throw new Error("导师回复流意外中断，请重试");
    if (terminal.event === "completed") return terminal.data.sessionView;
    return terminal;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof data.detail === "object" ? data.detail : data;
    const error = new Error(detail?.detail || data.failure?.detail || `请求失败 (${response.status})`);
    error.status = response.status;
    error.code = detail?.code;
    if (data.commandId) error.commandResult = data;
    throw error;
  }
  if (path === "/session/identity") csrfToken = data.csrfToken || "";
  return data;
}
