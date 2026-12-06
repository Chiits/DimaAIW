"use strict";

/* ==========================================================================
   Local AI Gateway — frontend
   Contratos preservados: API_BASE, endpoints, payloads, SSE (chunk/done/error),
   sessões, histórico, presets e estatísticas.
   ========================================================================== */

const API_BASE = "http://127.0.0.1:8000/api";

const PREFS_KEY = "local-ai-gateway:prefs:v1";
const HEALTH_INTERVAL_MS = 30000;
const INPUT_MAX_HEIGHT = 200;

const PROVIDER_LABELS = {
  openrouter: "OpenRouter",
  gemini: "Google Gemini",
  nvidia: "NVIDIA NIM",
  groq: "Groq",
};

const EXAMPLE_PROMPTS = [
  "Explique como funciona o CORS.",
  "Resuma este texto em 5 tópicos:",
  "Revise meu código Python e aponte problemas.",
];

function newSessionId() {
  return `chat_${Date.now()}`;
}

const state = {
  currentSessionId: newSessionId(),
  providers: {},
  presets: [],
  isGenerating: false,
};

// Referências do DOM
const $ = (id) => document.getElementById(id);

const el = {
  appLayout: document.querySelector(".app-layout"),
  sidebar: $("sidebar"),
  sidebarBackdrop: $("sidebar-backdrop"),
  btnToggleSidebar: $("btn-toggle-sidebar"),
  connStatus: $("conn-status"),
  connLabel: $("conn-label"),
  btnNewChat: $("btn-new-chat"),
  sessionsList: $("sessions-list"),
  btnRefreshStats: $("btn-refresh-stats"),
  statTotalTokens: $("stat-total-tokens"),
  statTotalReqs: $("stat-total-reqs"),
  statsByModel: $("stats-by-model"),
  selectProvider: $("select-provider"),
  selectModel: $("select-model"),
  inputCustomModel: $("input-custom-model"),
  rangeHistory: $("range-history"),
  labelHistoryLimit: $("label-history-limit"),
  badgeIsolated: $("badge-isolated"),
  btnToggleSystem: $("btn-toggle-system"),
  btnClearHistory: $("btn-clear-history"),
  systemPanel: $("system-panel"),
  selectPreset: $("select-preset"),
  inputPresetName: $("input-preset-name"),
  btnSavePreset: $("btn-save-preset"),
  btnDeletePreset: $("btn-delete-preset"),
  textareaSystemPrompt: $("textarea-system-prompt"),
  chatFeed: $("chat-feed"),
  chatForm: $("chat-form"),
  inputMessage: $("input-message"),
  checkStream: $("check-stream"),
  btnSend: $("btn-send"),
  btnSendLabel: document.querySelector("#btn-send .btn-label"),
  toastStack: $("toast-stack"),
};

// ---------------------------------------------------------------------------
// PREFERÊNCIAS LOCAIS (apenas conveniência de interface, ficam no navegador)
// ---------------------------------------------------------------------------

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...loadPrefs(), ...patch }));
  } catch {
    /* armazenamento indisponível: segue sem persistir */
  }
}

// ---------------------------------------------------------------------------
// FEEDBACK: TOASTS E STATUS DE CONEXÃO
// ---------------------------------------------------------------------------

function toast(message, type = "info", duration = 4200) {
  const duplicate = [...el.toastStack.children].some(
    (t) => t.textContent === message && !t.classList.contains("leaving")
  );
  if (duplicate) return;

  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.setAttribute("role", type === "error" ? "alert" : "status");
  node.textContent = message;
  el.toastStack.appendChild(node);

  setTimeout(() => {
    node.classList.add("leaving");
    node.addEventListener("animationend", () => node.remove(), { once: true });
    setTimeout(() => node.remove(), 400);
  }, duration);
}

function reportError(err) {
  toast(err && err.message ? err.message : String(err), "error", 6000);
}

const CONNECTION_LABELS = {
  checking: "Conectando…",
  online: "Backend conectado",
  degraded: "Banco indisponível",
  offline: "Backend offline",
};

function setConnection(name) {
  el.connStatus.dataset.state = name;
  el.connLabel.textContent = CONNECTION_LABELS[name] || name;
}

