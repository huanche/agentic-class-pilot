/** Preserve a submission's identity across HTTP failures, reloads and server recovery. */
export function createLearningClient({ request, storage = () => globalThis.localStorage,
  createId = () => globalThis.crypto.randomUUID(), wait = (ms, signal) => new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", cancel); resolve(); }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  }),
  pollLimit = 120 } = {}) {
  const views = new Map();
  let userId = "";
  const pending = new Map();
  const inFlight = new Map();
  const key = sid => `student_pending_command:${userId}:${sid}`;
  function read(sid) {
    if (pending.has(sid)) return pending.get(sid);
    try { return JSON.parse(storage().getItem(key(sid))); } catch { return null; }
  }
  function save(sid, command) {
    pending.set(sid, command);
    try {
      if (command) storage().setItem(key(sid), JSON.stringify(command));
      else storage().removeItem(key(sid));
    } catch { /* In-memory retry still works if browser storage is unavailable. */ }
  }
  function observe(view) {
    if (!view?.sessionId) return view;
    const sid = view.sessionId;
    const previous = views.get(sid);
    if (view.userId && userId && view.userId !== userId) throw new Error("学习账号已变化，请刷新页面");
    if (!userId && view.userId) userId = view.userId;
    // Migrate a legacy pending submission only after this view was authorized by the server.
    if (userId && !read(sid)) {
      try {
        const legacy = storage().getItem(`student_pending_command:${sid}`);
        if (legacy) { save(sid, JSON.parse(legacy)); storage().removeItem(`student_pending_command:${sid}`); }
      } catch {}
    }
    if (previous && previous.stateVersion > view.stateVersion) return previous;
    views.set(sid, view);
    const submission = view.pendingSubmission;
    if (submission && read(sid)?.commandId !== submission.commandId) {
      const { commandId, type, payload, expectedStateVersion, contentGeneration } = submission;
      save(sid, { commandId, type, payload, expectedStateVersion, contentGeneration });
    }
    return view;
  }
  function commandStatus(sid, commandId, options) {
    return request(`/session/${sid}/commands/${commandId}/status`, "POST", {}, options);
  }
  async function submit(sid, command, options = {}, requestedType = command.type) {
    const key = `${sid}:${command.commandId}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const running = perform(sid, command, options, requestedType);
    inFlight.set(key, running);
    try { return await running; } finally { if (inFlight.get(key) === running) inFlight.delete(key); }
  }
  async function perform(sid, command, options, requestedType) {
    const check = () => options.signal?.throwIfAborted();
    check();
    let receipt;
    const accepted = views.get(sid)?.pendingSubmission?.commandId === command.commandId;
    if (!options.recover && requestedType === "postclass_answer" && command.type === "submit_answer" && !accepted) {
      // A lost response can leave a completed command in browser storage.
      try {
        receipt = await commandStatus(sid, command.commandId, options);
      } catch (error) {
        if (error.status !== 404 || error.code !== "COMMAND_NOT_FOUND"
            || read(sid)?.commandId !== command.commandId) throw error;
        check();
        // Keep the original version check if another device accepted the old command meanwhile.
        const replacement = { ...command, commandId: createId(), type: requestedType };
        save(sid, replacement);
        return submit(sid, replacement, options);
      }
      check();
    }
    try {
      if (options.recover) {
        receipt = await commandStatus(sid, command.commandId, options);
      } else if (command.type === "reset_lesson") {
        const { commandId, expectedStateVersion, contentGeneration } = command;
        try {
          receipt = await request(`/session/${sid}/reset`, "POST",
            { commandId, expectedStateVersion, contentGeneration }, options);
        } catch (error) {
          if (error.status !== 410 || error.code !== "LEGACY_ENDPOINT_DISABLED") throw error;
          check();
          receipt = await request(`/session/${sid}/commands`, "POST", { ...command }, options);
        }
      } else if ((!receipt || receipt.status === "failed") && options.onStreamEvent
          && (["start_discussion", "next_point", "previous_point", "continue_after_class"].includes(command.type)
            || ["submit_answer", "postclass_answer"].includes(command.type))) {
        let terminal;
        try {
          terminal = await request(`/session/${sid}/commands/stream`, "POST", command, {
            ...options,
            onStreamEvent(frame) {
              if (!options.signal?.aborted && frame.data.commandId === command.commandId) options.onStreamEvent(frame);
            },
          });
        } catch (streamError) {
          check();
          if (streamError.code !== "STREAM_INTERRUPTED" && streamError.code !== "COMMAND_RESULT_UNKNOWN") throw streamError;
          try {
            receipt = await commandStatus(sid, command.commandId, options);
          } catch (statusError) {
            if (statusError.status === 404 && statusError.code === "COMMAND_NOT_FOUND") throw streamError;
            throw statusError;
          }
        }
        check();
        if (terminal?.event) {
          const { event, data } = terminal;
          if (data.commandId !== command.commandId) throw new Error("回复与当前命令不匹配，请刷新后重试");
          receipt = { ...data, status: data.status || event };
          if (event === "error") {
            const error = new Error(data.detail || "导师回复失败，请重试");
            error.code = data.code;
            error.retryable = data.retryable;
            const previous = views.get(sid);
            error.sessionView = observe(data.sessionView || { ...previous, stateVersion: data.stateVersion });
            if (!data.retryable && read(sid)?.commandId === command.commandId) save(sid, null);
            throw error;
          }
        } else if (terminal) receipt = terminal;
      } else if (!receipt || receipt.status === "failed") {
        receipt = await request(`/session/${sid}/commands`, "POST", { ...command }, options);
      }
    } catch (error) {
      check();
      if (!error.commandResult) {
        if (error.sessionView) throw error;
        if (["VERSION_CONFLICT", "CONTENT_CHANGED", "TASK_CHANGED", "COMMAND_CANCELLED", "SESSION_RESET"].includes(error.code)) {
          if (read(sid)?.commandId === command.commandId) save(sid, null);
          // Refresh the authoritative task; never replay the old answer against a new task.
          const latest = await request(`/session/${sid}`, "GET", undefined, options).catch(() => null);
          check();
          if (latest) error.sessionView = observe(latest);
        }
        throw error;
      }
      receipt = error.commandResult;
    }
    check();
    for (let attempt = 0; ["pending", "processing"].includes(receipt.status) && attempt < pollLimit; attempt++) {
      if (receipt.sessionView) observe(receipt.sessionView);
      await wait(500, options.signal);
      check();
      receipt = await commandStatus(sid, command.commandId, options);
    }
    check();
    const view = observe(receipt.sessionView);
    if (receipt.status === "completed") {
      if (read(sid)?.commandId === command.commandId) save(sid, null);
      return view;
    }
    if (receipt.status === "cancelled" && read(sid)?.commandId === command.commandId) save(sid, null);
    const cancelled = receipt.status === "cancelled";
    const error = new Error(receipt.failure?.detail || (cancelled
      ? "该提交已取消，请刷新学习状态" : "回答仍在处理中，请稍后重试"));
    error.code = receipt.failure?.code || (cancelled ? "COMMAND_CANCELLED" : "COMMAND_PROCESSING");
    error.sessionView = view;
    throw error;
  }
  const kinds = { discussion: "start_discussion", message: "submit_answer", end: "finish",
    "postclass/start": "continue_after_class", "postclass/message": "postclass_answer", reset: "reset_lesson" };
  function makeCommand(sid, type, payload) {
    const view = views.get(sid);
    if (Object.hasOwn(payload, "text") && view.currentTaskPublic?.taskId) payload.taskId = view.currentTaskPublic.taskId;
    const existing = read(sid);
    const sameType = existing?.type === type
      || (view.phase === "done" && type === "postclass_answer" && existing?.type === "submit_answer");
    const { taskId, ...payloadWithoutTask } = payload;
    const samePayload = JSON.stringify(existing?.payload) === JSON.stringify(payload)
      || (["submit_answer", "postclass_answer"].includes(type) && taskId
          && JSON.stringify(existing?.payload) === JSON.stringify(payloadWithoutTask));
    const command = sameType && samePayload ? existing
      : { commandId: createId(), expectedStateVersion: view.stateVersion,
          contentGeneration: view.contentGeneration || 0, type, payload };
    save(sid, command);
    return command;
  }
  return {
    async abortCommand(sid, commandId, options = {}) {
      const response = await request(`/session/${sid}/commands/${commandId}/abort`, "POST", {}, options);
      options.signal?.throwIfAborted();
      if (response.sessionView && ["cancelled", "completed"].includes(response.status)) {
        if (read(sid)?.commandId === commandId) save(sid, null);
        observe(response.sessionView);
      }
      return response;
    },
    setIdentity(id) {
      if (id !== userId) { views.clear(); pending.clear(); inFlight.clear(); }
      userId = id || "";
    },
    async dispatch(sid, type, payload = {}, options = {}) {
      const view = views.get(sid);
      if (!userId || !Number.isSafeInteger(view?.stateVersion)) throw new Error("此操作需要正式学习会话");
      return submit(sid, makeCommand(sid, type, { ...payload }), options, type);
    },
    async request(path, method = "GET", body, options = {}) {
      const match = path.match(/^\/session\/([^/]+)(?:\/(.*))?$/);
      const sid = match?.[1];
      const kind = method === "POST" && kinds[match?.[2]];
      const view = views.get(sid);
      if (kind && userId && Number.isSafeInteger(view?.stateVersion)) {
        const payload = kind === "submit_answer" || kind === "postclass_answer" ? { text: body.text } : {};
        return submit(sid, makeCommand(sid, kind, payload), options, kind);
      }
      const incoming = await request(path, method, body, options);
      options.signal?.throwIfAborted();
      const loaded = observe(incoming);
      const saved = loaded?.sessionId && read(loaded.sessionId);
      const submission = loaded?.pendingSubmission;
      if (saved && userId && (!submission || ["pending", "processing"].includes(submission.status))) {
        // A reload or lost acknowledgement should observe the same command by ID.
        try { return await submit(loaded.sessionId, saved, { ...options, recover: true }); }
        catch (error) {
          options.signal?.throwIfAborted();
          if ([401, 403].includes(error.status)) throw error;
          return error.sessionView || loaded;
        }
      }
      return loaded;
    },
  };
}
