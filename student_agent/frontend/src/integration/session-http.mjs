/** Transport Adapter shared by loading, command recovery, playback and polling. */
let csrfToken = "";
function interrupted(cause) {
  return Object.assign(new Error("导师回复流意外中断，请重试", { cause }), { code: "STREAM_INTERRUPTED" });
}

export async function requestSession(path, method = "GET", body, { signal, onStreamEvent } = {}) {
  const stream = path.endsWith("/commands/stream");
  let response;
  try { response = await fetch(`/api${path}`, { method, signal, credentials: "same-origin",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}),
      ...(method !== "GET" && csrfToken ? { "X-CSRF-Token": csrfToken } : {}) },
    body: body ? JSON.stringify(body) : undefined }); }
  catch (error) {
    if (stream && !signal?.aborted) throw interrupted(error);
    throw error;
  }
  if (stream && response.ok) {
    if (!response.body) throw interrupted();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", terminal;
    const parse = chunk => {
      buffer += chunk;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const event = frame.match(/^event:\s*(\S+)/m)?.[1];
        const raw = frame.match(/^data:\s*(.*)$/m)?.[1];
        if (!event || !raw) continue;
        const data = JSON.parse(raw);
        if (event === "accepted" || event === "text_delta" || event === "tool_card" || event === "debug_trace")
          onStreamEvent?.({ event, data });
        else if (["completed", "aborted", "error"].includes(event)) {
          terminal = { event, data };
          onStreamEvent?.(terminal);
          break;
        }
      }
    };
    try {
      while (!terminal) {
        const { done, value } = await reader.read();
        if (done) throw interrupted();
        parse(decoder.decode(value, { stream: true }));
      }
      return terminal;
    } catch (error) {
      if (!signal?.aborted && error.code !== "STREAM_INTERRUPTED") throw interrupted(error);
      throw error;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const data = await response.json().catch(() => ({}));
  if (stream && response.status === 404 && data.detail === "Not Found" && !data.code) {
    return requestSession(path.replace("/commands/stream", "/commands"), method, body, { signal });
  }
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