async function checkHealth() {
  try {
    const res = await fetch(`${API_BASE}/health`);
    setConnection(res.ok ? "online" : "degraded");
  } catch {
    setConnection("offline");
  }
}

// Wrapper de fetch: mesmos endpoints, erros legíveis
function extractDetail(data, status) {
  if (!data || data.detail == null) return `Erro HTTP ${status}`;
  if (typeof data.detail === "string") return data.detail;
  if (Array.isArray(data.detail)) {
    return data.detail.map((d) => d.msg || JSON.stringify(d)).join("; ");
  }
  return JSON.stringify(data.detail);
}

async function apiFetch(path, options = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, options);
  } catch {
    setConnection("offline");
    throw new Error("Não foi possível conectar ao backend em 127.0.0.1:8000. Ele está em execução?");
  }

  if (!response.ok) {
    const errData = await response.json().catch(() => ({}));
    throw new Error(extractDetail(errData, response.status));
  }

  setConnection("online");
  return response;
}

// ---------------------------------------------------------------------------
// INICIALIZAÇÃO
// ---------------------------------------------------------------------------

async function init() {
  bindEvents();
  restoreStaticPrefs();
  showEmptyState();
  setConnection("checking");
  checkHealth();
  setInterval(checkHealth, HEALTH_INTERVAL_MS);
  await Promise.allSettled([loadProviders(), loadSessions(), loadStats(), loadPresets()]);
}

function bindEvents() {
  // Troca de provedor atualiza lista de modelos favoritos
  el.selectProvider.addEventListener("change", () => {
    updateModelOptions();
    savePrefs({ provider: el.selectProvider.value, model: el.selectModel.value });
  });

  el.selectModel.addEventListener("change", () => savePrefs({ model: el.selectModel.value }));
  el.inputCustomModel.addEventListener("input", () =>
    savePrefs({ customModel: el.inputCustomModel.value })
  );

  // Slider de histórico (0 = Modo Pergunta Isolada)
  el.rangeHistory.addEventListener("input", () => {
    syncHistoryControl();
    savePrefs({ historyLimit: Number(el.rangeHistory.value) });
  });

  el.checkStream.addEventListener("change", () => savePrefs({ stream: el.checkStream.checked }));

  // Nova conversa, limpar memória, estatísticas
  el.btnNewChat.addEventListener("click", startNewChat);
  el.btnClearHistory.addEventListener("click", clearHistory);
  el.btnRefreshStats.addEventListener("click", loadStats);

  // Painel de System Prompt e Presets
  el.btnToggleSystem.addEventListener("click", () => {
    const hidden = el.systemPanel.classList.toggle("hidden");
    el.btnToggleSystem.setAttribute("aria-expanded", String(!hidden));
  });

  el.textareaSystemPrompt.addEventListener("input", () => {
    syncSystemIndicator();
    savePrefs({ systemPrompt: el.textareaSystemPrompt.value });
  });

  el.selectPreset.addEventListener("change", () => {
    const selectedId = Number(el.selectPreset.value);
    const preset = state.presets.find((p) => p.id === selectedId);
    if (preset) {
      el.textareaSystemPrompt.value = preset.system_prompt;
      el.inputPresetName.value = preset.name;
      syncSystemIndicator();
      savePrefs({ systemPrompt: preset.system_prompt });
    }
  });

  el.btnSavePreset.addEventListener("click", savePreset);
  el.btnDeletePreset.addEventListener("click", deletePreset);

  // Envio de mensagem (Submit e tecla Enter)
  el.chatForm.addEventListener("submit", handleSendMessage);
  el.inputMessage.addEventListener("input", autosizeInput);
  el.inputMessage.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      el.chatForm.requestSubmit();
    }
  });

  // Menu lateral em telas pequenas
  el.btnToggleSidebar.addEventListener("click", () => {
    setSidebarOpen(!el.appLayout.classList.contains("sidebar-open"));
  });
  el.sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setSidebarOpen(false);
  });
}

