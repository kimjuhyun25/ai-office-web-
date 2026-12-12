/* AI 비서실 dashboard
 * - Google Identity Services login gate (session token in sessionStorage only)
 * - Tab 1 "비서실 지시": one-shot question + 25s polling + immediate ack
 * - Tab 2 "에이전트 채팅방": 28s feed sync, three-role bubbles, meeting toggle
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
    target: "muse",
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

  function setTarget(target) {
    state.target = target === "pickle" ? "pickle" : "muse";
    document.querySelectorAll(".target__btn").forEach((button) => {
      const active = button.dataset.target === state.target;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    $("desk-input").placeholder =
      state.target === "pickle"
        ? "피클AI에게 지시할 내용을 적어 주세요…"
        : "메타 뮤즈에게 지시할 내용을 적어 주세요…";
    $("desk-hint").textContent =
      state.target === "pickle"
        ? "실행·브라우저·메일·일정은 피클에게."
        : "기획·아이디어·문구는 뮤즈에게.";
  }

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
      const card = document.createElement("article");
      card.className = "desk-card";

      const top = document.createElement("div");
      top.className = "desk-card__top";

      const tag = document.createElement("span");
      tag.className = `tag tag--${role.key}`;
      tag.textContent = role.name;
      top.appendChild(tag);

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
      question.textContent = stripMeetingHeader(item.message);

      const answer = document.createElement("div");
      answer.className = `desk-a is-${role.key}`;

      const label = document.createElement("span");
      label.className = "desk-a__label";
      label.textContent = `${role.name}의 답변`;
      answer.appendChild(label);

      const answerText = document.createElement("p");
      if (item.status === "done" && item.reply) {
        answerText.textContent = item.reply;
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

    state.sending = true;
    $("desk-send").disabled = true;
    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: { message, target: state.target, meeting_turns: 1 },
      });
      input.value = "";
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
      : "메타 뮤즈에게 물어볼 내용을 적어 주세요…";

    $("chat-guide").textContent = meeting
      ? `주제를 보내면 뮤즈가 먼저 답하고, 피클이 실행안으로 받아 ${state.meetingTurns}턴을 이어 갑니다. 중간 답변은 배지로 접혀 보입니다.`
      : "한 번 묻고 한 번 답합니다. 회의를 켜면 뮤즈와 피클이 번갈아 답합니다.";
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
      empty.innerHTML =
        "아직 대화가 없습니다.<br />아래에서 1회 질문을 보내거나 자동 회의를 시작해 보세요.";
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
      });
    } else {
      appendTyping(fragment, responder, badgeText);
    }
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

    const bubble = document.createElement("div");
    bubble.className = "bubble";

    if (options.badge) {
      const badge = document.createElement("span");
      badge.className = "msg__badge";
      badge.textContent = options.badge;
      bubble.appendChild(badge);
    }

    const text = document.createElement("div");
    text.textContent = options.text || "";
    bubble.appendChild(text);

    body.append(meta, bubble);
    row.append(avatar, body);
    fragment.appendChild(row);
  }

  function appendTyping(fragment, responder, badgeText) {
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
      const responder = roleOf(latest.source);
      statusText.textContent = `${responder.name}의 다음 답변을 기다려요.`;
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
    state.sending = true;
    $("chat-send").disabled = true;

    try {
      await api("/api/muse-chat/send", {
        method: "POST",
        body: {
          message,
          target: "muse",
          meeting_turns: meetingTurns,
        },
      });
      input.value = "";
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

    document.querySelectorAll(".target__btn").forEach((button) => {
      button.addEventListener("click", () => setTarget(button.dataset.target));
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
