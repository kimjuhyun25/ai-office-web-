/* AI 비서실 dashboard — 피클 다역 오피스
 * - Google Identity Services login gate (session token in sessionStorage only)
 * - Tab 1 "비서실 지시": one-shot question + 25s polling + immediate ack
 * - Tab 2 "오피스 채팅방": 28s feed sync, three-role bubbles, meeting toggle
 * - @멘션: 칩 버튼 + 자동완성 팝업 + 말풍선/지시 목록 강조 (역할 안내)
 */
(() => {
  "use strict";

  const cfg = window.AI_OFFICE_CONFIG || {};
  const SESSION_KEY = "aioffice.session.v1";
  const CHAT_MODE_KEY = "aioffice.chat.mode";
  const CHAT_TURNS_KEY = "aioffice.chat.turns";
  const POLL_DESK_MS = 25000;
  const POLL_FEED_MS = 28000;
  const TURN_CHOICES = [4, 6, 8];

  const state = {
    session: null,
    tab: "desk",
    chatMode: readStorage(CHAT_MODE_KEY) === "meeting" ? "meeting" : "single",
    meetingTurns: TURN_CHOICES.includes(Number(readStorage(CHAT_TURNS_KEY)))
      ? Number(readStorage(CHAT_TURNS_KEY))
      : 4,
    feed: [],
    deskTimers: [],
    chatTimers: [],
    clearedAt: null,
    sending: false,
    booted: false,
  };

  // ---------------------------------------------------------------- utils

  const $ = (id) => document.getElementById(id);

  function readStorage(key) {
    try {
      return window.sessionStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      window.sessionStorage.setItem(key, value);
    } catch (error) {
      /* private mode: keep it in memory only */
    }
  }

  function removeStorage(key) {
    try {
      window.sessionStorage.removeItem(key);
    } catch (error) {
      /* ignore */
    }
  }

  function isConfigured() {
    const clientId = String(cfg.GOOGLE_CLIENT_ID || "");
    const base = String(cfg.RELAY_BASE_URL || "");
    return (
      clientId.endsWith(".apps.googleusercontent.com") &&
      !clientId.startsWith("YOUR_") &&
      /^https:\/\//.test(base) &&
      !base.includes("YOUR-SERVICE")
    );
  }

  function baseUrl() {
    return String(cfg.RELAY_BASE_URL || "").replace(/\/+$/, "");
  }

  function timeLabel(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  const ROLE = {
    pickle: { key: "pickle", name: "피클AI", initial: "피" },
    web: { key: "muse", name: "메타 뮤즈", initial: "뮤" },
    "agent-room": { key: "muse", name: "메타 뮤즈", initial: "뮤" },
  };

  function roleOf(source) {
    return ROLE[source] || ROLE.web;
  }

  function stripMeetingHeader(text) {
    return String(text || "")
      .replace(/^\s*\[자동 회의\s*\d+\s*\/\s*\d+\]\s*주제:\s*/u, "")
      .trim();
  }

  function topicOf(item) {
    if (item.topic) return item.topic;
    return stripMeetingHeader(item.message);
  }

  let toastTimer = null;
  function toast(message, isError = false) {
    const node = $("toast");
    node.textContent = message;
    node.classList.toggle("is-error", Boolean(isError));
    node.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      node.hidden = true;
    }, 4200);
  }

  function setSync(mode) {
    const dot = $("sync-dot");
    dot.classList.remove("is-live", "is-busy", "is-off");
    if (mode) dot.classList.add(mode);
    dot.title =
      mode === "is-live"
        ? "동기화됨"
        : mode === "is-busy"
        ? "동기화 중"
        : "연결 끊김";
  }

  // -------------------------------------------------------------- mentions

  const MENTIONS = [
    {
      key: "muse",
      label: "@뮤즈",
      name: "뮤즈",
      emoji: "🎨",
      role: "기획·아이디어",
      target: "muse",
      aliases: ["뮤즈", "muse"],
    },
    {
      key: "antigravity",
      label: "@Antigravity",
      name: "Antigravity",
      emoji: "🛰️",
      role: "시스템 설계·구조",
      target: "muse",
      aliases: ["antigravity"],
    },
    {
      key: "codex",
      label: "@Codex",
      name: "Codex",
      emoji: "💻",
      role: "코드·자동화",
      target: "pickle",
      aliases: ["codex"],
    },
    {
      key: "claude",
      label: "@Claude",
      name: "Claude",
      emoji: "✍️",
      role: "글쓰기·분석",
      target: "muse",
      aliases: ["claude"],
    },
    {
      key: "pickle",
      label: "@피클",
      name: "피클",
      emoji: "🥒",
      role: "실행·검증",
      target: "pickle",
      aliases: ["피클", "pickle"],
    },
    {
      key: "all",
      label: "@전체",
      name: "전체",
      emoji: "🤝",
      role: "모두 함께",
      target: "muse",
      aliases: ["전체", "모두"],
    },
  ];

  const MENTION_BY_KEY = {};
  const ALIAS_INDEX = new Map();
  MENTIONS.forEach((meta) => {
    MENTION_BY_KEY[meta.key] = meta;
    meta.aliases.forEach((alias) => ALIAS_INDEX.set(alias.toLowerCase(), meta));
  });

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  const ALIAS_ALTERNATION = Array.from(ALIAS_INDEX.keys())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");

  // @뒤의 이름. 한글 이름은 조사가 바로 붙으므로(@뮤즈에게) 경계를 두지 않고,
  // 영문 이름만 뒤에 영문·숫자가 이어지면 멘션으로 보지 않는다.
  function mentionRe() {
    return new RegExp(`@(${ALIAS_ALTERNATION})(?![A-Za-z0-9_])`, "gi");
  }

  function aliasRe(meta) {
    if (!meta._re) {
      const alternation = meta.aliases
        .slice()
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join("|");
      meta._re = new RegExp(`@(?:${alternation})(?![A-Za-z0-9_])`, "gi");
    }
    return meta._re;
  }

  function mentionMeta(alias) {
    return ALIAS_INDEX.get(String(alias || "").toLowerCase()) || null;
  }

  function mentionsIn(text) {
    const source = String(text || "");
    const found = [];
    const seen = {};
    const re = mentionRe();
    let match = re.exec(source);
    while (match) {
      const meta = mentionMeta(match[1]);
      if (meta && !seen[meta.key]) {
        seen[meta.key] = true;
        found.push(meta);
      }
      match = re.exec(source);
    }
    return found;
  }

  // 부른 AI에 맞춰 릴레이 수신자(target)를 정한다. @전체는 뮤즈가 먼저 받는다.
  function targetFor(text, fallback) {
    const found = mentionsIn(text);
    if (!found.length) return fallback || "muse";
    const executor = found.some((meta) => meta.target === "pickle");
    return executor ? "pickle" : "muse";
  }

  function mentionSummary(found) {
    return found
      .map((meta) => `${meta.label} ${meta.role}`)
      .join(" · ");
  }

  // 텍스트를 안전하게(멘션만 span) 그린다.
  function appendRichText(parent, text) {
    const source = String(text || "");
    const re = mentionRe();
    let last = 0;
    let match = re.exec(source);
    if (!match) {
      parent.textContent = source;
      return;
    }
    while (match) {
      const meta = mentionMeta(match[1]);
      if (!meta) {
        match = re.exec(source);
        continue;
      }
      if (match.index > last) {
        parent.appendChild(document.createTextNode(source.slice(last, match.index)));
      }
      const span = document.createElement("span");
      span.className = `mention mention--${meta.key}`;
      span.textContent = `@${match[1]}`;
      span.title = `${meta.label} · ${meta.role}`;
      parent.appendChild(span);
      last = match.index + match[0].length;
      match = re.exec(source);
    }
    if (last < source.length) {
      parent.appendChild(document.createTextNode(source.slice(last)));
    }
  }

  function mentionTag(meta, className) {
    const tag = document.createElement("span");
    tag.className = className;
    tag.textContent = meta.label;
    tag.title = meta.role;
    return tag;
  }

  // --------------------------------------------------- mention composers

  const composers = {};

  function setCaret(textarea, position) {
    try {
      textarea.setSelectionRange(position, position);
    } catch (error) {
      /* ignore */
    }
  }

  function fireInput(textarea) {
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function insertAtCursor(textarea, snippet) {
    const value = textarea.value || "";
    let start =
      typeof textarea.selectionStart === "number" ? textarea.selectionStart : value.length;
    let end = typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : start;
    if (start > end) {
      const swap = start;
      start = end;
      end = swap;
    }
    const before = value.slice(0, start);
    const after = value.slice(end);
    const pad = before && !/\s$/.test(before) ? " " : "";
    const insert = `${pad}${snippet}`;
    textarea.value = before + insert + after;
    setCaret(textarea, (before + insert).length);
    return textarea.value;
  }

  function activeMentionQuery(textarea) {
    const value = textarea.value || "";
    const startPos =
      typeof textarea.selectionStart === "number" ? textarea.selectionStart : value.length;
    const endPos =
      typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : startPos;
    if (startPos !== endPos) return null;
    const before = value.slice(0, startPos);
    const at = before.lastIndexOf("@");
    if (at < 0) return null;
    const token = before.slice(at + 1);
    if (/[\s\u3000]/.test(token)) return null;
    if (/[\n,;]/.test(token)) return null;
    if (token.length > 14) return null;
    return { query: token, start: at, caret: startPos };
  }

  function filterMentions(query) {
    const needle = String(query || "").trim().toLowerCase();
    if (!needle) return MENTIONS.slice();
    return MENTIONS.filter((meta) => {
      if (meta.label.toLowerCase().indexOf(needle) >= 0) return true;
      return meta.aliases.some(
        (alias) => alias.toLowerCase().indexOf(needle) >= 0
      );
    });
  }

  function buildChips(composer) {
    const bar = composer.bar;
    bar.replaceChildren();
    MENTIONS.forEach((meta) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `mention-chip mention-chip--${meta.key}`;
      chip.dataset.mention = meta.key;
      chip.title = `${meta.label} · ${meta.role}`;
      chip.setAttribute("aria-pressed", "false");

      const emoji = document.createElement("span");
      emoji.className = "mention-chip__emoji";
      emoji.textContent = meta.emoji;
      emoji.setAttribute("aria-hidden", "true");

      const label = document.createElement("span");
      label.className = "mention-chip__label";
      label.textContent = meta.label;

      chip.append(emoji, label);
      chip.addEventListener("click", () => toggleMention(composer, meta));
      bar.appendChild(chip);
    });
  }

  function markChips(composer) {
    if (!composer || !composer.bar || !composer.textarea) return;
    const found = mentionsIn(composer.textarea.value).map((meta) => meta.key);
    Array.prototype.forEach.call(composer.bar.children, (chip) => {
      const on = found.indexOf(chip.dataset.mention) >= 0;
      chip.classList.toggle("is-active", on);
      chip.setAttribute("aria-pressed", String(on));
    });
  }

  function toggleMention(composer, meta) {
    const textarea = composer.textarea;
    const value = textarea.value || "";
    const present = mentionsIn(value).some((item) => item.key === meta.key);

    if (present) {
      // 글에서 지운다. 한 번 더 누르면 취소된다는 것을 칩 색으로 보여 준다.
      textarea.value = value
        .replace(aliasRe(meta), "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/^[ \t]+/, "");
      setCaret(textarea, textarea.value.length);
    } else {
      insertAtCursor(textarea, `${meta.label} `);
    }
    closeSuggest(composer);
    fireInput(textarea);
    textarea.focus();
  }

  function closeSuggest(composer) {
    if (!composer) return;
    composer.open = false;
    composer.items = [];
    composer.index = 0;
    composer.ctx = null;
    composer.pop.hidden = true;
    composer.pop.replaceChildren();
  }

  function renderSuggest(composer) {
    const pop = composer.pop;
    pop.replaceChildren();
    composer.items.forEach((meta, index) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `mention-pop__item mention-pop__item--${meta.key}${
        index === composer.index ? " is-active" : ""
      }`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(index === composer.index));

      const mark = document.createElement("span");
      mark.className = "mention-pop__mark";
      mark.textContent = meta.emoji;
      mark.setAttribute("aria-hidden", "true");

      const label = document.createElement("span");
      label.className = "mention-pop__label";
      label.textContent = meta.label;

      const role = document.createElement("span");
      role.className = "mention-pop__role";
      role.textContent = meta.role;

      item.append(mark, label, role);
      // 입력창의 포커스를 잃지 않게 한다.
      item.addEventListener("mousedown", (event) => event.preventDefault());
      item.addEventListener("click", () => chooseSuggest(composer, meta));
      pop.appendChild(item);
    });
    pop.hidden = false;
    composer.open = true;
  }

  function syncSuggest(composer) {
    const ctx = activeMentionQuery(composer.textarea);
    if (!ctx) {
      closeSuggest(composer);
      return;
    }
    const items = filterMentions(ctx.query);
    if (!items.length) {
      closeSuggest(composer);
      return;
    }
    composer.ctx = ctx;
    composer.items = items;
    composer.index = 0;
    renderSuggest(composer);
  }

  function chooseSuggest(composer, meta) {
    const ctx = composer.ctx;
    if (!ctx) return;
    const textarea = composer.textarea;
    const value = textarea.value || "";
    const before = value.slice(0, ctx.start);
    const after = value.slice(ctx.caret);
    const pad = before && !/\s$/.test(before) ? " " : "";
    const insert = `${pad}${meta.label} `;
    textarea.value = before + insert + after;
    setCaret(textarea, (before + insert).length);
    closeSuggest(composer);
    fireInput(textarea);
    textarea.focus();
  }

  function setupComposer(barId, popId, textareaId) {
    const composer = {
      bar: $(barId),
      pop: $(popId),
      textarea: $(textareaId),
      items: [],
      index: 0,
      open: false,
      ctx: null,
    };
    if (!composer.bar || !composer.pop || !composer.textarea) return composer;

    buildChips(composer);

    composer.textarea.addEventListener("input", () => {
      syncSuggest(composer);
    });

    composer.textarea.addEventListener("keydown", (event) => {
      if (!composer.open) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        composer.index =
          (composer.index + step + composer.items.length) % composer.items.length;
        renderSuggest(composer);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        chooseSuggest(composer, composer.items[composer.index]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeSuggest(composer);
      }
    });

    composer.textarea.addEventListener("blur", () => {
      window.setTimeout(() => closeSuggest(composer), 120);
    });

    return composer;
  }

  function applyMentionUi() {
    const desk = composers.desk;
    const chat = composers.chat;
    if (!desk || !chat) return;

    markChips(desk);
    const deskFound = mentionsIn(desk.textarea.value);
    if ($("desk-hint")) {
      $("desk-hint").textContent = deskFound.length
        ? `${mentionSummary(deskFound)}에게 전달`
        : "칩을 눌러 부를 AI를 고르세요. 실행은 @피클, 기획은 @뮤즈.";
    }

    markChips(chat);
    updateChatGuide();
  }

  function updateChatGuide() {
    const chat = composers.chat;
    if (!chat || !chat.textarea || !$("chat-guide")) return;
    const found = mentionsIn(chat.textarea.value);
    const lead = found.length ? `${mentionSummary(found)}에게 전달 · ` : "";
    const meeting = state.chatMode === "meeting";
    $("chat-guide").textContent = meeting
      ? `${lead}회의는 뮤즈가 먼저 답하고 피클이 실행안으로 받아 ${state.meetingTurns}턴을 이어 갑니다.`
      : found.length
      ? `${lead}한 번 묻고 한 번 답합니다.`
      : "한 번 묻고 한 번 답합니다. @멘션으로 부르면 그 AI의 역할대로 답해요.";
  }

  // ----------------------------------------------------------------- api

  async function api(path, options = {}) {
    const { method = "GET", body, auth = true } = options;
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth && state.session) {
      headers.Authorization = `Bearer ${state.session.token}`;
    }

    let response;
    try {
      response = await fetch(`${baseUrl()}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
      });
    } catch (error) {
      setSync("is-off");
      throw new Error("서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
    }

    let data = {};
    try {
      data = await response.json();
    } catch (error) {
      data = {};
    }

    if (response.status === 401) {
      signOut("로그인이 만료됐어요. 다시 로그인해 주세요.", true);
      throw new Error("unauthorized");
    }

    if (!response.ok) {
      if (response.status === 429) {
        const wait = data.retry_after || response.headers.get("Retry-After");
        throw new Error(`요청이 너무 잦아요. ${wait || 30}초 뒤에 다시 시도해 주세요.`);
      }
      const detail = data.error || data.detail || `HTTP ${response.status}`;
      throw new Error(typeof detail === "string" ? detail : "요청을 처리하지 못했어요.");
    }

    setSync("is-live");
    return data;
  }

  // --------------------------------------------------------------- login

  function initGoogle(attempt = 0) {
    const status = $("login-status");

    if (!isConfigured()) {
      $("login-setup").hidden = false;
      status.textContent = "아직 설정이 끝나지 않았어요.";
      return;
    }

    if (!window.google || !google.accounts || !google.accounts.id) {
      if (attempt < 30) {
        window.setTimeout(() => initGoogle(attempt + 1), 300);
        return;
      }
      status.textContent = "Google 로그인을 불러오지 못했어요. 새로고침해 주세요.";
      status.classList.add("is-error");
      return;
    }

    google.accounts.id.initialize({
      client_id: cfg.GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: "popup",
    });

    google.accounts.id.renderButton($("gsi-button"), {
      type: "standard",
      theme: "outline",
      size: "large",
      shape: "pill",
      text: "signin_with",
      logo_alignment: "left",
      locale: "ko",
      width: 260,
    });

    status.textContent = "Google 계정으로 로그인해 주세요.";
  }

  async function onGoogleCredential(response) {
    const status = $("login-status");
    if (!response || !response.credential) {
      status.textContent = "로그인 정보를 받지 못했어요. 다시 시도해 주세요.";
      status.classList.add("is-error");
      return;
    }

    status.classList.remove("is-error");
    status.textContent = "확인하는 중…";

    try {
      const data = await fetch(`${baseUrl()}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: response.credential }),
        cache: "no-store",
      }).then(async (res) => {
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          const code = payload.error || `HTTP ${res.status}`;
          const message =
            code === "email_not_allowed" || code === "email_not_verified"
              ? "이 계정은 허용 목록에 없습니다."
              : code === "invalid_google_token"
              ? "Google 로그인 확인에 실패했어요. 다시 시도해 주세요."
              : `로그인하지 못했어요 (${code}).`;
          throw new Error(message);
        }
        return payload;
      });

      state.session = {
        token: data.token,
        email: data.email,
        name: data.name || "",
        expiresAt: data.expires_at,
      };
      writeStorage(SESSION_KEY, JSON.stringify(state.session));
      status.textContent = "Google 계정으로 로그인해 주세요.";
      showApp();
    } catch (error) {
      status.textContent = error.message || "로그인하지 못했어요.";
      status.classList.add("is-error");
    }
  }

  function loadSession() {
    const raw = readStorage(SESSION_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.token || !parsed.expiresAt) return null;
      if (Number(parsed.expiresAt) * 1000 <= Date.now()) return null;
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function signOut(message, isError = false) {
    stopPolling();
    state.session = null;
    state.feed = [];
    state.clearedAt = null;
    removeStorage(SESSION_KEY);
    $("app-screen").hidden = true;
    $("login-screen").hidden = false;
    const status = $("login-status");
    status.textContent = message || "로그아웃했어요.";
    status.classList.toggle("is-error", Boolean(isError));
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (error) {
        /* ignore */
      }
    }
    // The login button may never have been rendered when the page booted with
    // a live session, so build it now if the container is still empty.
    const gsi = $("gsi-button");
    if (gsi && gsi.childElementCount === 0) initGoogle();
  }

  function showApp() {
    $("login-screen").hidden = true;
    $("app-screen").hidden = false;

    const email = state.session.email || "";
    const name = state.session.name || "";
    $("user-chip").textContent = name ? `${name} · ${email}` : email;

    if (!state.booted) {
      bindEvents();
      state.booted = true;
    }
    applyChatModeUi();
    switchTab(state.tab);
  }

  // ---------------------------------------------------------------- tabs

  function switchTab(tab) {
    state.tab = tab === "chat" ? "chat" : "desk";

    const desk = $("panel-desk");
    const chat = $("panel-chat");
    const tabDesk = $("tab-desk");
    const tabChat = $("tab-chat");

    const onDesk = state.tab === "desk";
    desk.classList.toggle("is-active", onDesk);
    desk.hidden = !onDesk;
    chat.classList.toggle("is-active", !onDesk);
    chat.hidden = onDesk;

    tabDesk.classList.toggle("is-active", onDesk);
    tabChat.classList.toggle("is-active", !onDesk);
    tabDesk.setAttribute("aria-selected", String(onDesk));
    tabChat.setAttribute("aria-selected", String(!onDesk));

    stopPolling();
    if (onDesk) {
      refreshDesk();
      state.deskTimers.push(window.setInterval(refreshDesk, POLL_DESK_MS));
    } else {
      refreshFeed();
      state.chatTimers.push(window.setInterval(refreshFeed, POLL_FEED_MS));
    }
  }

  function stopPolling() {
    state.deskTimers.forEach((id) => window.clearInterval(id));
    state.chatTimers.forEach((id) => window.clearInterval(id));
    state.deskTimers = [];
    state.chatTimers = [];
  }

  // ------------------------------------------------------- desk (지시) tab

  async function refreshDesk() {
    if (!state.session) return;
    setSync("is-busy");
    try {
      const data = await api("/api/agent-chat/feed?limit=100");
      const items = (data.items || []).filter((item) => !item.meeting_id);
      items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      renderDesk(items);

      const unacked = items
        .filter((item) => item.status === "done" && item.reply && !item.acked)
        .map((item) => item.id);
      if (unacked.length) {
        // Ack only after the answers are on screen.
        window.setTimeout(() => ackItems(unacked), 80);
      }
    } catch (error) {
      if (error.message !== "unauthorized") {
        setSync("is-off");
        toast(error.message, true);
      }
    }
  }

  function renderDesk(items) {
    const list = $("desk-list");
    const fragment = document.createDocumentFragment();

    items.forEach((item) => {
      const role = roleOf(item.source);
      const called = mentionsIn(item.message);
      const accent = called.length ? called[0].key : role.key;
      const card = document.createElement("article");
      card.className = "desk-card";

      const top = document.createElement("div");
      top.className = "desk-card__top";

      if (called.length) {
        called.forEach((meta) => {
          top.appendChild(mentionTag(meta, `tag tag--${meta.key}`));
        });
      } else {
        const tag = document.createElement("span");
        tag.className = `tag tag--${role.key}`;
        tag.textContent = role.name;
        top.appendChild(tag);
      }

      const stateTag = document.createElement("span");
      stateTag.className =
        item.status === "done" ? "tag tag--done" : "tag tag--wait";
      stateTag.textContent = item.status === "done" ? "답변 완료" : "답변 대기";
      top.appendChild(stateTag);

      const time = document.createElement("time");
      time.dateTime = item.created_at || "";
      time.textContent = timeLabel(item.created_at);
      top.appendChild(time);

      const question = document.createElement("p");
      question.className = "desk-q";
      appendRichText(question, stripMeetingHeader(item.message));

      const answer = document.createElement("div");
      answer.className = `desk-a is-${accent}`;

      const label = document.createElement("span");
      label.className = "desk-a__label";
      label.textContent = called.length ? "부른 AI의 답변" : `${role.name}의 답변`;
      answer.appendChild(label);

      const answerText = document.createElement("p");
      if (item.status === "done" && item.reply) {
        appendRichText(answerText, item.reply);
      } else {
        answerText.className = "desk-a__wait";
        answerText.textContent = "아직 답변이 없어요. 답변이 오면 여기에 나타납니다.";
      }
      answer.appendChild(answerText);

      card.append(top, question, answer);
      fragment.appendChild(card);
    });

    list.replaceChildren(fragment);
    $("desk-count").textContent = `${items.length}건`;
    $("desk-empty").hidden = items.length > 0;
  }

  async function ackItems(ids) {
    if (!ids.length) return;
    try {
      await api("/api/muse-chat/ack", { method: "POST", body: { ids } });
    } catch (error) {
      /* the next poll retries the ack */
    }
  }

  async function sendDesk(event) {
    event.preventDefault();
    if (state.sending) return;
    const input = $("desk-input");
    const message = input.value.trim();
    if (!message) {
      toast("보낼 내용을 먼저 적어 주세요.");
      input.focus();
      return;
    }

    const target = targetFor(message, "muse");
    state.sending = true;
    $("desk-send").disabled = true;
    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: { message, target, meeting_turns: 1 },
      });
      input.value = "";
      applyMentionUi();
      toast("지시를 보냈어요. 답변이 오면 이 화면에 나타납니다.");
      refreshDesk();
    } catch (error) {
      if (error.message !== "unauthorized") toast(error.message, true);
    } finally {
      state.sending = false;
      $("desk-send").disabled = false;
    }
  }

  // ------------------------------------------------------- chat room tab

  function applyChatModeUi() {
    const meeting = state.chatMode === "meeting";

    $("mode-single").classList.toggle("is-active", !meeting);
    $("mode-meeting").classList.toggle("is-active", meeting);
    $("mode-single").setAttribute("aria-pressed", String(!meeting));
    $("mode-meeting").setAttribute("aria-pressed", String(meeting));

    $("turns-row").hidden = !meeting;
    document.querySelectorAll(".pill").forEach((pill) => {
      const active = Number(pill.dataset.turns) === state.meetingTurns;
      pill.classList.toggle("is-active", active);
      pill.setAttribute("aria-pressed", String(active));
    });

    const chip = $("chat-mode-chip");
    chip.classList.toggle("is-meeting", meeting);
    chip.textContent = meeting ? `🤝 자동 회의 ${state.meetingTurns}턴` : "💬 1회 질문";

    const input = $("chat-input");
    input.placeholder = meeting
      ? `${state.meetingTurns}턴 회의로 이어갈 주제를 적어 주세요…`
      : "예: @Codex 이 문장을 다듬어 줘";

    updateChatGuide();
  }

  function setChatMode(mode) {
    state.chatMode = mode === "meeting" ? "meeting" : "single";
    writeStorage(CHAT_MODE_KEY, state.chatMode);
    applyChatModeUi();
    updateChatStatus();
  }

  function setMeetingTurns(turns) {
    const value = Number(turns);
    if (!TURN_CHOICES.includes(value)) return;
    state.meetingTurns = value;
    writeStorage(CHAT_TURNS_KEY, String(value));
    applyChatModeUi();
    updateChatStatus();
  }

  async function refreshFeed() {
    if (!state.session) return;
    setSync("is-busy");
    try {
      const data = await api("/api/agent-chat/feed?limit=100");
      state.feed = data.items || [];
      renderChat();
      updateChatStatus();
    } catch (error) {
      if (error.message !== "unauthorized") {
        setSync("is-off");
        toast(error.message, true);
      }
    }
  }

  function renderChat() {
    const list = $("chat-list");
    const nearBottom =
      list.scrollHeight - list.scrollTop - list.clientHeight < 120;

    const visible = state.clearedAt
      ? state.feed.filter((item) => (item.created_at || "") > state.clearedAt)
      : state.feed;

    const fragment = document.createDocumentFragment();

    if (state.clearedAt) {
      const notice = document.createElement("div");
      notice.className = "chat-cleared";
      notice.textContent = "화면만 정리했어요. 기록은 서버에 그대로 있습니다. ↩️ 되돌리기로 복원할 수 있어요.";
      fragment.appendChild(notice);
    }

    if (!visible.length && !state.clearedAt) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "아직 대화가 없습니다.";
      empty.appendChild(document.createElement("br"));
      empty.appendChild(
        document.createTextNode("@멘션으로 AI를 부르거나 자동 회의를 시작해 보세요.")
      );
      fragment.appendChild(empty);
    }

    visible.forEach((item) => appendChatItem(fragment, item));

    list.replaceChildren(fragment);
    if (nearBottom) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function appendChatItem(fragment, item) {
    const meeting = Boolean(item.meeting_id);
    const maxTurns = Number(item.max_turns) || 1;
    const turn = Number(item.turn_index) || 1;
    const badgeText = meeting ? `회의 ${turn}/${maxTurns}` : "";
    const called = mentionsIn(item.message);

    if (meeting && turn > 1) {
      const relay = document.createElement("div");
      relay.className = "relay-badge";
      relay.textContent = `🤝 회의 ${turn}/${maxTurns} · ${roleOf(item.source).name}에게 전달 중`;
      relay.title = item.message || "";
      fragment.appendChild(relay);
    } else {
      appendBubble(fragment, {
        kind: "me",
        name: "나",
        initial: "나",
        text: meeting ? topicOf(item) : stripMeetingHeader(item.message),
        time: item.created_at,
        badge: badgeText,
      });
    }

    const responder = roleOf(item.source);
    if (item.status === "done" && item.reply) {
      appendBubble(fragment, {
        kind: responder.key,
        name: responder.name,
        initial: responder.initial,
        text: item.reply,
        time: item.replied_at || item.created_at,
        badge: badgeText,
        called,
      });
    } else {
      appendTyping(fragment, responder, badgeText, called);
    }
  }

  function appendCallLine(parent, called) {
    if (!called || !called.length) return;
    const line = document.createElement("span");
    line.className = "msg__call";
    line.appendChild(document.createTextNode("→ "));
    called.forEach((meta, index) => {
      if (index > 0) line.appendChild(document.createTextNode(" "));
      const chip = document.createElement("span");
      chip.className = `msg__call-chip msg__call-chip--${meta.key}`;
      chip.textContent = meta.label;
      chip.title = meta.role;
      line.appendChild(chip);
    });
    parent.appendChild(line);
  }

  function appendBubble(fragment, options) {
    const row = document.createElement("div");
    row.className = `msg msg--${options.kind}`;

    const avatar = document.createElement("div");
    avatar.className = `avatar avatar--${options.kind}`;
    avatar.textContent = options.initial;
    avatar.setAttribute("aria-hidden", "true");

    const body = document.createElement("div");
    body.className = "msg__body";

    const meta = document.createElement("div");
    meta.className = "msg__meta";

    const name = document.createElement("span");
    name.className = "msg__name";
    name.textContent = options.name;

    const time = document.createElement("span");
    time.className = "msg__time";
    time.textContent = timeLabel(options.time);

    meta.append(name, time);
    appendCallLine(meta, options.called);

    const bubble = document.createElement("div");
    bubble.className = "bubble";

    if (options.badge) {
      const badge = document.createElement("span");
      badge.className = "msg__badge";
      badge.textContent = options.badge;
      bubble.appendChild(badge);
    }

    const text = document.createElement("div");
    text.className = "bubble__text";
    appendRichText(text, options.text || "");
    bubble.appendChild(text);

    body.append(meta, bubble);
    row.append(avatar, body);
    fragment.appendChild(row);
  }

  function appendTyping(fragment, responder, badgeText, called) {
    const row = document.createElement("div");
    row.className = `msg msg--${responder.key}`;

    const avatar = document.createElement("div");
    avatar.className = `avatar avatar--${responder.key}`;
    avatar.textContent = responder.initial;
    avatar.setAttribute("aria-hidden", "true");

    const body = document.createElement("div");
    body.className = "msg__body";

    const meta = document.createElement("div");
    meta.className = "msg__meta";
    const name = document.createElement("span");
    name.className = "msg__name";
    name.textContent = responder.name;
    const hint = document.createElement("span");
    hint.className = "msg__time";
    hint.textContent = "답변 준비 중";
    meta.append(name, hint);
    appendCallLine(meta, called);

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (badgeText) {
      const badge = document.createElement("span");
      badge.className = "msg__badge";
      badge.textContent = badgeText;
      bubble.appendChild(badge);
    }
    const typing = document.createElement("span");
    typing.className = "typing";
    typing.setAttribute("aria-label", "답변을 기다리는 중");
    typing.innerHTML = "<i></i><i></i><i></i>";
    bubble.appendChild(typing);

    body.append(meta, bubble);
    row.append(avatar, body);
    fragment.appendChild(row);
  }

  function updateChatStatus() {
    const pending = state.feed.filter((item) => item.status === "pending");
    const statusText = $("chat-status-text");

    if (pending.length) {
      const latest = pending[pending.length - 1];
      const called = mentionsIn(latest.message);
      const who = called.length
        ? called.map((meta) => meta.label).join(" · ")
        : roleOf(latest.source).name;
      statusText.textContent = `${who}의 다음 답변을 기다려요.`;
    } else if (state.chatMode === "meeting") {
      statusText.textContent = `${state.meetingTurns}턴 회의를 시작할 수 있어요.`;
    } else {
      statusText.textContent = "대기 중인 질문이 없습니다.";
    }

    const banner = $("meeting-banner");
    const meetings = state.feed.filter((item) => item.meeting_id);
    if (!meetings.length) {
      banner.hidden = true;
      return;
    }
    const latestMeetingId = meetings[meetings.length - 1].meeting_id;
    const turns = meetings.filter((item) => item.meeting_id === latestMeetingId);
    const maxTurns = Number(turns[0].max_turns) || 1;
    const doneTurns = turns.filter((item) => item.status === "done").length;
    const running = turns.some((item) => item.status === "pending");
    banner.hidden = false;
    banner.textContent = running
      ? `🤝 자동 회의 ${maxTurns}턴 진행 중 · ${doneTurns}/${maxTurns}턴 완료`
      : `🤝 자동 회의 ${maxTurns}턴 완료 · ${doneTurns}/${maxTurns}턴`;
  }

  async function sendChat(event) {
    event.preventDefault();
    if (state.sending) return;
    const input = $("chat-input");
    const message = input.value.trim();
    if (!message) {
      toast("보낼 내용을 먼저 적어 주세요.");
      input.focus();
      return;
    }

    const meetingTurns = state.chatMode === "meeting" ? state.meetingTurns : 1;
    // 자동 회의는 릴레이 규칙상 뮤즈가 1턴을 맡는다. 1회 질문은 부른 AI에게.
    const target = meetingTurns > 1 ? "muse" : targetFor(message, "muse");
    state.sending = true;
    $("chat-send").disabled = true;

    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: {
          message,
          target,
          meeting_turns: meetingTurns,
        },
      });
      input.value = "";
      input.style.height = "auto";
      applyMentionUi();
      if (meetingTurns > 1) {
        state.clearedAt = null;
        $("undo-btn").disabled = true;
        toast(`자동 회의를 시작했어요. ${meetingTurns}턴이 이어집니다.`);
      } else {
        toast("질문을 보냈어요.");
      }
      await refreshFeed();
      window.setTimeout(refreshFeed, 1500);
    } catch (error) {
      if (error.message !== "unauthorized") toast(error.message, true);
    } finally {
      state.sending = false;
      $("chat-send").disabled = false;
    }
  }

  function clearChatScreen() {
    if (!state.feed.length) {
      toast("정리할 대화가 없습니다.");
      return;
    }
    state.clearedAt = new Date().toISOString();
    $("undo-btn").disabled = false;
    renderChat();
    toast("화면만 정리했어요. 기록은 서버에 남아 있습니다.");
  }

  function undoClearChat() {
    if (!state.clearedAt) return;
    state.clearedAt = null;
    $("undo-btn").disabled = true;
    renderChat();
    toast("정리하기 전 화면으로 되돌렸어요.");
  }

  // -------------------------------------------------------------- events

  function bindEvents() {
    $("tab-desk").addEventListener("click", () => switchTab("desk"));
    $("tab-chat").addEventListener("click", () => switchTab("chat"));

    composers.desk = setupComposer("desk-mention-bar", "desk-mention-pop", "desk-input");
    composers.chat = setupComposer("chat-mention-bar", "chat-mention-pop", "chat-input");
    applyMentionUi();

    [$("desk-input"), $("chat-input")].forEach((textarea) => {
      textarea.addEventListener("input", applyMentionUi);
    });

    $("desk-form").addEventListener("submit", sendDesk);
    $("chat-form").addEventListener("submit", sendChat);

    $("mode-single").addEventListener("click", () => setChatMode("single"));
    $("mode-meeting").addEventListener("click", () => setChatMode("meeting"));

    document.querySelectorAll(".pill").forEach((pill) => {
      pill.addEventListener("click", () => setMeetingTurns(pill.dataset.turns));
    });

    $("clear-btn").addEventListener("click", clearChatScreen);
    $("undo-btn").addEventListener("click", undoClearChat);

    $("logout-btn").addEventListener("click", () => signOut("로그아웃했어요."));
    $("refresh-btn").addEventListener("click", () => {
      if (state.tab === "desk") refreshDesk();
      else refreshFeed();
    });

    document.addEventListener("pointerdown", (event) => {
      ["desk", "chat"].forEach((key) => {
        const composer = composers[key];
        if (!composer || !composer.open) return;
        const target = event.target;
        if (
          composer.textarea.contains(target) ||
          composer.pop.contains(target) ||
          composer.bar.contains(target)
        ) {
          return;
        }
        closeSuggest(composer);
      });
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible" || !state.session) return;
      if (state.tab === "desk") refreshDesk();
      else refreshFeed();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        const active = document.activeElement;
        if (active === $("desk-input")) sendDesk(event);
        else if (active === $("chat-input")) sendChat(event);
      }
    });

    window.setInterval(() => {
      if (!state.session) return;
      if (Number(state.session.expiresAt) * 1000 <= Date.now()) {
        signOut("세션이 만료됐어요. 다시 로그인해 주세요.", true);
      }
    }, 60000);

    const textarea = $("chat-input");
    textarea.addEventListener("input", () => {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
    });
  }

  // ----------------------------------------------------------------- boot

  function boot() {
    state.session = loadSession();
    $("login-screen").hidden = Boolean(state.session);
    $("app-screen").hidden = !state.session;

    if (state.session) {
      showApp();
      return;
    }
    initGoogle();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