function restoreStaticPrefs() {
  const prefs = loadPrefs();

  if (Number.isInteger(prefs.historyLimit)) {
    const min = Number(el.rangeHistory.min);
    const max = Number(el.rangeHistory.max);
    el.rangeHistory.value = String(Math.min(max, Math.max(min, prefs.historyLimit)));
  }
  if (typeof prefs.stream === "boolean") el.checkStream.checked = prefs.stream;
  if (typeof prefs.systemPrompt === "string") el.textareaSystemPrompt.value = prefs.systemPrompt;
  if (typeof prefs.customModel === "string") el.inputCustomModel.value = prefs.customModel;

  syncHistoryControl();
  syncSystemIndicator();
}

function syncHistoryControl() {
  const val = Number(el.rangeHistory.value);
  const min = Number(el.rangeHistory.min);
  const max = Number(el.rangeHistory.max);
  el.labelHistoryLimit.textContent = val;
  el.badgeIsolated.classList.toggle("hidden", val !== 0);
  el.rangeHistory.style.setProperty("--fill", `${((val - min) / (max - min)) * 100}%`);
}

function syncSystemIndicator() {
  el.btnToggleSystem.classList.toggle("has-value", el.textareaSystemPrompt.value.trim() !== "");
}

function autosizeInput() {
  el.inputMessage.style.height = "auto";
  el.inputMessage.style.height = `${Math.min(el.inputMessage.scrollHeight, INPUT_MAX_HEIGHT)}px`;
}

function setSidebarOpen(open) {
  el.appLayout.classList.toggle("sidebar-open", open);
  el.btnToggleSidebar.setAttribute("aria-expanded", String(open));
}

function guardBusy() {
  if (!state.isGenerating) return false;
  toast("Aguarde a resposta terminar antes de continuar.");
  return true;
}

// ---------------------------------------------------------------------------
// CARREGAMENTO DE DADOS DO BACKEND
// ---------------------------------------------------------------------------

function providerLabel(key) {
  return PROVIDER_LABELS[key] || key;
}

async function loadProviders() {
  let loaded = false;
  try {
    const res = await apiFetch("/providers");
    state.providers = await res.json();
    loaded = true;
  } catch (err) {
    state.providers = {};
    reportError(err);
  }

  const prefs = loadPrefs();
  const keys = Object.keys(state.providers);
  el.selectProvider.replaceChildren();

  if (!keys.length) {
    const opt = new Option("Nenhum provedor ativo", "");
    opt.disabled = true;
    el.selectProvider.add(opt);
    if (loaded) {
      toast("Nenhum provedor ativo. Adicione ao menos uma chave de API no .env do backend.", "error", 7000);
    }
  } else {
    keys.forEach((provider) => el.selectProvider.add(new Option(providerLabel(provider), provider)));
    if (prefs.provider && state.providers[prefs.provider]) {
      el.selectProvider.value = prefs.provider;
    }
  }

  updateModelOptions(prefs.model);
}

function updateModelOptions(preferredModel) {
  const provider = el.selectProvider.value;
  const models = state.providers[provider] || [];
  el.selectModel.replaceChildren();

  if (!models.length) {
    const text = provider ? "Sem favoritos: use o ID customizado" : "—";
    const opt = new Option(text, "");
    opt.disabled = true;
    el.selectModel.add(opt);
    return;
  }

  models.forEach((model) => el.selectModel.add(new Option(model, model)));
  if (preferredModel && models.includes(preferredModel)) {
    el.selectModel.value = preferredModel;
  }
}

