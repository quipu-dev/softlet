const $ = (id) => document.getElementById(id);
const preview = $("preview");
const ball = $("ball");
const panel = $("panel");
const chat = $("chat");
const empty = $("empty");
const hint = $("hint");
const input = $("input");
const send = $("send");
const gens = $("gens");

const SIZE = 48;
const MARGIN = 24;
const GAP = 12;
const DRAG_THRESHOLD = 4;
const STORAGE_KEY = "softlet.cell.ball.v1";

let busy = false;
let open = false;
let page = "chat";
let currentTurn = null;
let thinkingBox = null;
let liveBubble = null;
let reloadTimer = 0;
let panelWidth = 384;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/* ---------- dock ---------- */

function defaultDock() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const narrow = width < 720;
  return {
    edge: "right",
    x: width - SIZE - (narrow ? 12 : MARGIN),
    y: narrow ? height - SIZE - 12 : Math.round(height * 0.66)
  };
}

function loadDock() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (parsed === null || typeof parsed.x !== "number" || typeof parsed.y !== "number") return defaultDock();
    return { edge: parsed.edge ?? "right", x: parsed.x, y: parsed.y };
  } catch {
    return defaultDock();
  }
}

let dock = loadDock();
let dragging = false;
let start = { x: 0, y: 0, dx: 0, dy: 0 };

function saveDock() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(dock));
  } catch {
    // private mode: position is not remembered
  }
}

function place() {
  ball.style.left = `${dock.x}px`;
  ball.style.top = `${dock.y}px`;
  if (open) placePanel();
}

function placePanel() {
  if (window.innerWidth <= 720) {
    panel.style.left = "";
    panel.style.top = "";
    return;
  }
  const width = panelWidth;
  const height = panel.offsetHeight || 520;
  const gap = GAP;
  const centerX = dock.x + SIZE / 2;
  const centerY = dock.y + SIZE / 2;
  const sideTop = clamp(centerY - height / 2, 12, window.innerHeight - height - 12);
  const topBottomLeft = clamp(centerX - width / 2, 12, window.innerWidth - width - 12);

  if (dock.edge === "right") {
    panel.style.left = `${clamp(dock.x - width - gap, 12, window.innerWidth - width - 12)}px`;
    panel.style.top = `${sideTop}px`;
  } else if (dock.edge === "left") {
    panel.style.left = `${clamp(dock.x + SIZE + gap, 12, window.innerWidth - width - 12)}px`;
    panel.style.top = `${sideTop}px`;
  } else if (dock.edge === "top") {
    panel.style.left = `${topBottomLeft}px`;
    panel.style.top = `${dock.y + SIZE + gap}px`;
  } else {
    panel.style.left = `${topBottomLeft}px`;
    panel.style.top = `${clamp(dock.y - height - gap, 12, window.innerHeight - height - 12)}px`;
  }
}

function openPanel(nextPage) {
  if (nextPage !== undefined) showPage(nextPage);
  open = true;
  panel.hidden = false;
  ball.dataset.open = "true";
  panelWidth = panel.offsetWidth || 384;
  placePanel();
  if (page === "chat") input.focus();
  if (page === "gens") void loadGens();
}

function closePanel() {
  open = false;
  panel.hidden = true;
  ball.dataset.open = "false";
}

function togglePanel() {
  if (open) closePanel();
  else openPanel();
}

function showPage(next) {
  page = next;
  for (const tab of panel.querySelectorAll(".tab")) tab.dataset.active = String(tab.dataset.page === next);
  $("page-chat").hidden = next !== "chat";
  $("page-sessions").hidden = next !== "sessions";
  $("page-gens").hidden = next !== "gens";
  if (next === "sessions") void loadSessions();
  if (next === "gens") void loadGens();
  if (open) placePanel();
}

ball.addEventListener("pointerdown", (event) => {
  start = { x: event.clientX, y: event.clientY, dx: event.clientX - dock.x, dy: event.clientY - dock.y };
  dragging = true;
  ball.dataset.dragging = "true";
  try {
    ball.setPointerCapture(event.pointerId);
  } catch {
    // dragging still works without capture
  }
});

ball.addEventListener("pointermove", (event) => {
  if (!dragging) return;
  dock.x = clamp(event.clientX - start.dx, 0, window.innerWidth - SIZE);
  dock.y = clamp(event.clientY - start.dy, 0, window.innerHeight - SIZE);
  place();
});

