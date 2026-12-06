const API_BASE = "http://127.0.0.1:8000/api";

const state = {
  currentSessionId: `chat_${Date.now()}`,
  providers: {},
  presets: [],
  isGenerating: false,
};

// Referências do DOM
const el = {
  sessionsList: document.getElementById("sessions-list"),
  statTotalTokens: document.getElementById("stat-total-tokens"),
  statTotalReqs: document.getElementById("stat-total-reqs"),
  statsByModel: document.getElementById("stats-by-model"),
  selectProvider: document.getElementById("select-provider"),
  selectModel: document.getElementById("select-model"),
  inputCustomModel: document.getElementById("input-custom-model"),
  rangeHistory: document.getElementById("range-history"),
  labelHistoryLimit: document.getElementById("label-history-limit"),
  badgeIsolated: document.getElementById("badge-isolated"),
  systemPanel: document.getElementById("system-panel"),
  selectPreset: document.getElementById("select-preset"),
  inputPresetName: document.getElementById("input-preset-name"),
  textareaSystemPrompt: document.getElementById("textarea-system-prompt"),
  chatFeed: document.getElementById("chat-feed"),
  chatForm: document.getElementById("chat-form"),
  inputMessage: document.getElementById("input-message"),
  checkStream: document.getElementById("check-stream"),
  btnSend: document.getElementById("btn-send"),
};

// ---------------------------------------------------------------------------
// INICIALIZAÇÃO
// ---------------------------------------------------------------------------

async function init() {
  bindEvents();
  await Promise.all([loadProviders(), loadSessions(), loadStats(), loadPresets()]);
}

function bindEvents() {
  // Troca de provedor atualiza lista de modelos favoritos
  el.selectProvider.addEventListener("change", updateModelOptions);

  // Slider de histórico (0 = Modo Pergunta Isolada)
  el.rangeHistory.addEventListener("input", () => {
    const val = Number(el.rangeHistory.value);
    el.labelHistoryLimit.textContent = val;
    el.badgeIsolated.classList.toggle("hidden", val !== 0);
  });

  // Nova conversa
  document.getElementById("btn-new-chat").addEventListener("click", () => {
    state.currentSessionId = `chat_${Date.now()}`;
    el.chatFeed.innerHTML = "";
    renderSessionsHighlight();
  });

  // Limpar memória da sessão atual
  document.getElementById("btn-clear-history").addEventListener("click", async () => {
    await fetch(`${API_BASE}/history/${state.currentSessionId}`, { method: "DELETE" });
    el.chatFeed.innerHTML = "";
  });

  // Atualizar stats manualmente
  document.getElementById("btn-refresh-stats").addEventListener("click", loadStats);

  // Painel de System Prompt e Presets
  document.getElementById("btn-toggle-system").addEventListener("click", () => {
    el.systemPanel.classList.toggle("hidden");
  });

  el.selectPreset.addEventListener("change", () => {
    const selectedId = Number(el.selectPreset.value);
    const preset = state.presets.find((p) => p.id === selectedId);
    if (preset) {
      el.textareaSystemPrompt.value = preset.system_prompt;
      el.inputPresetName.value = preset.name;
    }
  });

  document.getElementById("btn-save-preset").addEventListener("click", savePreset);
  document.getElementById("btn-delete-preset").addEventListener("click", deletePreset);

  // Envio de mensagem (Submit e tecla Enter)
  el.chatForm.addEventListener("submit", handleSendMessage);
  el.inputMessage.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      el.chatForm.requestSubmit();
    }
  });
}

// ---------------------------------------------------------------------------
// CARREGAMENTO DE DADOS DO BACKEND
// ---------------------------------------------------------------------------

async function loadProviders() {
  const res = await fetch(`${API_BASE}/providers`);
  state.providers = await res.json();

  el.selectProvider.innerHTML = "";
  Object.keys(state.providers).forEach((provider) => {
    const opt = document.createElement("option");
    opt.value = provider;
    opt.textContent = provider;
    el.selectProvider.appendChild(opt);
  });

  updateModelOptions();
}

function updateModelOptions() {
  const provider = el.selectProvider.value;
  const models = state.providers[provider] || [];
  el.selectModel.innerHTML = "";

  models.forEach((model) => {
    const opt = document.createElement("option");
    opt.value = model;
    opt.textContent = model;
    el.selectModel.appendChild(opt);
  });
}

async function loadSessions() {
  const res = await fetch(`${API_BASE}/sessions`);
  const sessions = await res.json();

  el.sessionsList.innerHTML = "";
  sessions.forEach((s) => {
    const li = document.createElement("li");
    li.className = "session-item";
    li.dataset.id = s.session_id;

    const span = document.createElement("span");
    span.textContent = s.title;
    span.style.flex = "1";
    span.addEventListener("click", () => loadSessionHistory(s.session_id));

    const delBtn = document.createElement("button");
    delBtn.textContent = "×";
    delBtn.className = "btn-danger";
    delBtn.style.padding = "2px 6px";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await fetch(`${API_BASE}/sessions/${s.session_id}`, { method: "DELETE" });
      if (state.currentSessionId === s.session_id) {
        state.currentSessionId = `chat_${Date.now()}`;
        el.chatFeed.innerHTML = "";
      }
      await loadSessions();
    });

    li.append(span, delBtn);
    el.sessionsList.appendChild(li);
  });

  renderSessionsHighlight();
}

