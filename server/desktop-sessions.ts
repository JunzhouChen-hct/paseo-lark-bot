import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHandlerContext, PluginLifecycleEvents } from "@getpaseo/plugin/server";
import { formatCronTime } from "./cron.ts";
import type { LarkCardActionEvent } from "./lark-events.ts";
import { splitReply } from "./split.ts";
import { lastAssistantText } from "./timeline.ts";

type Paseo = PluginHandlerContext["paseo"];
type AgentSnapshot = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];
type Agent = AgentSnapshot & {
  projectKey: string;
  projectName: string;
  workspaceName: string;
};
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type Timeline = AgentHandle["timeline"];
type TurnOutcome = PluginLifecycleEvents["agent.turn_ended"]["outcome"];
type Cursor = NonNullable<NonNullable<Parameters<Timeline["refetch"]>[0]>["cursor"]>;
type Card = Record<string, unknown>;
type SendOptions = NonNullable<Parameters<AgentHandle["send"]>[1]>;
export type DesktopPayload = { prompt: string; discard?: () => void } & Pick<SendOptions, "images" | "attachments">;

interface Owner {
  chat: string;
  user: string;
}
interface Reply {
  text(value: string): Promise<boolean | undefined>;
  markdown(value: string): Promise<boolean | undefined>;
  maxReplyChunks: number;
  card(value: Card, key: string): Promise<string | null>;
  patch(messageId: string, value: Card): Promise<void>;
  allowed(): Promise<boolean>;
  startReceipt(): Promise<void>;
  finishReceipt(done: boolean): Promise<void>;
}
interface DesktopRequest {
  agent: Agent;
  owner: Owner;
  reply: Reply;
  messageId: string;
  bindingRevision?: number;
  prepare: () => Promise<DesktopPayload | null>;
  onDispatch?: (sent: boolean) => void;
  receipt: Promise<void>;
}
interface PendingTurn {
  request: DesktopRequest;
  dispatched: boolean;
  controller: AbortController;
  outcomes: Map<string, TurnOutcome>;
}
interface ResultCard {
  heading: string;
  template: string;
  subtitle: string;
  elements: Card[];
  bindingRevision?: number;
}
interface CardState {
  owner: Owner;
  messageId?: string;
  choices?: string[];
  agents?: Agent[];
  project?: string;
  workspace?: string;
  page?: number;
  older?: { id: string; cursor: Cursor };
  shownSelection?: string;
  shownRevision?: number;
  result?: ResultCard;
  unbound?: boolean;
}

const PAGE_SIZE = 7;
const HISTORY_SIZE = 16;
const MAX_CARDS = 300;
const TURN_TIMEOUT_MS = 60 * 60_000;
const TURN_WAIT_MS = 15_000;
const STATUS_RETRY_MS = 1_500;
const TIMELINE_RETRY_MS = 300;
const TIMELINE_READ_ATTEMPTS = 4;
const MAX_RESULT_CHARS = 4_000;
const RESULT_CHOICES = 8;
const SERVICE_TIER_LABELS = new Map([["default", "normal"], ["priority", "fast"]]);
const MAX_HISTORY_MESSAGE_CHARS = 380;
const PAGE_FETCH_SIZE = 100;
const ALL_FILTER_OPTIONS = "all";
const FILTER_LABELS = { project: "项目", workspace: "工作区" } as const;
type ListFilter = keyof typeof FILTER_LABELS;
const ACTION_KEY = "paseoSessions";
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTION_NAMES = ["select", "project", "workspace", "list", "refresh", "back", "next", "history", "older", "clear"] as const;
type Action = typeof ACTION_NAMES[number];
type ButtonStyle = "default" | "primary_filled" | "danger_filled";

const SESSION_COLUMNS = [
  { name: "id", display_name: "编号", data_type: "text", width: "80px" },
  { name: "workspace", display_name: "工作区", data_type: "text", width: "130px" },
  { name: "title", display_name: "会话标题", data_type: "text", width: "240px" },
  { name: "status", display_name: "状态", data_type: "text", width: "120px" },
  { name: "updated", display_name: "更新时间", data_type: "text", width: "155px" },
];