ball.addEventListener("pointerup", (event) => {
  dragging = false;
  ball.dataset.dragging = "false";
  try {
    ball.releasePointerCapture(event.pointerId);
  } catch {
    // ignore
  }

  if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD) {
    togglePanel();
    return;
  }

  const width = window.innerWidth;
  const height = window.innerHeight;
  const distances = [
    ["top", event.clientY],
    ["bottom", height - event.clientY],
    ["left", event.clientX],
    ["right", width - event.clientX]
  ].sort((left, right) => left[1] - right[1]);
  const edge = distances[0][0];

  if (edge === "top") dock = { edge, x: clamp(event.clientX - SIZE / 2, MARGIN, width - SIZE - MARGIN), y: MARGIN };
  else if (edge === "bottom") dock = { edge, x: clamp(event.clientX - SIZE / 2, MARGIN, width - SIZE - MARGIN), y: height - SIZE - MARGIN };
  else if (edge === "left") dock = { edge, x: MARGIN, y: clamp(event.clientY - SIZE / 2, MARGIN, height - SIZE - MARGIN) };
  else dock = { edge, x: width - SIZE - MARGIN, y: clamp(event.clientY - SIZE / 2, MARGIN, height - SIZE - MARGIN) };

  saveDock();
  place();
});

window.addEventListener("resize", () => {
  dock.x = clamp(dock.x, MARGIN, window.innerWidth - SIZE - MARGIN);
  dock.y = clamp(dock.y, MARGIN, window.innerHeight - SIZE - MARGIN);
  place();
});

$("close").addEventListener("click", closePanel);
$("refresh").addEventListener("click", reloadPreview);
for (const tab of panel.querySelectorAll(".tab")) tab.addEventListener("click", () => showPage(tab.dataset.page));

/* ---------- chat ---------- */

function setHint(text, isError = false) {
  hint.textContent = text;
  hint.classList.toggle("error", isError);
}

function setStatus(state, text) {
  $("dot").dataset.state = state;
  $("gen-label").textContent = text;
}

function nearBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
}
function scroll() {
  chat.scrollTop = chat.scrollHeight;
}

function newTurn() {
  empty?.remove();
  const turn = document.createElement("div");
  turn.className = "turn";
  chat.append(turn);
  currentTurn = turn;
  thinkingBox = null;
  liveBubble = null;
  return turn;
}

function turn() {
  return currentTurn ?? newTurn();
}

function addMessage(role, text) {
  thinkingBox = null;
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;
  const label = document.createElement("span");
  label.className = "role";
  label.textContent = role === "user" ? "你" : "cell";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  wrap.append(label, bubble);
  turn().append(wrap);
  return bubble;
}

function appendAssistant(text) {
  thinkingBox = null;
  if (liveBubble === null) {
    liveBubble = addMessage("assistant", "").parentElement;
  }
  liveBubble.querySelector(".bubble").textContent += text;
}

/** Text that precedes another tool call was narration, not the answer. */
function closeNarration() {
  if (liveBubble === null) return;
  liveBubble.dataset.narration = "true";
  liveBubble = null;
}

function addNotice(text, bad = false) {
  thinkingBox = null;
  liveBubble = null;
  const line = document.createElement("p");
  line.className = `notice${bad ? " bad" : ""}`;
  line.textContent = text;
  turn().append(line);
  if (nearBottom()) scroll();
}

function addThinking(text) {
  // One block per reasoning stretch: a tool call or a reply ends the stretch,
  // so the next thinking starts a new row instead of growing the old one.
  if (thinkingBox === null) {
    thinkingBox = document.createElement("details");
    thinkingBox.className = "thinking tool";
    const summary = document.createElement("summary");
    const label = document.createElement("span");
    label.className = "thinking-label";
    label.textContent = "思考";
    const preview = document.createElement("span");
    preview.className = "thinking-preview";
    summary.append(label, preview);
    const pre = document.createElement("pre");
    thinkingBox.append(summary, pre);
    turn().append(thinkingBox);
  }
  const pre = thinkingBox.querySelector("pre");
  pre.textContent += text;
  const first = pre.textContent.split("\n").find((line) => line.trim() !== "") ?? "";
  thinkingBox.querySelector(".thinking-preview").textContent = first.replaceAll("**", "").trim().slice(0, 56);
}

function addToolCall(name, args) {
  thinkingBox = null;
  closeNarration();
  const box = document.createElement("details");
  box.className = "tool running";
  box.dataset.name = name;
  const summary = document.createElement("summary");
  const arg = args && Object.keys(args).length > 0 ? ` ${JSON.stringify(args).slice(0, 120)}` : "";
  summary.textContent = `${name}${arg}`;
  const pre = document.createElement("pre");
  pre.textContent = "运行中…";
  box.append(summary, pre);
  turn().append(box);
  if (nearBottom()) scroll();
  return box;
}

