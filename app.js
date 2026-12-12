(() => {
  const cfg = window.AI_OFFICE_CONFIG || {};
  const RELAY_BASE = (cfg.RELAY_BASE_URL || "").replace(/\/+$/, "");
  const CLIENT_ID = cfg.GOOGLE_CLIENT_ID || "";

  const TOKEN_KEY = "ai_office_token";
  const EMAIL_KEY = "ai_office_email";
  const MODE_KEY = "ai_office_mode";
  const TURNS_KEY = "ai_office_turns";

  let directiveTarget = "pickle";
  let roomMode = sessionStorage.getItem(MODE_KEY) || "single";
  let meetingTurns = Number(sessionStorage.getItem(TURNS_KEY) || "4");
  if (![4, 6, 8].includes(meetingTurns)) meetingTurns = 4;

  let hiddenIds = new Set();
  let directiveTimer = null;
  let roomTimer = null;

  const $ = (id) => document.getElementById(id);

  function getToken() {
    return sessionStorage.getItem(TOKEN_KEY) || "";
  }

  function logout(msg) {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    if (directiveTimer) clearInterval(directiveTimer);
    if (roomTimer) clearInterval(roomTimer);
    $("app-screen").classList.add("hidden");
    $("login-screen").classList.remove("hidden");
    if (msg) {
      $("login-error").textContent = msg;
      $("login-error").classList.remove("hidden");
    }
  }

  async function api(path, options = {}) {
    const token = getToken();
    const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(`${RELAY_BASE}${path}`, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
      throw new Error("Unauthorized");
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(errText || `HTTP ${res.status}`);
    }
    return res.json();
  }

  async function handleGoogleCredential(response) {
    try {
      $("login-error").classList.add("hidden");
      const res = await fetch(`${RELAY_BASE}/api/auth/google`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: response.credential })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.detail || "로그인에 실패했습니다.");
      }
      const data = await res.json();
      sessionStorage.setItem(TOKEN_KEY, data.token);
      sessionStorage.setItem(EMAIL_KEY, data.email || "");
      enterApp();
    } catch (err) {
      $("login-error").textContent = err.message;
      $("login-error").classList.remove("hidden");
    }
  }

  function initGoogleButton() {
    if (!window.google || !window.google.accounts || !CLIENT_ID || CLIENT_ID.startsWith("YOUR_")) {
      $("login-error").textContent = "config.js에 GOOGLE_CLIENT_ID와 RELAY_BASE_URL을 설정해 주세요.";
      $("login-error").classList.remove("hidden");
      return;
    }
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: handleGoogleCredential
    });
    window.google.accounts.id.renderButton($("google-btn-wrap"), {
      theme: "outline",
      size: "large",
      width: 280
    });
  }

  function stripTurnHeader(text) {
    return (text || "").replace(/^\[자동 회의 \d+\/\d+\]\s*주제:\s*/, "");
  }

  function updateComposerUI() {
    document.querySelectorAll("#mode-toggle .mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === roomMode);
    });
    document.querySelectorAll("#turn-pills .turn-pill").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.turns) === meetingTurns);
    });

    const isMeeting = roomMode === "meeting";
    $("turn-pills").classList.toggle("hidden", !isMeeting);
    $("composer-guide").textContent = isMeeting
      ? `메타 뮤즈와 피클 AI가 ${meetingTurns}턴 동안 자동으로 번갈아 회의합니다.`
      : "메타 뮤즈에게 1회 질문을 보냅니다.";
    $("room-input").placeholder = isMeeting
      ? `${meetingTurns}턴 자동 회의 주제를 입력하세요...`
      : "메타 뮤즈에게 보낼 질문을 입력하세요...";
  }

  async function refreshDirectives() {
    try {
      const data = await api("/api/agent-chat/feed");
      const items = (data.items || []).filter((it) => !it.meeting_id || it.max_turns === 1);
      const listEl = $("directive-list");
      listEl.innerHTML = "";

      const unackedIds = [];
      items.slice().reverse().forEach((it) => {
        const card = document.createElement("div");
        card.className = "directive-item";
        const targetLabel = it.source === "pickle" ? "🟢 피클 AI" : "🟣 메타 뮤즈";
        const statusLabel = it.status === "done" ? "완료" : "대기 중";

        card.innerHTML = `
          <div class="directive-meta">
            <span>${targetLabel}</span>
            <span>${statusLabel}</span>
          </div>
          <div class="directive-q"></div>
          ${it.reply ? '<div class="directive-a"></div>' : ""}
        `;
        card.querySelector(".directive-q").textContent = it.message;
        if (it.reply) {
          card.querySelector(".directive-a").textContent = it.reply;
          if (!it.acked) unackedIds.push(it.id);
        }
        listEl.appendChild(card);
      });

      if (unackedIds.length > 0) {
        await api("/api/muse-chat/ack", {
          method: "POST",
          body: JSON.stringify({ ids: unackedIds })
        });
      }
    } catch (_) {
      // handled in api()
    }
  }

  function appendMessageRow(container, sender, senderName, avatarText, text, badgeText) {
    const row = document.createElement("div");
    row.className = `msg-row ${sender}`;
    row.innerHTML = `
      <div class="msg-sender">
        <span class="avatar ${sender}">${avatarText}</span>
        <span>${senderName}</span>
      </div>
      <div class="bubble ${sender}">
        ${badgeText ? `<div class="turn-badge">${badgeText}</div>` : ""}
        <div class="bubble-text"></div>
      </div>
    `;
    row.querySelector(".bubble-text").textContent = text;
    container.appendChild(row);
  }

  async function refreshRoom() {
    try {
      const data = await api("/api/agent-chat/feed");
      const items = (data.items || []).filter((it) => !hiddenIds.has(it.id));
      const feedEl = $("chat-feed");
      feedEl.innerHTML = "";

      let hasPending = false;
      items.forEach((it) => {
        if (it.status === "pending") hasPending = true;
        const isMeeting = Boolean(it.meeting_id && it.max_turns >= 2);
        const turnBadge = isMeeting ? `회의 ${it.turn_index}/${it.max_turns}` : "";

        if (!isMeeting || it.turn_index === 1) {
          const cleanPrompt = it.turn_index === 1 ? stripTurnHeader(it.message) : it.message;
          appendMessageRow(feedEl, "user", "나", "나", cleanPrompt, turnBadge);
        } else {
          const relay = document.createElement("div");
          relay.className = "relay-badge";
          const nextActor = it.source === "pickle" ? "피클AI에게 전달 중" : "메타 뮤즈에게 전달 중";
          relay.textContent = `🤝 회의 ${it.turn_index}/${it.max_turns} · ${nextActor}`;
          feedEl.appendChild(relay);
        }

        if (it.status === "done" && it.reply) {
          if (it.source === "pickle") {
            appendMessageRow(feedEl, "pickle", "피클 AI", "피", it.reply, turnBadge);
          } else {
            appendMessageRow(feedEl, "muse", "메타 뮤즈", "뮤", it.reply, turnBadge);
          }
        }
      });

      $("room-status").textContent = hasPending
        ? "다음 답변을 기다려요"
        : "28초마다 피드 동기화 중";
      feedEl.scrollTop = feedEl.scrollHeight;
    } catch (_) {
      // handled in api()
    }
  }

  function enterApp() {
    $("login-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    $("user-email").textContent = sessionStorage.getItem(EMAIL_KEY) || "";
    updateComposerUI();
    refreshDirectives();
    refreshRoom();
    if (directiveTimer) clearInterval(directiveTimer);
    if (roomTimer) clearInterval(roomTimer);
    directiveTimer = setInterval(refreshDirectives, 25000);
    roomTimer = setInterval(refreshRoom, 28000);
  }

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  document.querySelectorAll("#directive-target-group .pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#directive-target-group .pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      directiveTarget = btn.dataset.target;
    });
  });

  $("directive-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("directive-input").value.trim();
    if (!text) return;
    $("directive-input").value = "";
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: text, source: directiveTarget, meeting_turns: 1 })
    });
    await refreshDirectives();
  });

  document.querySelectorAll("#mode-toggle .mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      roomMode = btn.dataset.mode;
      sessionStorage.setItem(MODE_KEY, roomMode);
      updateComposerUI();
    });
  });

  document.querySelectorAll("#turn-pills .turn-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      meetingTurns = Number(btn.dataset.turns);
      sessionStorage.setItem(TURNS_KEY, String(meetingTurns));
      updateComposerUI();
    });
  });

  $("room-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("room-input").value.trim();
    if (!text) return;
    $("room-input").value = "";
    const turns = roomMode === "meeting" ? meetingTurns : 1;
    await api("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: text, source: "agent-room", meeting_turns: turns })
    });
    await refreshRoom();
  });

  $("room-clear-btn").addEventListener("click", async () => {
    const data = await api("/api/agent-chat/feed");
    (data.items || []).forEach((it) => hiddenIds.add(it.id));
    $("room-restore-btn").classList.remove("hidden");
    await refreshRoom();
  });

  $("room-restore-btn").addEventListener("click", async () => {
    hiddenIds.clear();
    $("room-restore-btn").classList.add("hidden");
    await refreshRoom();
  });

  $("directive-refresh").addEventListener("click", refreshDirectives);
  $("room-refresh-btn").addEventListener("click", refreshRoom);
  $("logout-btn").addEventListener("click", () => logout(""));

  window.addEventListener("load", () => {
    if (getToken()) {
      enterApp();
    } else {
      initGoogleButton();
    }
  });
})();