function plain(content: string) {
  return { tag: "plain_text", content };
}
function text(content: string) {
  return { tag: "div", text: plain(content) };
}
function escapeCardMentions(value: string) {
  return value.replace(/<(\/?(?:at|person)(?=[\s/>]))/gi, "&#60;$1");
}
function title(agent: Agent) {
  return agent.title?.trim() || "未命名会话";
}
function status(agent: Agent) {
  const labels: Record<string, string> = {
    running: "运行中", idle: "空闲", closed: "已关闭", initializing: "初始化中", error: "出错",
  };
  return labels[agent.status] ?? agent.status;
}
function formatModelStatus(agent: AgentSnapshot): string {
  const provider = agent.runtimeInfo?.provider ?? agent.provider;
  const providerLabel = provider.charAt(0).toUpperCase() + provider.slice(1);
  const model = agent.runtimeInfo?.model ?? agent.model;
  const thinking = agent.effectiveThinkingOptionId !== undefined ? agent.effectiveThinkingOptionId
    : agent.runtimeInfo?.thinkingOptionId ?? agent.thinkingOptionId;
  const speedFeature = agent.features?.find((feature) => feature.id === "service_tier");
  const speed = speedFeature?.type === "select" ? speedFeature : undefined;
  const tier = speed?.value ?? agent.options?.service_tier;
  const fastMode = agent.features?.find((feature) => feature.type === "toggle" && feature.id === "fast_mode");
  const speedLabel = typeof tier === "string"
    ? speed?.options.find((option) => option.id === tier)?.label.toLowerCase() || (SERVICE_TIER_LABELS.get(tier) ?? tier)
    : fastMode?.value === true ? "fast" : fastMode?.value === false ? "normal" : "";
  return [providerLabel, model, thinking, speedLabel].map((value) => value?.trim()).filter(Boolean).join(" · ");
}
function compact(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + "…" : value;
}
function action(cardId: string, name: Action) {
  return [{ type: "callback", value: { [ACTION_KEY]: cardId, action: name } }];
}
function button(
  cardId: string, name: Action, label: string, style: ButtonStyle = "default", size = "small",
) {
  return {
    tag: "button", size, type: style,
    text: plain(label), behaviors: action(cardId, name),
  };
}
function buttons(items: Card[]) {
  return {
    tag: "column_set", flex_mode: "flow", horizontal_spacing: "small", horizontal_align: "left",
    columns: items.map((item) => ({
      tag: "column", width: "auto", vertical_align: "center", elements: [item],
    })),
  };
}
function card(heading: string, elements: Card[], template = "blue", subtitle = "") {
  return {
    schema: "2.0",
    config: { width_mode: "default", update_multi: true, enable_forward: false },
    header: { title: plain(heading), template, ...(subtitle ? { subtitle: plain(subtitle) } : {}) },
    body: { direction: "vertical", padding: "12px 12px 16px 12px", elements },
  };
}
function keyFor(owner: Owner) {
  return `${owner.chat}:${owner.user}`;
}
function workspaceKey(agent: Agent) {
  return agent.workspaceId ?? agent.cwd;
}
function filterOption(agent: Agent, filter: ListFilter) {
  const key = filter === "project" ? agent.projectKey : workspaceKey(agent);
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}
function filterAgents(agents: Agent[], filter: ListFilter, value?: string) {
  return value ? agents.filter((agent) => filterOption(agent, filter) === value) : agents;
}
function targetFor(agents: Agent[], selector: string) {
  const exact = agents.find((agent) => agent.id === selector);
  if (exact) return exact;
  const matches = agents.filter((agent) => agent.id.startsWith(selector));
  return matches.length === 1 ? matches[0] : undefined;
}
function readSelections(path?: string): Map<string, string> {
  if (!path) return new Map();
  try {
    const values: unknown = JSON.parse(readFileSync(path, "utf8"));
    return new Map(Object.entries(values as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error("读取 Paseo 会话绑定失败", { cause: error });
  }
}

export function createDesktopSessions(paseo: Paseo, storePath?: string) {
  const selections = readSelections(storePath);
  const cards = new Map<string, CardState>();
  const cardSends = new Map<string, Promise<void>>();
  const updates = new Map<string, Promise<void>>();
  const runs = new Map<string, PendingTurn>();
  const queues = new Map<string, DesktopRequest[]>();
  const bindingRevisions = new Map<string, number>();
  let disposed = false;

  async function listAgents() {
    const agents = new Map<string, Agent>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: PAGE_FETCH_SIZE, ...(cursor ? { cursor } : {}) },
      });
      for (const { agent, project } of page.entries) {
        if (!agent.archivedAt && !agent.labels?.["lark-bot-purpose"] && !agent.labels?.["lark-bot-chat"]) {
          agents.set(agent.id, {
            ...agent, projectKey: project.projectKey, projectName: project.projectName,
            workspaceName: project.workspaceName || project.projectName,
          });
        }
      }
      const next = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      if (page.pageInfo.hasMore && (!next || seen.has(next))) {
        throw new Error("Paseo 会话列表游标未前进");
      }
      if (next) seen.add(next);
      cursor = next ?? undefined;
    } while (cursor);
    const groups = new Map<string, Agent[]>();
    for (const agent of agents.values()) {
      const groupKey = workspaceKey(agent);
      const group = groups.get(groupKey) ?? [];
      group.push(agent);
      groups.set(groupKey, group);
    }
    return [...groups.values()].flat();
  }

  function selected(owner: Owner) {
    return selections.get(keyFor(owner));
  }

  function setSelected(owner: Owner, agentId?: string) {
    const key = keyFor(owner);
    if (selections.get(key) === agentId) return;
    if (storePath) {
      const next = new Map(selections);
      if (agentId) next.set(key, agentId);
      else next.delete(key);
      mkdirSync(dirname(storePath), { recursive: true });
      const temporary = storePath + ".tmp";
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
      renameSync(temporary, storePath);
    }
    if (agentId) selections.set(key, agentId);
    else selections.delete(key);
    bindingRevisions.set(key, (bindingRevisions.get(key) ?? 0) + 1);
  }

  function bindingRevision(owner: Owner) {
    return bindingRevisions.get(keyFor(owner)) ?? 0;
  }

  async function openCard(owner: Owner, reply: Reply, seed: string, build: (id: string, state: CardState) => Card | Promise<Card>) {
    if (disposed) return;
    const ownerKey = keyFor(owner);
    const previous = cardSends.get(ownerKey) ?? Promise.resolve();
    const send = previous.catch(() => undefined).then(async () => {
      if (disposed) return;
      const id = randomUUID();
      const state: CardState = { owner };
      const payload = await build(id, state);
      if (disposed) return;
      const messageId = await reply.card(payload, "ls-" + createHash("sha256").update(seed).digest("hex").slice(0, 40));
      if (!messageId) throw new Error("飞书未返回卡片消息 ID");
      if (disposed) return;
      state.messageId = messageId;
      for (const [priorId, prior] of cards) {
        if (keyFor(prior.owner) !== ownerKey) continue;
        if (prior.messageId === messageId) return;
        cards.delete(priorId);
        break;
      }
      if (cards.size >= MAX_CARDS) cards.delete(cards.keys().next().value!);
      cards.set(id, state);
    });
    cardSends.set(ownerKey, send);
    try {
      await send;
    } finally {
      if (cardSends.get(ownerKey) === send) cardSends.delete(ownerKey);
    }
  }

  function sessionSelect(id: string, choices: Agent[], current?: string, width = "fill", placeholder = "选择会话"): Card {
    return {
      tag: "select_static", width, name: "paseo_session",
      placeholder: plain(placeholder),
      disabled: choices.length === 0,
      ...(choices.some((agent) => agent.id === current) ? { initial_option: current } : {}),
      options: choices.map((agent) => ({
        text: plain(compact(title(agent), 65) + " · " + agent.id.slice(0, 8)), value: agent.id,
      })),
      behaviors: action(id, "select"),
    };
  }

  function filterSelect(id: string, filter: ListFilter, choices: Map<string, string>, current?: string): Card {
    const label = FILTER_LABELS[filter];
    const nameCounts = new Map<string, number>();
    for (const name of choices.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    return {
      tag: "select_static", width: "fill", name: `paseo_${filter}`,
      initial_option: current ?? ALL_FILTER_OPTIONS,
      placeholder: plain(`选择${label}`),
      options: [{ text: plain(`全部${label}`), value: ALL_FILTER_OPTIONS },
        ...Array.from(choices, ([value, name]) => ({
          text: plain(nameCounts.get(name) === 1 ? compact(name, 60) : `${compact(name, 60)} · ${value.slice(0, 8)}`),
          value,
        })),
      ],
      behaviors: action(id, filter),
    };
  }

  function listCard(id: string, state: CardState, notice?: string) {
    const agents = state.agents ?? [];
    const projects = new Map(agents.map((agent) => [filterOption(agent, "project"), agent.projectName]));
    if (state.project && !projects.has(state.project)) state.project = undefined;
    const projectAgents = filterAgents(agents, "project", state.project);
    const workspaces = new Map(projectAgents.map((agent) => [filterOption(agent, "workspace"), agent.workspaceName]));
    if (state.workspace && !workspaces.has(state.workspace)) state.workspace = undefined;
    const filtered = filterAgents(projectAgents, "workspace", state.workspace);
    const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    const pageNumber = Math.min(pageCount - 1, Math.max(0, state.page ?? 0));
    state.page = pageNumber;
    const page = filtered.slice(pageNumber * PAGE_SIZE, (pageNumber + 1) * PAGE_SIZE);
    const current = selected(state.owner);
    state.choices = page.map((agent) => agent.id);
    const active = agents.find((agent) => agent.id === current);
    state.shownSelection = active?.id;
    state.shownRevision = bindingRevision(state.owner);
    const elements: Card[] = [
      text(active ? "当前会话 · " + compact(title(active), 100) : "当前会话 · 主会话"),
    ];
    if (notice) elements.push(text(notice));
    if (projects.size) elements.push(filterSelect(id, "project", projects, state.project));
    if (workspaces.size) elements.push(filterSelect(id, "workspace", workspaces, state.workspace));
    if (page.length) {
      elements.push({
        tag: "table",
        page_size: PAGE_SIZE,
        row_height: "auto",
        freeze_first_column: true,
        header_style: { lines: 1, background_style: "grey" },
        columns: SESSION_COLUMNS,
        rows: page.map((agent) => ({
          id: agent.id.slice(0, 8),
          workspace: compact(agent.workspaceName, 60),
          title: compact(title(agent), 90),
          status: agent.id === current ? "已绑定 · " + status(agent) : status(agent),
          updated: formatCronTime(Date.parse(agent.updatedAt)),
        })),
      }, sessionSelect(id, page, current));
    } else {
      elements.push(text("暂无可用会话。"));
    }
    const controls = [button(id, "refresh", "刷新", "primary_filled")];
    if (pageNumber > 0) controls.push(button(id, "back", "上一页"));
    if (pageNumber + 1 < pageCount) controls.push(button(id, "next", "下一页"));
    if (active) controls.push(button(id, "history", "历史"), button(id, "clear", "取消绑定", "danger_filled"));
    elements.push(buttons(controls));
    return card(`Paseo 会话 · ${pageNumber + 1}/${pageCount}`, elements);
  }

  async function showList(owner: Owner, reply: Reply, seed: string, requestedPage = 1, notice?: string) {
    const agents = await listAgents();
    const last = Math.max(1, Math.ceil(agents.length / PAGE_SIZE));
    const page = Math.min(last, Math.max(1, requestedPage));
    try {
      await openCard(owner, reply, seed + ":list", (id, state) => {
        state.agents = agents;
        state.page = page - 1;
        return listCard(id, state, notice);
      });
    } catch {
      const lines = agents.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((agent) =>
        `${agent.id.slice(0, 8)} · ${compact(title(agent), 65)} · ${status(agent)}`);
      await reply.text([
        `Paseo 会话 · ${page}/${last}`, lines.join("\n") || "暂无可用会话。",
        notice, "用 /agents <页码> 翻页，/use <ID> 选择会话，/use off 取消绑定。",
      ].filter(Boolean).join("\n\n"));
    }
  }

  async function historyCard(id: string, state: CardState, agent: Agent, cursor?: Cursor) {
    const page = await paseo.agents.ref(agent.id).timeline.refetch({
      direction: cursor ? "before" : "tail", cursor, limit: HISTORY_SIZE,
    });
    state.older = page.hasOlder && page.startCursor ? { id: agent.id, cursor: page.startCursor } : undefined;
    const messages = page.entries.flatMap(({ item }) => {
      if (item.type !== "user_message" && item.type !== "assistant_message") return [];
      const body = escapeCardMentions(item.text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
      if (!body) return [];
      const speaker = item.type === "user_message" ? "用户" : "Paseo";
      const { chunks } = splitReply(body, MAX_HISTORY_MESSAGE_CHARS, 2);
      const suffix = chunks.length > 1 ? "\n\n_内容较长，完整消息见 Paseo 时间线。_" : "";
      return [{ tag: "markdown", content: `**${speaker}**\n\n${chunks[0]}${suffix}` }];
    });
    const controls = [button(id, "refresh", "会话列表", state.older ? "default" : "primary_filled")];
    if (state.older) controls.unshift(button(id, "older", "更早", "primary_filled"));
    return card("历史 · " + compact(title(agent), 90), [
      ...(messages.length ? messages : [text("本页没有对话文本。")]),
      buttons(controls),
    ]);
  }

  async function showHistory(owner: Owner, reply: Reply, agent: Agent, seed: string) {
    await openCard(owner, reply, seed + ":history", (id, state) => historyCard(id, state, agent));
  }

  async function findTurn(handle: AgentHandle, messageId: string, signal: AbortSignal) {
    for (let attempt = 0; attempt < TIMELINE_READ_ATTEMPTS; attempt += 1) {
      if (signal.aborted) return null;
      try {
        const page = await handle.timeline.refetch({
          direction: "tail", limit: HISTORY_SIZE, wholeTurns: true, projection: "projected",
        });
        const entries = page.entries;
        const index = entries.findIndex(({ item }) =>
          item.type === "user_message" && (item.clientMessageId === messageId || item.messageId === messageId));
        const turnId = entries[index]?.turnId;
        if (turnId) {
          const following = entries.slice(index + 1);
          return {
            id: turnId,
            lastText: lastAssistantText(following.filter((entry) => entry.turnId === turnId)),
            isLatest: !following.some((entry) => entry.turnId && entry.turnId !== turnId),
          };
        }
      } catch {
        // 消息可能还未写入可读的时间线。
      }
      if (attempt + 1 < TIMELINE_READ_ATTEMPTS) await delay(TIMELINE_RETRY_MS, undefined, { signal });
    }
    return null;
  }

  function resultAgents(agents: Agent[], current?: string): Agent[] {
    const choices = [...agents]
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, RESULT_CHOICES);
    const active = agents.find((agent) => agent.id === current);
    if (active && !choices.some((agent) => agent.id === active.id)) {
      choices[choices.length - 1] = active;
    }
    return choices;
  }

  function renderResult(id: string, state: CardState): Card {
    const result = state.result!;
    const choices = state.agents ?? [];
    const current = selected(state.owner);
    const active = choices.find((agent) => agent.id === current);
    state.choices = choices.map((agent) => agent.id);
    const canUnbind = !state.unbound && current && result.bindingRevision === bindingRevision(state.owner);
    const unbind = {
      ...button(id, "clear", state.unbound ? "已取消绑定" : "取消绑定",
        canUnbind ? "danger_filled" : "default", "medium"),
      disabled: !canUnbind,
    };
    const controls = buttons([
      sessionSelect(id, choices, current, "140px",
        active ? compact(title(active), 40) : current ? "刷新会话" : "主会话 · 选择切换"),
      button(id, "list", "会话列表", "default", "medium"),
      button(id, "refresh", "刷新", "primary_filled", "medium"),
      unbind,
    ]);
    return card(result.heading, [...result.elements, controls], result.template, result.subtitle);
  }

  async function sendResult(
    request: DesktopRequest, outcome: TurnOutcome, answer: string | null, modelStatus: string,
  ): Promise<boolean> {
    const { agent, owner, reply, messageId, bindingRevision: revision } = request;
    const heading = outcome.kind === "completed" ? "已完成" : outcome.kind === "failed" ? "执行失败" : "已中断";
    const template = outcome.kind === "completed" ? "green" : outcome.kind === "failed" ? "red" : "grey";
    const body = outcome.kind === "failed" ? outcome.error.message
      : outcome.kind === "canceled" ? outcome.reason || "此轮已停止。"
      : answer || "本轮没有文本回复。";
    const safeBody = escapeCardMentions(body);
    const { chunks, clipped } = splitReply(safeBody, MAX_RESULT_CHARS, reply.maxReplyChunks);
    const agents = await listAgents().catch(() => []);
    const modelDetails = modelStatus ? [{
      tag: "div", text: { ...plain(modelStatus), text_size: "notation", text_color: "grey" },
    }] : [];
    for (const [index, chunk] of chunks.entries()) {
      const subtitle = chunks.length > 1 ? `${index + 1}/${chunks.length}` : "";
      const part = clipped && index === chunks.length - 1 ? chunk + "\n\n完整内容见 Paseo 时间线。" : chunk;
      try {
        await openCard(owner, reply, messageId + ":result:" + index, (id, state) => {
          state.agents = resultAgents(agents, selected(owner));
          state.result = {
            heading, template, subtitle, bindingRevision: revision,
            elements: [
              text(compact(title(agent), 100)), { tag: "markdown", content: part }, { tag: "hr" }, ...modelDetails,
            ],
          };
          return renderResult(id, state);
        });
      } catch {
        if (await reply.markdown(subtitle ? `(${subtitle})\n\n${part}` : part) !== true) return false;
      }
    }
    return true;
  }

  async function trackTurn(pending: PendingTurn) {
    const { signal } = pending.controller;
    const { agent, reply, messageId, prepare, onDispatch, receipt } = pending.request;
    const deadline = Date.now() + TURN_TIMEOUT_MS;
    let payload: DesktopPayload | undefined;
    let modelStatus = "";
    let started = false;
    let delivered = false;
    try {
      const handle = paseo.agents.ref(agent.id);
      while (Date.now() < deadline) {
        if (signal.aborted) return;
        const current = (await handle.refresh())?.agent;
        if (!current || current.archivedAt) {
          await reply.text("目标会话已不可用。请发 /agents 重新选择会话。");
          return;
        }
        if (!(await reply.allowed())) return;
        if (!current.activeTurn && current.status !== "running" &&
            current.status !== "initializing" && !current.pendingPermissions?.length) {
          if (!payload) {
            const prepared = await prepare();
            if (!prepared) return;
            payload = prepared;
            continue;
          }
          if (signal.aborted) return;
          // 保留飞书消息 ID，让回传只读取这条用户消息对应的轮次。
          const { prompt, discard: _discard, ...attachments } = payload;
          modelStatus = formatModelStatus(current);
          pending.dispatched = true;
          await handle.send(prompt, { messageId, ...attachments });
          started = true;
          onDispatch?.(true);
          break;
        }
        await delay(STATUS_RETRY_MS, undefined, { signal });
      }
      if (!started) {
        await reply.text("目标会话仍在忙，这条消息未发送。");
        return;
      }

      let permissionNotified = false;
      let lookupMisses = 0;
      while (Date.now() < deadline) {
        if (signal.aborted) return;
        if (!(await reply.allowed())) return;
        const remaining = Math.max(1, deadline - Date.now());
        const result = await handle.waitForFinish(Math.min(TURN_WAIT_MS, remaining)).catch(() => null);
        if (signal.aborted) return;
        if (result?.status === "permission") {
          if (!permissionNotified) {
            permissionNotified = true;
            await reply.text("目标会话在等待权限确认，请在 Paseo 中处理。");
          }
          await delay(STATUS_RETRY_MS, undefined, { signal });
        } else {
          const turn = await findTurn(handle, messageId, signal);
          const outcome = turn && pending.outcomes.get(turn.id);
          if (turn && outcome) {
            delivered = await sendResult(pending.request, outcome, turn.lastText, modelStatus) &&
              outcome.kind === "completed";
            return;
          }
          const settled = result && !result.final?.activeTurn &&
            (result.status === "idle" || (result.status === "error" && result.final?.status === "error"));
          if (turn?.isLatest && settled) {
            const recoveredOutcome: TurnOutcome = result.status === "error"
              ? { kind: "failed", error: { message: result.error || "目标会话执行失败。" } }
              : { kind: "completed" };
            delivered = await sendResult(pending.request, recoveredOutcome, turn.lastText, modelStatus) &&
              recoveredOutcome.kind === "completed";
            return;
          }
          if (result?.status === "idle" || result?.status === "error") {
            lookupMisses += 1;
            if (lookupMisses >= TIMELINE_READ_ATTEMPTS) {
              await reply.text("目标会话已结束，但这条消息的结果暂时无法对应。请在 Paseo 查看原会话。");
              return;
            }
          }
          await delay(STATUS_RETRY_MS, undefined, { signal });
        }
      }
      await reply.text("等待结果超时，请在 Paseo 查看目标会话。");
    } catch {
      if (!signal.aborted) {
        await reply.text(started ? "结果回传中断，请在 Paseo 查看原会话。" : "发送状态未确认，请先在 Paseo 核对。");
      }
    } finally {
      if (!started) onDispatch?.(false);
      if (!pending.dispatched) payload?.discard?.();
      await receipt;
      await reply.finishReceipt(delivered);
    }
  }

  function drain(agentId: string): void {
    if (disposed || runs.has(agentId)) return;
    const queue = queues.get(agentId);
    const request = queue?.shift();
    if (queue?.length === 0) queues.delete(agentId);
    if (!request) return;
    const pending: PendingTurn = {
      request, dispatched: false, controller: new AbortController(), outcomes: new Map(),
    };
    runs.set(agentId, pending);
    void trackTurn(pending).finally(() => {
      runs.delete(agentId);
      drain(agentId);
    }).catch(() => undefined);
  }

  function run(
    agent: Agent, owner: Owner, reply: Reply, messageId: string,
    prepare: DesktopRequest["prepare"], onDispatch?: DesktopRequest["onDispatch"],
  ) {
    if (disposed) {
      onDispatch?.(false);
      return;
    }
    const queue = queues.get(agent.id) ?? [];
    const receipt = reply.startReceipt().catch(() => undefined);
    queue.push({
      agent, owner, reply, messageId, prepare, onDispatch, receipt,
      bindingRevision: selected(owner) === agent.id ? bindingRevision(owner) : undefined,
    });
    queues.set(agent.id, queue);
    drain(agent.id);
  }

  function stopQueue(agentId: string, owner: Owner): number {
    const sameOwner = (request: DesktopRequest) => keyFor(request.owner) === keyFor(owner);
    const queue = queues.get(agentId) ?? [];
    const kept = queue.filter((request) => !sameOwner(request));
    if (kept.length) queues.set(agentId, kept);
    else queues.delete(agentId);
    const pending = runs.get(agentId);
    const cancelPending = pending && !pending.dispatched && !pending.controller.signal.aborted &&
      sameOwner(pending.request);
    if (cancelPending) {
      pending.controller.abort();
      pending.request.onDispatch?.(false);
    }
    for (const request of queue) {
      if (sameOwner(request)) {
        request.onDispatch?.(false);
        void request.receipt.then(() => request.reply.finishReceipt(false)).catch(() => undefined);
      }
    }
    return queue.length - kept.length + Number(!!cancelPending);
  }

  function handleTurnEnded(agentId: string, turnId: string | null, outcome: TurnOutcome) {
    const pending = runs.get(agentId);
    if (!pending || !turnId) return;
    pending.outcomes.set(turnId, outcome);
  }

  function parseAction(event: LarkCardActionEvent) {
    if (!event.action_value) return null;
    try {
      const value = JSON.parse(event.action_value);
      const id = value?.[ACTION_KEY];
      if (typeof id === "string" && CARD_ID.test(id) && ACTION_NAMES.includes(value.action)) {
        return { id, name: value.action as Action };
      }
    } catch {
      return null;
    }
    return null;
  }

  async function handleAction(event: LarkCardActionEvent, reply: Reply, parsed: NonNullable<ReturnType<typeof parseAction>>) {
    const { id, name } = parsed;
    const cached = cards.get(id);
    if (disposed || (cached && (cached.messageId !== event.message_id || cached.owner.chat !== event.chat_id ||
        cached.owner.user !== event.operator_id))) return;
    const owner = cached?.owner ?? { chat: event.chat_id, user: event.operator_id };
    const seed = event.event_id || event.message_id + ":" + randomUUID();
    let cleared = false;
    const previous = updates.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (!(await reply.allowed()) || disposed) return;
      const state = cards.get(id);
      if (state) {
        cards.delete(id);
        cards.set(id, state);
      }
      if (name === "clear") {
        const current = selected(owner);
        if (!current) {
          await reply.text("当前已回到主会话。");
          return;
        }
        const revision = bindingRevision(owner);
        const canClear = state?.result ? state.result.bindingRevision === revision
          : state?.shownSelection === current && state.shownRevision === revision;
        if (!canClear) {
          await showList(owner, reply, seed, 1, "请在这张新卡片确认当前会话，再点「取消绑定」。");
          return;
        }
        setSelected(owner);
        cleared = true;
      }
      if (!state) {
        const notice = name === "list" || name === "refresh" ? undefined : "这张卡片的状态已失效，请在新列表操作。";
        await showList(owner, reply, seed, 1, notice);
        return;
      }
      const draft = { ...state };
      if (name === "list" && state.result) {
        await showList(owner, reply, seed);
        return;
      }
      if (name === "select") {
        const option = event.option;
        if (!option || !state.choices?.includes(option)) return;
        const agents = await listAgents();
        if (!agents.some((agent) => agent.id === option) || !(await reply.allowed()) || disposed) return;
        if (cards.get(id) !== state) {
          await showList(owner, reply, seed, 1, "请在这张新卡片选择会话。");
          return;
        }
        setSelected(owner, option);
        if (state.result) draft.agents = resultAgents(agents, option);
      }
      if (state.result) {
        if (name === "refresh") {
          draft.agents = resultAgents(await listAgents(), selected(state.owner));
        } else if (name === "clear") {
          state.unbound = true;
          draft.unbound = true;
        } else if (name !== "select") {
          return;
        }
        await reply.patch(event.message_id, renderResult(id, draft));
        Object.assign(state, draft);
        return;
      }
      if (name === "older" || name === "history") {
        const target = name === "older" ? state.older?.id : state.shownSelection;
        const agent = (await listAgents()).find((entry) => entry.id === target);
        if (!agent) return;
        const payload = await historyCard(id, draft, agent, name === "older" ? state.older?.cursor : undefined);
        await reply.patch(event.message_id, payload);
        Object.assign(state, draft, { choices: undefined, agents: undefined, shownSelection: undefined });
        return;
      }
      if (name === "refresh") {
        draft.agents = await listAgents();
        draft.page = 0;
      } else if (name === "project" || name === "workspace") {
        const option = event.option;
        if (!state.agents || !option) return;
        const candidates = name === "workspace" ? filterAgents(state.agents, "project", state.project) : state.agents;
        if (option !== ALL_FILTER_OPTIONS && !candidates.some((agent) => filterOption(agent, name) === option)) return;
        draft[name] = option === ALL_FILTER_OPTIONS ? undefined : option;
        if (draft.project !== state.project) draft.workspace = undefined;
        draft.page = 0;
      } else if (name !== "clear" && name !== "select") {
        if (!state.agents || (name !== "next" && name !== "back")) return;
        draft.page = (state.page ?? 0) + (name === "next" ? 1 : -1);
      }
      draft.older = undefined;
      await reply.patch(event.message_id, listCard(id, draft));
      Object.assign(state, draft);
    });
    updates.set(id, next);
    try {
      await next;
    } catch (error) {
      if (!disposed) {
        await reply.text(cleared
          ? "已取消绑定，后续消息将进入主会话。"
          : "卡片更新失败，请发送 /agents 打开新的会话列表。");
      }
      throw error;
    } finally {
      if (updates.get(id) === next) updates.delete(id);
    }
  }

  return {
    listAgents, selected, setSelected, targetFor, showList, showHistory, run, stopQueue, parseAction, handleAction, handleTurnEnded,
    dispose() {
      disposed = true;
      for (const run of runs.values()) run.controller.abort();
      for (const queue of queues.values()) {
        for (const request of queue) {
          request.onDispatch?.(false);
          void request.receipt.then(() => request.reply.finishReceipt(false)).catch(() => undefined);
        }
      }
      queues.clear();
      cards.clear();
      cardSends.clear();
    },
  };
}