function finishTool(name, ok, previewText) {
  const rows = [...turn().querySelectorAll("details.tool.running")];
  const box = rows.filter((row) => row.dataset.name === name).pop() ?? rows.pop();
  if (!box) return;
  box.classList.remove("running");
  box.classList.add(ok ? "ok" : "bad");
  const pre = box.querySelector("pre");
  if (pre) pre.textContent = previewText || (ok ? "完成" : "失败");
  if (nearBottom()) scroll();
}

function reloadPreview() {
  try {
    preview.contentWindow?.location.reload();
  } catch {
    preview.src = `/app/?t=${Date.now()}`;
  }
}

function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reloadPreview, 450);
}

function renderHistory(messages) {
  for (const item of messages) {
    if (item.kind === "user") {
      newTurn();
      addMessage("user", item.text);
    } else if (item.kind === "assistant") {
      appendAssistant(item.text);
    } else if (item.kind === "tool" && item.phase === "call") {
      addToolCall(item.name, item.arguments);
    } else if (item.kind === "tool" && item.phase === "result") {
      finishTool(item.name, item.ok, item.preview);
    } else if (item.kind === "transaction") {
      addNotice(`检查未通过，仍是当前代：${item.error ?? ""}`, true);
    }
  }
  if (messages.length > 0) scroll();
}

async function load() {
  try {
    const health = await (await fetch("/health")).json();
    document.title = health.cell ?? "cell";
    const generation = typeof health.generation === "number" ? `第 ${health.generation} 代` : "未初始化";
    if (health.core === "mismatch") {
      setStatus("bad", `${generation} · core 已变`);
      setHint("core/ 或清单与出生时记录的哈希不一致，生长已停用。旧一代仍在服务。", true);
    } else if (health.key === "configured") {
      setStatus("ok", generation);
    } else {
      setStatus("warn", generation);
      setHint("没有找到 DEEPSEEK_API_KEY。密钥放在细胞外，然后重启。", true);
    }
    $("gen-current").textContent = health.generation ?? "–";
    const history = await (await fetch("/api/history")).json();
    renderHistory(history.messages ?? []);
  } catch (error) {
    setStatus("bad", "offline");
    setHint(`连不上这个细胞：${error}`, true);
  }
}

async function sendMessage() {
  const text = input.value.trim();
  if (text === "" || busy) return;

  busy = true;
  send.disabled = true;
  input.value = "";
  input.style.height = "auto";
  setHint("");
  setStatus("busy", "运行中");

  newTurn();
  addMessage("user", text);
  scroll();

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text })
    });
    if (!response.ok || !response.body) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = block.split("\n").find((part) => part.startsWith("data: "));
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (event.type === "text") {
          appendAssistant(event.text);
          if (nearBottom()) scroll();
        } else if (event.type === "thinking") {
          addThinking(event.text);
          if (nearBottom()) scroll();
        } else if (event.type === "tool" && event.phase === "call") {
          addToolCall(event.name, event.arguments);
        } else if (event.type === "tool" && event.phase === "result") {
          finishTool(event.name, event.ok, event.preview);
        } else if (event.type === "transaction") {
          if (event.status === "committed") {
            addNotice(`已提交第 ${event.generation} 代`);
            setStatus("ok", `第 ${event.generation} 代`);
            $("gen-current").textContent = event.generation;
            if (open && page === "gens") void loadGens();
          } else if (event.status === "rejected") {
            addNotice(`检查未通过，仍是第 ${event.previous ?? "当前"} 代：${event.error ?? ""}`, true);
            setHint("这一轮没有生效，旧一代继续服务。可以让它再试一次。", true);
            if (open && page === "gens") void loadGens();
          }
        } else if (event.type === "app/changed") {
          scheduleReload();
        } else if (event.type === "done") {
          if (event.text) {
            const bubbles = turn().querySelectorAll(".msg.assistant .bubble");
            const last = bubbles[bubbles.length - 1];
            if (!last || last.textContent.trim() === "") appendAssistant(event.text);
          }
        } else if (event.type === "error") {
          throw new Error(event.error);
        }
      }
    }
    scroll();
  } catch (error) {
    setHint(`这一轮失败：${error instanceof Error ? error.message : error}`, true);
    setStatus("warn", "出错");
  } finally {
    busy = false;
    send.disabled = false;
    input.focus();
  }
}

/* ---------- sessions ---------- */