function formatSessionDate(raw) {
  if (!raw) return "";
  // O SQLite grava CURRENT_TIMESTAMP em UTC, no formato "AAAA-MM-DD HH:MM:SS"
  const date = new Date(`${String(raw).replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return String(raw);
  return date.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function loadSessions() {
  let sessions;
  try {
    const res = await apiFetch("/sessions");
    sessions = await res.json();
  } catch (err) {
    reportError(err);
    return;
  }

  el.sessionsList.replaceChildren();

  if (!sessions.length) {
    const empty = document.createElement("li");
    empty.className = "list-empty";
    empty.textContent = "Nenhuma conversa salva ainda.";
    el.sessionsList.appendChild(empty);
    return;
  }

  sessions.forEach((s) => {
    const li = document.createElement("li");
    li.className = "session-item";
    li.dataset.id = s.session_id;
    li.tabIndex = 0;
    li.setAttribute("role", "button");

    const info = document.createElement("div");
    info.className = "session-info";

    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = s.title;
    title.title = s.title;

    const date = document.createElement("span");
    date.className = "session-date";
    date.textContent = formatSessionDate(s.created_at);

    info.append(title, date);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn session-del";
    delBtn.textContent = "×";
    delBtn.title = "Excluir conversa";
    delBtn.setAttribute("aria-label", `Excluir conversa ${s.title}`);
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteSession(s.session_id);
    });

    li.addEventListener("click", () => loadSessionHistory(s.session_id));
    li.addEventListener("keydown", (e) => {
      if (e.target !== li) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        loadSessionHistory(s.session_id);
      }
    });

    li.append(info, delBtn);
    el.sessionsList.appendChild(li);
  });

  renderSessionsHighlight();
}

function renderSessionsHighlight() {
  document.querySelectorAll(".session-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.id === state.currentSessionId);
  });
}

async function deleteSession(sessionId) {
  if (guardBusy()) return;
  if (!confirm("Excluir esta conversa e todas as suas mensagens?")) return;

  try {
    await apiFetch(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (state.currentSessionId === sessionId) {
      state.currentSessionId = newSessionId();
      clearFeed();
    }
    await loadSessions();
  } catch (err) {
    reportError(err);
  }
}

async function loadSessionHistory(sessionId) {
  if (guardBusy()) return;

  try {
    const res = await apiFetch(`/history/${encodeURIComponent(sessionId)}`);
    const messages = await res.json();

    state.currentSessionId = sessionId;
    renderSessionsHighlight();

    el.chatFeed.replaceChildren();
    if (!messages.length) showEmptyState();

    messages.forEach((m) => {
      const meta =
        m.role === "assistant" && m.model ? { provider: m.provider, model: m.model } : null;
      appendMessageBubble(m.role, m.content, meta);
    });
    scrollToBottom();
    setSidebarOpen(false);
  } catch (err) {
    reportError(err);
  }
}

async function loadStats() {
  el.btnRefreshStats.classList.add("spinning");
  try {
    const res = await apiFetch("/stats");
    const stats = await res.json();

    el.statTotalTokens.textContent = Number(stats.grand_total_tokens).toLocaleString("pt-BR");
    el.statTotalReqs.textContent = Number(stats.grand_total_requests).toLocaleString("pt-BR");

    el.statsByModel.replaceChildren();

    if (!stats.by_model.length) {
      const empty = document.createElement("li");
      empty.className = "list-empty";
      empty.style.padding = "0";
      empty.textContent = "Nenhum consumo registrado ainda.";
      el.statsByModel.appendChild(empty);
      return;
    }

    const maxTokens = Math.max(...stats.by_model.map((item) => item.total_tokens), 1);

    stats.by_model.forEach((item) => {
      const li = document.createElement("li");

      const row = document.createElement("div");
      row.className = "stat-row";

      const name = document.createElement("span");
      name.className = "stat-name";
      name.textContent = `${item.provider}/${item.model}`;
      name.title = `${item.provider}/${item.model}`;

      const value = document.createElement("span");
      value.className = "stat-value";
      value.textContent = `${item.total_tokens.toLocaleString("pt-BR")} tok (${item.total_requests}x)`;

      row.append(name, value);

      const bar = document.createElement("div");
      bar.className = "stat-bar";
      const fill = document.createElement("i");
      fill.style.width = `${Math.max(2, (item.total_tokens / maxTokens) * 100)}%`;
      bar.appendChild(fill);

      li.append(row, bar);
      el.statsByModel.appendChild(li);
    });
  } catch (err) {
    reportError(err);
  } finally {
    el.btnRefreshStats.classList.remove("spinning");
  }
}

async function loadPresets(selectName = null) {
  try {
    const res = await apiFetch("/presets");
    state.presets = await res.json();
  } catch (err) {
    reportError(err);
    return;
  }

  el.selectPreset.replaceChildren();
  el.selectPreset.add(new Option("-- Carregar Preset --", ""));
  state.presets.forEach((p) => el.selectPreset.add(new Option(p.name, String(p.id))));

  if (selectName) {
    const saved = state.presets.find((p) => p.name === selectName);
    if (saved) el.selectPreset.value = String(saved.id);
  }
}

async function savePreset() {
  const name = el.inputPresetName.value.trim();
  const system_prompt = el.textareaSystemPrompt.value.trim();
  if (!name || !system_prompt) {
    toast("Preencha o nome e o texto do preset.", "error");
    return;
  }

  try {
    await apiFetch("/presets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, system_prompt }),
    });
    await loadPresets(name);
    toast(`Preset "${name}" salvo.`, "success");
  } catch (err) {
    reportError(err);
  }
}

async function deletePreset() {
  const presetId = el.selectPreset.value;
  if (!presetId) {
    toast("Selecione um preset para excluir.");
    return;
  }
  if (!confirm("Excluir o preset selecionado?")) return;

  try {
    await apiFetch(`/presets/${presetId}`, { method: "DELETE" });
    el.inputPresetName.value = "";
    await loadPresets();
    toast("Preset excluído.", "success");
  } catch (err) {
    reportError(err);
  }
}

// ---------------------------------------------------------------------------
// CONVERSA: NOVA, LIMPAR
// ---------------------------------------------------------------------------

function startNewChat() {
  if (guardBusy()) return;
  state.currentSessionId = newSessionId();
  clearFeed();
  renderSessionsHighlight();
  setSidebarOpen(false);
  el.inputMessage.focus();
}

async function clearHistory() {
  if (guardBusy()) return;
  if (!confirm("Apagar as mensagens desta conversa? O consumo de tokens já registrado é preservado.")) {
    return;
  }

  try {
    const res = await apiFetch(`/history/${encodeURIComponent(state.currentSessionId)}`, {
      method: "DELETE",
    });
    const data = await res.json();
    clearFeed();
    toast(`${data.deleted_messages ?? 0} mensagem(ns) removida(s).`, "success");
  } catch (err) {
    reportError(err);
  }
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

  if (!provider) {
    toast("Nenhum provedor ativo. Adicione ao menos uma chave de API no .env do backend.", "error");
    return;
  }
  if (!model) {
    toast("Escolha um modelo na lista ou digite um ID customizado.", "error");
    return;
  }

  // Renderiza mensagem do usuário, limpa o campo e mostra o indicador de resposta
  appendMessageBubble("user", userMessage);
  el.inputMessage.value = "";
  autosizeInput();
  setGenerating(true);

  const pending = appendAssistantPlaceholder();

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
    const response = await apiFetch("/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!stream) {
      // Modo Completo (JSON)
      const data = await response.json();
      completeAssistantBubble(pending, data.reply, metaFromResult(data));
    } else {
      // Modo Streaming (SSE via ReadableStream)
      await consumeSSEStream(response, pending);
    }
  } catch (err) {
    // Sem texto recebido: descarta o balão vazio. Com texto parcial: mantém.
    if (!pending.wrapper._raw) pending.wrapper.remove();
    else pending.wrapper.classList.remove("pending");
    appendMessageBubble("error", `Falha: ${err.message}`);
  } finally {
    setGenerating(false);
    el.inputMessage.focus();
  }

  // A pergunta já foi gravada pelo backend mesmo em caso de falha
  await Promise.all([loadSessions(), loadStats()]);
}

async function consumeSSEStream(response, bubble) {
  const { wrapper, contentEl, metaEl } = bubble;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let fullText = "";
  let finished = false;
  let rafId = null;

  // Renderiza no máximo uma vez por quadro, mesmo com chunks muito frequentes
  const render = () => {
    rafId = null;
    const stick = isNearBottom();
    setBubbleContent(wrapper, contentEl, fullText);
    if (stick) scrollToBottom();
  };
  const scheduleRender = () => {
    if (rafId === null) rafId = requestAnimationFrame(render);
  };

  const handleEvent = (event) => {
    if (event.type === "chunk") {
      fullText += event.text;
      scheduleRender();
    } else if (event.type === "done") {
      finished = true;
      renderMeta(metaEl, metaFromResult(event));
    } else if (event.type === "error") {
      throw new Error(event.detail);
    }
  };

  const processRawEvent = (rawEvent) => {
    const line = rawEvent.trim();
    if (!line.startsWith("data:")) return;

    let event;
    try {
      event = JSON.parse(line.slice(5).trim());
    } catch {
      return; // evento malformado: ignora
    }
    handleEvent(event);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop(); // guarda pedaço incompleto para o próximo chunk

      for (const rawEvent of events) processRawEvent(rawEvent);
    }

    buffer += decoder.decode();
    if (buffer.trim()) processRawEvent(buffer);

    if (!finished && !fullText) {
      throw new Error("A conexão foi encerrada antes de a resposta chegar.");
    }
  } finally {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    const stick = isNearBottom();
    if (fullText) {
      setBubbleContent(wrapper, contentEl, fullText);
    } else if (finished) {
      contentEl.textContent = "O modelo retornou uma resposta vazia.";
      contentEl.classList.add("is-empty");
    }
    wrapper.classList.remove("pending");
    if (stick) scrollToBottom();
  }
}

// ---------------------------------------------------------------------------
// MENSAGENS: DOM
// ---------------------------------------------------------------------------

function metaFromResult(data) {
  return {
    provider: data.provider_used,
    model: data.model_used,
    totalTokens: data.usage ? data.usage.total_tokens : null,
    fallback: Boolean(data.fallback_used),
    fallbackReason: data.fallback_reason || "",
  };
}

function renderMeta(metaEl, meta) {
  metaEl.replaceChildren();
  metaEl.classList.toggle("fallback", Boolean(meta && meta.fallback));
  if (!meta) return;

  if (meta.provider || meta.model) {
    const span = document.createElement("span");
    span.className = "meta-model";
    span.textContent = [meta.provider, meta.model].filter(Boolean).join(" / ");
    metaEl.appendChild(span);
  }
  if (meta.totalTokens != null) {
    const span = document.createElement("span");
    span.className = "meta-tokens";
    span.textContent = `${Number(meta.totalTokens).toLocaleString("pt-BR")} tokens`;
    metaEl.appendChild(span);
  }
  if (meta.fallback) {
    const span = document.createElement("span");
    span.className = "meta-fallback";
    span.textContent = `Fallback: ${meta.fallbackReason || "ativado"}`;
    metaEl.appendChild(span);
  }
}

function appendMessageBubble(role, text, meta = null) {
  removeEmptyState();

  const wrapper = document.createElement("article");
  wrapper.className = `msg ${role}`;

  const contentEl = document.createElement("div");
  contentEl.className = "msg-body";
  wrapper.appendChild(contentEl);

  const metaEl = document.createElement("span");
  metaEl.className = "msg-meta";

  if (role === "assistant") {
    const footer = document.createElement("div");
    footer.className = "msg-footer";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "copy-btn";
    copyBtn.textContent = "Copiar";
    copyBtn.setAttribute("aria-label", "Copiar resposta");
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(wrapper._raw || "");
      flashButton(copyBtn, ok ? "Copiado" : "Falhou");
    });

    footer.append(metaEl, copyBtn);
    wrapper.appendChild(footer);
    renderMeta(metaEl, meta);
  }

  setBubbleContent(wrapper, contentEl, text);
  el.chatFeed.appendChild(wrapper);
  scrollToBottom();

  return { wrapper, contentEl, metaEl };
}

function appendAssistantPlaceholder() {
  const bubble = appendMessageBubble("assistant", "");
  bubble.wrapper.classList.add("pending");
  bubble.contentEl.replaceChildren(createTypingIndicator());
  return bubble;
}

function completeAssistantBubble(bubble, text, meta) {
  const { wrapper, contentEl, metaEl } = bubble;
  if (text && text.trim()) {
    setBubbleContent(wrapper, contentEl, text);
  } else {
    contentEl.textContent = "O modelo retornou uma resposta vazia.";
    contentEl.classList.add("is-empty");
  }
  renderMeta(metaEl, meta);
  wrapper.classList.remove("pending");
  scrollToBottom();
}

function setBubbleContent(wrapper, contentEl, text) {
  wrapper._raw = text;
  if (wrapper.classList.contains("assistant")) {
    renderRichText(contentEl, text);
  } else {
    contentEl.textContent = text;
  }
}

function createTypingIndicator() {
  const typing = document.createElement("span");
  typing.className = "typing";
  typing.setAttribute("aria-label", "Gerando resposta");
  for (let i = 0; i < 3; i += 1) typing.appendChild(document.createElement("i"));
  return typing;
}

// ---------------------------------------------------------------------------
// RENDERIZAÇÃO DE TEXTO RICO (seguro: tudo via textContent, sem innerHTML)
// Suporta blocos ``` com cópia, `código inline` e **negrito**.
// ---------------------------------------------------------------------------

const FENCE_RE = /```([\w+#.-]*)[^\S\n]*\n?([\s\S]*?)(?:```|$)/g;
const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;

function renderRichText(target, text) {
  const fragment = document.createDocumentFragment();
  let last = 0;
  let match;

  FENCE_RE.lastIndex = 0;
  while ((match = FENCE_RE.exec(text)) !== null) {
    appendInlineText(fragment, text.slice(last, match.index).replace(/\n$/, ""));
    fragment.appendChild(buildCodeBlock(match[1], match[2].replace(/\n$/, "")));
    last = match.index + match[0].length;
    if (text[last] === "\n") last += 1; // pula a quebra logo após o fechamento
  }
  appendInlineText(fragment, text.slice(last));

  target.replaceChildren(fragment);
}

function appendInlineText(parent, text) {
  if (!text) return;

  text.split(INLINE_RE).forEach((part) => {
    if (!part) return;
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      const code = document.createElement("code");
      code.className = "inline-code";
      code.textContent = part.slice(1, -1);
      parent.appendChild(code);
    } else if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      parent.appendChild(strong);
    } else {
      parent.appendChild(document.createTextNode(part));
    }
  });
}

