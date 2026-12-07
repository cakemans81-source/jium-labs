/* JIUM LABS — feedback board logic (Supabase backend) */
(function () {
  const PROJECTS = {
    threadr:    { name: "견적온", color: "oklch(0.55 0.15 260)" },
    loomi:      { name: "Loomi",      color: "oklch(0.58 0.13 158)" },
    stackbench: { name: "Stackbench", color: "oklch(0.70 0.15 70)"  },
    notedeck:   { name: "Notedeck",   color: "oklch(0.62 0.16 18)"  },
    general:    { name: "JIUM",       color: "var(--fg)" },
  };
  const STATUS = {
    open:      { label: "검토 중", k: "open" },
    progress:  { label: "진행 중", k: "progress" },
    done:      { label: "반영 완료", k: "done" },
    rejected:  { label: "반려",   k: "rejected" },
  };
  const TYPES = {
    bug:     { label: "버그",     emoji: "🐞" },
    feature: { label: "기능 제안", emoji: "✨" },
    improve: { label: "개선",     emoji: "↑" },
    other:   { label: "기타",     emoji: "·" },
  };

  // ---- Supabase client
  const cfg = window.JIUM_CONFIG || {};
  const supabase = (window.supabase && cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY)
    ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY)
    : null;

  if (!supabase) {
    console.warn("[JIUM] Supabase not configured. Set window.JIUM_CONFIG in config.js");
  }

  let items = [];
  const PAGE_SIZE = 20;
  let nextOffset = 0;
  let hasMore = false;
  let loadMorePromise = null;
  let loadMoreState = "idle";
  const stats = { total: null, progress: null, done: null, open: null };
  let statsGeneration = 0;
  let listState = "loading";
  const commentStates = new Map();
  let commentsCache = Object.create(null); // { feedback_id: [comments] } — 펼친 적 있는 댓글 캐시
  let openThreads = new Set(); // 현재 펼쳐진 댓글 영역
  const cardControls = new Map();
  let filter = { project: "all", status: "all" };
  let sort = "votes";

  // ---- helpers
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const PROJECT_KEYS = new Set(Object.keys(PROJECTS));
  const STATUS_KEYS = new Set(Object.keys(STATUS));
  const TYPE_KEYS = new Set(Object.keys(TYPES));

  function el(tag, { className, text, attrs } = {}, children = []) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    if (attrs) Object.entries(attrs).forEach(([name, value]) => node.setAttribute(name, String(value)));
    children.flat().filter(Boolean).forEach(child => node.append(child));
    return node;
  }
  function boundedText(value, max, fallback = "") {
    return typeof value === "string" ? value.trim().slice(0, max) : fallback;
  }
  function count(value) {
    return Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : 0;
  }
  function validDate(value) {
    return typeof value === "string" && value.length <= 40 &&
      /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
  }
  function normalizeFeedback(row) {
    if (!row || typeof row !== "object" || !SAFE_ID.test(row.id || "") ||
        !PROJECT_KEYS.has(row.project) || !TYPE_KEYS.has(row.type) ||
        !STATUS_KEYS.has(row.status) || !validDate(row.date)) return null;
    const title = boundedText(row.title, 80);
    const body = boundedText(row.body, 800);
    if (!title || !body) return null;
    const tags = Array.isArray(row.tags) ? row.tags
      .filter(tag => typeof tag === "string")
      .map(tag => boundedText(tag, 24))
      .filter(Boolean)
      .slice(0, 10) : [];
    return {
      id: row.id, project: row.project, type: row.type, status: row.status, title, body,
      author: boundedText(row.author, 24, "익명") || "익명", date: row.date,
      votes: count(row.votes), comments: count(row.comments), tags,
      reply: boundedText(row.reply, 800),
    };
  }
  function normalizeComment(row, feedbackId) {
    if (!row || typeof row !== "object" || !SAFE_ID.test(row.id || "") ||
        row.feedback_id !== feedbackId || !validDate(row.created_at)) return null;
    const body = boundedText(row.body, 500);
    if (!body) return null;
    return { id: row.id, feedback_id: feedbackId, author: boundedText(row.author, 24, "익명") || "익명", body, created_at: row.created_at };
  }
  function feedbackIdFor(element, id) {
    if (SAFE_ID.test(id)) element.dataset.id = id;
    return element;
  }
  function fmtDate(iso) {
    const d = new Date(iso); const now = new Date();
    const diff = Math.floor((now - d) / 86400000);
    if (diff === 0) return "오늘";
    if (diff === 1) return "어제";
    if (diff < 7) return diff + "일 전";
    return `${d.getMonth()+1}월 ${d.getDate()}일`;
  }
  function commentIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    [ ["viewBox", "0 0 24 24"], ["width", "14"], ["height", "14"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.6"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"] ]
      .forEach(([name, value]) => svg.setAttribute(name, value));
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M21 11.5a8.5 8.5 0 0 1-12.7 7.4L3 21l1.6-4.7A8.5 8.5 0 1 1 21 11.5z");
    svg.append(path);
    return svg;
  }

  // ---- data layer (Supabase)
  function mergeFeedback(rows) {
    const known = new Set(items.map(item => item.id));
    const valid = rows.map(normalizeFeedback).filter(Boolean).filter(item => !known.has(item.id));
    items.push(...valid);
    return valid;
  }
  async function loadAll() {
    listState = "loading";
    nextOffset = 0; hasMore = false; loadMoreState = "idle"; items = [];
    if (!supabase) { listState = "error"; return []; }
    const { data: rows, error } = await supabase
      .from("feedback")
      .select("id,project,type,status,title,body,author,date,votes,comments,tags,reply")
      .order("date", { ascending: false })
      .order("id", { ascending: false })
      .range(0, PAGE_SIZE);
    if (error) { console.error("[JIUM] loadAll failed"); listState = "error"; return []; }
    const rawPage = rows || [];
    const page = rawPage.slice(0, PAGE_SIZE);
    const loaded = mergeFeedback(page);
    if (page.length !== loaded.length) console.warn("[JIUM] Ignored invalid or duplicate feedback rows");
    nextOffset = PAGE_SIZE;
    hasMore = rawPage.length > PAGE_SIZE;
    listState = items.length ? "ready" : "empty";
    return loaded;
  }
  async function loadMore() {
    if (!supabase || !hasMore || loadMorePromise) return null;
    const offset = nextOffset;
    const pending = (async () => {
      const { data: rows, error } = await supabase
        .from("feedback")
        .select("id,project,type,status,title,body,author,date,votes,comments,tags,reply")
        .order("date", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + PAGE_SIZE);
      if (error) throw Object.assign(new Error("load_more_failed"), { kind: "unavailable" });
      const rawPage = rows || [];
      const page = rawPage.slice(0, PAGE_SIZE);
      const loaded = mergeFeedback(page);
      nextOffset = offset + PAGE_SIZE;
      hasMore = rawPage.length > PAGE_SIZE;
      loadMoreState = "ready";
      return loaded;
    })();
    loadMorePromise = pending;
    loadMoreState = "loading";
    try { return await pending; }
    catch (error) { loadMoreState = "error"; throw error; }
    finally { loadMorePromise = null; }
  }
  function renderStats() {
    document.getElementById("stat-total").textContent = stats.total ?? "—";
    document.getElementById("stat-progress").textContent = stats.progress ?? "—";
    document.getElementById("stat-done").textContent = stats.done ?? "—";
    document.getElementById("stat-open").textContent = stats.open ?? "—";
  }
  async function loadStats() {
    if (!supabase) return;
    const generation = ++statsGeneration;
    try {
      const queries = [
        ["total", supabase.from("feedback").select("id", { count: "exact", head: true })],
        ["progress", supabase.from("feedback").select("id", { count: "exact", head: true }).eq("status", "progress")],
        ["done", supabase.from("feedback").select("id", { count: "exact", head: true }).eq("status", "done")],
        ["open", supabase.from("feedback").select("id", { count: "exact", head: true }).eq("status", "open")],
      ];
      const results = await Promise.all(queries.map(([, request]) => request));
      if (generation !== statsGeneration) return;
      results.forEach((result, index) => {
        if (!result.error && Number.isInteger(result.count) && result.count >= 0) stats[queries[index][0]] = result.count;
      });
      renderStats();
    } catch { /* retain safe previous stats */ }
  }

  async function loadComments(feedbackId) {
    commentStates.set(feedbackId, "loading");
    if (!supabase) { commentsCache[feedbackId] = []; commentStates.set(feedbackId, "error"); return []; }
    const { data, error } = await supabase
      .from("feedback_comments")
      .select("id,feedback_id,author,body,created_at")
      .eq("feedback_id", feedbackId)
      .order("created_at", { ascending: true });
    if (error) { console.error("[JIUM] loadComments failed"); commentsCache[feedbackId] = []; commentStates.set(feedbackId, "error"); return []; }
    commentsCache[feedbackId] = (data || []).map(row => normalizeComment(row, feedbackId)).filter(Boolean);
    if ((data || []).length !== commentsCache[feedbackId].length) console.warn("[JIUM] Ignored invalid feedback comments");
    commentStates.set(feedbackId, commentsCache[feedbackId].length ? "ready" : "empty");
    return commentsCache[feedbackId];
  }

  function visible() {
    return items
      .filter(it => filter.project === "all" || it.project === filter.project)
      .filter(it => filter.status === "all" || it.status === filter.status)
      .sort((a, b) => {
        if (sort === "votes") return (b.votes||0) - (a.votes||0);
        if (sort === "recent") return new Date(b.date) - new Date(a.date);
        if (sort === "comments") return (b.comments||0) - (a.comments||0);
        return 0;
      });
  }

  function captureFocus() {
    const active = document.activeElement;
    if (active === document.getElementById("fb-load-more")) return { controlKind: "loadMore" };
    for (const [feedbackId, controls] of cardControls) {
      for (const [controlKind, control] of Object.entries(controls)) {
        if (active === control) return { feedbackId, controlKind };
      }
    }
    return null;
  }
  function restoreFocus(reference) {
    if (!reference) return;
    const target = reference.controlKind === "loadMore"
      ? document.getElementById("fb-load-more")
      : cardControls.get(reference.feedbackId)?.[reference.controlKind];
    if (target && !target.disabled && !target.hidden) target.focus();
  }
  function render(focusReference = captureFocus()) {
    const list = document.getElementById("fb-list");
    const empty = document.getElementById("fb-empty");
    const emptyMessage = empty.querySelector("p");
    const statusMessage = document.getElementById("fb-status");
    const loadMoreButton = document.getElementById("fb-load-more");
    const data = visible();
    cardControls.clear();
    list.replaceChildren(...data.map(card));
    list.setAttribute("aria-busy", String(listState === "loading"));
    const filteredEmpty = listState === "ready" && data.length === 0;
    empty.hidden = listState === "ready" && !filteredEmpty;
    emptyMessage.textContent = listState === "loading" ? "피드백을 불러오는 중입니다." :
      listState === "error" ? "피드백을 불러올 수 없습니다. 잠시 후 다시 시도해주세요." :
      filteredEmpty ? "조건에 맞는 피드백이 없습니다." : "표시할 피드백이 없습니다.";
    loadMoreButton.hidden = !hasMore;
    loadMoreButton.disabled = !!loadMorePromise;
    loadMoreButton.textContent = loadMorePromise ? "더 불러오는 중…" : "더 보기";
    statusMessage.hidden = loadMoreState === "idle" || loadMoreState === "ready";
    statusMessage.textContent = loadMoreState === "loading" ? "피드백을 더 불러오는 중입니다." :
      loadMoreState === "error" ? "피드백을 더 불러올 수 없습니다. 다시 시도해주세요." : "";

    renderStats();
    restoreFocus(focusReference);
  }

  function card(it) {
    const p = PROJECTS[it.project];
    const s = STATUS[it.status];
    const t = TYPES[it.type];
    const vote = el("span", { className: "fb-vote", text: "추천 " + it.votes });
    const project = el("span", { className: "fb-proj" }, [el("span", { className: "fb-proj__dot" }), document.createTextNode(p.name)]);
    project.style.setProperty("--c", p.color);
    const top = el("div", { className: "fb-card__top" }, [
      project,
      el("span", { className: "fb-type mono", text: `${t.emoji} ${t.label}` }),
      el("span", { className: `fb-status fb-status--${s.k}`, text: s.label }),
    ]);
    const main = el("div", { className: "fb-card__main" }, [
      top,
      el("h3", { className: "fb-card__title", text: it.title }),
      el("p", { className: "fb-card__body", text: it.body }),
    ]);
    if (it.tags.length) main.append(el("div", { className: "fb-card__tags" }, it.tags.map(tag => el("span", { text: `#${tag}` }))));
    if (it.reply) main.append(el("div", { className: "fb-reply" }, [
      el("div", { className: "fb-reply__head mono", text: "JIUM LABS · 답변" }),
      el("p", { text: it.reply }),
    ]));

    const comments = feedbackIdFor(el("button", { className: "fb-comments fb-comments--btn", attrs: { type: "button", "aria-expanded": String(openThreads.has(it.id)), "aria-label": "댓글 펼치기" } }, [
      commentIcon(), el("span", { className: "fb-comments__n", text: String(it.comments) }),
    ]), it.id);
    comments.addEventListener("click", async () => {
      if (openThreads.has(it.id)) {
        openThreads.delete(it.id);
        render();
        return;
      }
      openThreads.add(it.id);
      if (!commentsCache[it.id] && commentStates.get(it.id) !== "loading") {
        render();
        await loadComments(it.id);
      }
      render();
    });
    main.append(el("div", { className: "fb-card__foot" }, [
      el("span", { text: it.author }), el("span", { className: "fb-dot", text: "·" }),
      el("span", { text: fmtDate(it.date) }), el("span", { className: "fb-dot", text: "·" }), comments,
    ]));
    cardControls.set(it.id, { comments });
    if (openThreads.has(it.id)) main.append(thread(it));
    const cardElement = feedbackIdFor(el("article", { className: "fb-card" }, [vote, main]), it.id);
    return cardElement;
  }

  function thread(it) {
    const list = commentsCache[it.id];
    const threadList = el("div", { className: "fb-thread__list" });
    if (commentStates.get(it.id) === "loading" || !list) threadList.append(el("div", { className: "fb-thread__loading mono", text: "불러오는 중…" }));
    else if (commentStates.get(it.id) === "error") threadList.append(el("div", { className: "fb-thread__empty mono", text: "댓글을 불러올 수 없습니다. 잠시 후 다시 시도해주세요." }));
    else if (!list.length) threadList.append(el("div", { className: "fb-thread__empty mono", text: "등록된 댓글이 없습니다." }));
    else list.forEach(comment => threadList.append(el("div", { className: "fb-comment" }, [
      el("div", { className: "fb-comment__head" }, [
        el("span", { className: "fb-comment__author", text: comment.author }),
        el("span", { className: "fb-dot", text: "·" }),
        el("span", { className: "fb-comment__date mono", text: fmtDate(comment.created_at) }),
      ]),
      el("div", { className: "fb-comment__body", text: comment.body }),
    ])));
    return feedbackIdFor(el("div", { className: "fb-thread" }, [threadList]), it.id);
  }

  document.querySelectorAll("[data-filter]").forEach(el => {
    el.addEventListener("click", () => {
      const k = el.dataset.filter, v = el.dataset.value;
      if ((k !== "project" && k !== "status") || !v) return;
      filter[k] = v;
      document.querySelectorAll("[data-filter]").forEach(b => {
        if (b.dataset.filter === k) b.classList.toggle("is-on", b.dataset.value === v);
      });
      render();
    });
  });
  document.getElementById("sort").addEventListener("change", (e) => { sort = e.target.value; render(); });
  document.getElementById("fb-load-more").addEventListener("click", async () => {
    if (!hasMore || loadMorePromise) return;
    const request = loadMore();
    render({ controlKind: "loadMore" });
    try {
      await request;
      render({ controlKind: "loadMore" });
    } catch {
      render({ controlKind: "loadMore" });
    }
  });

  (async function init() {
    void loadStats();
    const initialLoad = loadAll();
    render();
    await initialLoad;
    render();
  })();
})();