async function loadSessions() {
  const box = $("sessions");
  try {
    const data = await (await fetch("/api/sessions")).json();
    box.innerHTML = "";
    for (const item of data.sessions ?? []) {
      const row = document.createElement("div");
      row.className = "gen-item";
      row.dataset.current = String(item.id === data.current);

      const id = document.createElement("span");
      id.className = "gen-n mono";
      id.textContent = item.title || item.id.slice(-8);

      const kind = document.createElement("span");
      kind.className = "gen-kind";
      kind.textContent = new Date(item.createdAt).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });

      const count = document.createElement("span");
      count.className = "gen-when";
      count.textContent = `${item.records} 条`;

      row.append(id, kind, count);
      if (item.id !== data.current) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ghost";
        button.textContent = "切换";
        button.addEventListener("click", () => switchSession(item.id));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "ghost";
        remove.textContent = "×";
        remove.title = "删除这个会话";
        remove.addEventListener("click", () => deleteSession(item.id));
        row.append(button, remove);
      }
      box.append(row);
    }
  } catch (error) {
    box.innerHTML = "";
    const note = document.createElement("p");
    note.className = "gen-empty";
    note.textContent = `读不到会话：${error}`;
    box.append(note);
  }
}

async function deleteSession(id) {
  try {
    const response = await fetch("/api/sessions/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id })
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    await loadSessions();
  } catch (error) {
    setHint(`删除失败：${error instanceof Error ? error.message : error}`, true);
  }
}

async function switchSession(id) {
  try {
    const response = await fetch("/api/sessions/select", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id })
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    window.location.reload();
  } catch (error) {
    setHint(`切换失败：${error instanceof Error ? error.message : error}`, true);
  }
}

$("new-session").addEventListener("click", async () => {
  try {
    const response = await fetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    window.location.reload();
  } catch (error) {
    setHint(`新建失败：${error instanceof Error ? error.message : error}`, true);
  }
});

/* ---------- generations ---------- */

function when(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const minutes = Math.round((Date.now() - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return new Date(time).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

async function loadGens() {
  try {
    const data = await (await fetch("/api/transactions")).json();
    $("gen-current").textContent = data.current ?? "–";
    const core = $("gen-core");
    core.textContent = `core ${data.core ?? "?"}`;
    core.classList.toggle("bad", data.core === "mismatch");
    renderGens(data);
  } catch (error) {
    gens.innerHTML = "";
    const note = document.createElement("p");
    note.className = "gen-empty";
    note.textContent = `读不到世代：${error}`;
    gens.append(note);
  }
}

function renderGens(data) {
  gens.innerHTML = "";
  const records = data.records ?? [];
  if (records.length === 0) {
    const note = document.createElement("p");
    note.className = "gen-empty";
    note.textContent = "还没有世代。第一次改动通过检查后会出现在这里。";
    gens.append(note);
    return;
  }
  for (const record of records) {
    const row = document.createElement("div");
    row.className = `gen-item${record.kind === "reject" ? " bad" : ""}`;
    row.dataset.current = String(record.generation === data.current);

    const number = document.createElement("span");
    number.className = "gen-n";
    number.textContent = `第 ${record.generation} 代`;

    const kind = document.createElement("span");
    kind.className = "gen-kind";
    kind.textContent =
      record.kind === "commit" ? "已提交"
      : record.kind === "reject" ? "检查未通过"
      : record.kind === "rollback" ? "回滚到这里"
      : "启动恢复";

    const time = document.createElement("span");
    time.className = "gen-when";
    time.textContent = when(record.at);

    row.append(number, kind, time);

    if (record.kind === "reject" && record.note) row.title = record.note;
    if (record.kind === "commit" && record.generation !== data.current) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "ghost";
      back.textContent = "回到这一代";
      back.addEventListener("click", () => rollback(record.generation));
      row.append(back);
    }
    gens.append(row);
  }
}

async function rollback(generation) {
  try {
    const response = await fetch("/api/rollback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: generation })
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    newTurn();
    addNotice(`已回到第 ${generation} 代`);
    setStatus("ok", `第 ${generation} 代`);
    $("gen-current").textContent = generation;
    reloadPreview();
    await loadGens();
  } catch (error) {
    setHint(`回滚失败：${error instanceof Error ? error.message : error}`, true);
  }
}

/* ---------- boot ---------- */

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage();
});
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendMessage();
  }
});
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && open) closePanel();
});
preview.addEventListener("load", () => {
  try {
    preview.contentDocument?.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && open) closePanel();
    });
  } catch {
    // cross-origin preview: ignore
  }
});

place();
void load();

const hash = window.location.hash.replace("#", "");
if (hash === "chat" || hash === "gens") openPanel(hash);