function buildCodeBlock(lang, code) {
  const block = document.createElement("div");
  block.className = "code-block";

  const head = document.createElement("div");
  head.className = "code-head";

  const label = document.createElement("span");
  label.textContent = lang || "código";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "copy-btn";
  copyBtn.textContent = "Copiar";
  copyBtn.setAttribute("aria-label", "Copiar código");
  copyBtn.addEventListener("click", async () => {
    const ok = await copyText(code);
    flashButton(copyBtn, ok ? "Copiado" : "Falhou");
  });

  head.append(label, copyBtn);

  const pre = document.createElement("pre");
  const codeEl = document.createElement("code");
  codeEl.textContent = code;
  pre.appendChild(codeEl);

  block.append(head, pre);
  return block;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback para contextos sem a Clipboard API (ex.: arquivo aberto via file://)
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function flashButton(button, text) {
  const original = button.textContent;
  button.textContent = text;
  setTimeout(() => {
    button.textContent = original;
  }, 1400);
}

// ---------------------------------------------------------------------------
// ESTADO VAZIO E ROLAGEM
// ---------------------------------------------------------------------------

function showEmptyState() {
  if (el.chatFeed.querySelector(".msg") || $("empty-state")) return;

  const wrap = document.createElement("div");
  wrap.id = "empty-state";
  wrap.className = "empty-state";
  wrap.innerHTML = `
    <span class="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32" width="22" height="22"><path d="M16 5l3.2 7.8L27 16l-7.8 3.2L16 27l-3.2-7.8L5 16l7.8-3.2z" fill="currentColor"></path></svg>
    </span>
    <h2>Nova conversa</h2>
    <p>Escolha provedor e modelo na barra acima e envie a primeira mensagem. Suas chaves permanecem no backend local.</p>
    <div class="suggestions"></div>
  `;

  const box = wrap.querySelector(".suggestions");
  EXAMPLE_PROMPTS.forEach((prompt) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.textContent = prompt;
    chip.addEventListener("click", () => {
      el.inputMessage.value = prompt;
      autosizeInput();
      el.inputMessage.focus();
    });
    box.appendChild(chip);
  });

  el.chatFeed.appendChild(wrap);
}

function removeEmptyState() {
  const node = $("empty-state");
  if (node) node.remove();
}

function clearFeed() {
  el.chatFeed.replaceChildren();
  showEmptyState();
}

function isNearBottom() {
  const feed = el.chatFeed;
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
}

function scrollToBottom() {
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
}


function setGenerating(flag) {
  state.isGenerating = flag;
  el.btnSend.disabled = flag;
  el.btnSend.classList.toggle("is-loading", flag);
  el.btnSendLabel.textContent = flag ? "Gerando…" : "Enviar";
  el.chatFeed.setAttribute("aria-busy", String(flag));
}

init();