function renderSessionsHighlight() {
  document.querySelectorAll(".session-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.id === state.currentSessionId);
  });
}

async function loadSessionHistory(sessionId) {
  state.currentSessionId = sessionId;
  renderSessionsHighlight();

  const res = await fetch(`${API_BASE}/history/${sessionId}`);
  const messages = await res.json();

  el.chatFeed.innerHTML = "";
  messages.forEach((m) => {
    const meta = m.role === "assistant" && m.model ? `${m.provider} / ${m.model}` : "";
    appendMessageBubble(m.role, m.content, meta);
  });
}

async function loadStats() {
  const res = await fetch(`${API_BASE}/stats`);
  const stats = await res.json();

  el.statTotalTokens.textContent = stats.grand_total_tokens.toLocaleString("pt-BR");
  el.statTotalReqs.textContent = stats.grand_total_requests;

  el.statsByModel.innerHTML = "";
  stats.by_model.forEach((item) => {
    const li = document.createElement("li");
    li.textContent = `${item.provider}/${item.model}: ${item.total_tokens} tok (${item.total_requests}x)`;
    el.statsByModel.appendChild(li);
  });
}

async function loadPresets() {
  const res = await fetch(`${API_BASE}/presets`);
  state.presets = await res.json();

  el.selectPreset.innerHTML = '<option value="">-- Carregar Preset --</option>';
  state.presets.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    el.selectPreset.appendChild(opt);
  });
}

async function savePreset() {
  const name = el.inputPresetName.value.trim();
  const system_prompt = el.textareaSystemPrompt.value.trim();
  if (!name || !system_prompt) return alert("Preencha o nome e o texto do preset.");

  await fetch(`${API_BASE}/presets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, system_prompt }),
  });
  await loadPresets();
}

async function deletePreset() {
  const presetId = el.selectPreset.value;
  if (!presetId) return;

  await fetch(`${API_BASE}/presets/${presetId}`, { method: "DELETE" });
  el.inputPresetName.value = "";
  await loadPresets();
}

// ---------------------------------------------------------------------------
// ENVIO DE MENSAGEM (STREAMING SSE E MODO COMPLETO JSON)
// ---------------------------------------------------------------------------

async function handleSendMessage(e) {
  e.preventDefault();
  if (state.isGenerating) return;

  const userMessage = el.inputMessage.value.trim();
  if (!userMessage) return;

  const provider = el.selectProvider.value;
  const model = el.inputCustomModel.value.trim() || el.selectModel.value;
  const systemPrompt = el.textareaSystemPrompt.value.trim() || null;
  const historyLimit = Number(el.rangeHistory.value);
  const stream = el.checkStream.checked;

  // Renderiza mensagem do usuário e limpa input
  appendMessageBubble("user", userMessage);
  el.inputMessage.value = "";
  setGenerating(true);

  const payload = {
    session_id: state.currentSessionId,
    provider,
    model,
    user_message: userMessage,
    system_prompt: systemPrompt,
    history_limit: historyLimit,
    stream,
  };

  try {
    const response = await fetch(`${API_BASE}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.detail || `Erro HTTP ${response.status}`);
    }

    if (!stream) {
      // Modo Completo (JSON)
      const data = await response.json();
      const metaText = formatMetaText(data);
      appendMessageBubble("assistant", data.reply, metaText, data.fallback_used);
    } else {
      // Modo Streaming (SSE via ReadableStream)
      await consumeSSEStream(response);
    }

    await Promise.all([loadSessions(), loadStats()]);
  } catch (err) {
    appendMessageBubble("error", `Falha: ${err.message}`);
  } finally {
    setGenerating(false);
  }
}

async function consumeSSEStream(response) {
  const { contentEl, metaEl } = appendMessageBubble("assistant", "");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let fullText = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop(); // guarda pedaço incompleto para o próximo chunk

    for (const rawEvent of events) {
      const line = rawEvent.trim();
      if (!line.startsWith("data: ")) continue;

      const event = JSON.parse(line.slice(6));

      if (event.type === "chunk") {
        fullText += event.text;
        contentEl.textContent = fullText;
        el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
      } else if (event.type === "done") {
        metaEl.textContent = formatMetaText(event);
        if (event.fallback_used) metaEl.classList.add("fallback");
      } else if (event.type === "error") {
        throw new Error(event.detail);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// UTILITÁRIOS DE DOM
// ---------------------------------------------------------------------------

function appendMessageBubble(role, text, metaText = "", isFallback = false) {
  const wrapper = document.createElement("div");
  wrapper.className = `msg ${role}`;

  const contentEl = document.createElement("div");
  contentEl.textContent = text;
  wrapper.appendChild(contentEl);

  const metaEl = document.createElement("span");
  metaEl.className = isFallback ? "msg-meta fallback" : "msg-meta";
  metaEl.textContent = metaText;
  wrapper.appendChild(metaEl);

  el.chatFeed.appendChild(wrapper);
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;

  return { contentEl, metaEl };
}

function formatMetaText(data) {
  const tokens = data.usage ? `${data.usage.total_tokens} tokens` : "";
  const fb = data.fallback_used ? ` [FALLBACK: ${data.fallback_reason || "ativado"}]` : "";
  return `${data.provider_used} / ${data.model_used} • ${tokens}${fb}`;
}

function setGenerating(flag) {
  state.isGenerating = flag;
  el.btnSend.disabled = flag;
  el.btnSend.textContent = flag ? "Gerando..." : "Enviar";
}

init();