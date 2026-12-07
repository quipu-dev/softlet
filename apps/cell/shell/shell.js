const $ = (id) => document.getElementById(id);
const chat = $("chat");
const empty = $("empty");
const input = $("input");
const send = $("send");
const hint = $("hint");
const preview = $("preview");

let busy = false;
let currentTurn = null;
let reloadTimer = 0;

function setHint(text, isError = false) {
  hint.textContent = text;
  hint.classList.toggle("error", isError);
}

function setStatus(state, text) {
  $("dot").dataset.state = state;
  $("meta").textContent = text;
}

function nearBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 100;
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
  return turn;
}

function turn() {
  return currentTurn ?? newTurn();
}

function addMessage(role, text) {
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
  const bubbles = turn().querySelectorAll(".msg.assistant .bubble");
  const last = bubbles[bubbles.length - 1];
  if (last) last.textContent += text;
  else addMessage("assistant", text);
}

function addNotice(text, bad = false) {
  const line = document.createElement("p");
  line.className = `notice${bad ? " bad" : ""}`;
  line.textContent = text;
  turn().append(line);
  if (nearBottom()) scroll();
}

function addThinking(text) {
  let box = turn().querySelector("details.thinking");
  if (!box) {
    box = document.createElement("details");
    box.className = "thinking tool";
    const summary = document.createElement("summary");
    summary.textContent = "思考";
    const pre = document.createElement("pre");
    box.append(summary, pre);
    turn().append(box);
  }
  const pre = box.querySelector("pre");
  pre.textContent += text;
}

function addToolCall(name, args) {
  const box = document.createElement("details");
  box.className = "tool running";
  box.dataset.name = name;
  const summary = document.createElement("summary");
  const arg = args && Object.keys(args).length > 0 ? ` ${JSON.stringify(args).slice(0, 160)}` : "";
  summary.textContent = `${name}${arg}`;
  const pre = document.createElement("pre");
  pre.textContent = "运行中…";
  box.append(summary, pre);
  turn().append(box);
  scroll();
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
  $("preview-note").textContent = "已更新";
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
    }
  }
  if (messages.length > 0) scroll();
}

async function load() {
  try {
    const health = await (await fetch("/health")).json();
    $("name").textContent = health.cell ?? "cell";
    document.title = health.cell ?? "cell";
    $("model").textContent = health.model ?? "no model";
    const generation = typeof health.generation === "number" ? ` · gen ${health.generation}` : "";
    if (health.core === "mismatch") {
      setStatus("warn", "core 已变");
      setHint("core/ 或清单与出生时记录的哈希不一致，生长已停用。旧一代仍在服务。", true);
    } else if (health.key === "configured") setStatus("ok", `ready${generation}`);
    else {
      setStatus("warn", `no API key${generation}`);
      setHint("没有找到 DEEPSEEK_API_KEY。密钥放在细胞外，然后重启。", true);
    }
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
  setStatus("busy", "working");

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
            setStatus("ok", `ready · gen ${event.generation}`);
          } else if (event.status === "rejected") {
            const detail = event.error ?? "检查未通过";
            addNotice(`检查未通过，仍是第 ${event.previous ?? "当前"} 代：${detail}`, true);
            setHint("这一轮没有生效，旧一代继续服务。可以让它再试一次。", true);
          }
        } else if (event.type === "app/changed") {
          scheduleReload();
        } else if (event.type === "done") {
          if (event.text) {
            const bubbles = turn().querySelectorAll(".msg.assistant .bubble");
            const last = bubbles[bubbles.length - 1];
            if (!last || last.textContent.trim() === "") appendAssistant(event.text);
          }
          setStatus("ok", "ready");
        } else if (event.type === "error") {
          throw new Error(event.error);
        }
      }
    }
    scroll();
  } catch (error) {
    setHint(`这一轮失败：${error instanceof Error ? error.message : error}`, true);
    setStatus("warn", "error");
  } finally {
    busy = false;
    send.disabled = false;
    input.focus();
  }
}

$("reload").addEventListener("click", reloadPreview);
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendMessage();
  }
});
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
});
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage();
});

load();
