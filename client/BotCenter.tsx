import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Linking, ScrollView, Text, TextInput, View, useWindowDimensions, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  larkBotChatMembersRpc,
  larkBotChatsRpc,
  larkBotIssueBaseRpc,
  larkBotProvidersRpc,
  larkBotStatusRpc,
  type LarkBotChatMember,
  type LarkBotIssueBase,
  type LarkBotProviderInfo,
  type LarkBotUnmatchedChat,
} from "../shared/contracts.ts";
import {
  ACK_MODE_OPTIONS,
  DEFAULT_ISSUE_REACTION_EMOJIS,
  botValuesSchema,
  larkBotSettingsRpc,
  type BotValues,
  type ChatBinding,
} from "../shared/settings.ts";
import {
  AddChatPicker,
  BindingEditor,
  findProvider,
  type MemberCatalogState,
} from "./BindingEditor.tsx";
import { AppCreationSection } from "./AppCreation.tsx";
import {
  Card,
  CardTitle,
  ChoicePill,
  Divider,
  FieldLabel,
  HoverPressable,
  InfoRow,
  NumberField,
  Pill,
  PrimaryButton,
  SectionLabel,
  SelectRow,
  ToggleRow,
  applyTheme,
  colors,
  inputStyle,
  toneColor,
  type StatusTone,
} from "./widgets.tsx";

/**
 * Standalone Feishu-bot management screen (sidebar entry "飞书机器人"):
 * binding list and settings sections on the left, the selected page's editor
 * on the right; narrow windows stack the panes with back navigation. One
 * draft for everything with a single save action in the pane's action bar
 * (visible from every page, so long forms never need scrolling to save).
 */

interface StatusState {
  consumerState: string;
  lastError: string | null;
  cardConsumerState: string;
  cardLastError: string | null;
  cliPath: string | null;
  currentAppId: string | null;
  enabled: boolean;
  botOpenId: string | null;
  sessions: { chatId: string; topicKey: string; agentId: string | null; busy: boolean; queued: number }[];
  cron: {
    id: string;
    expression: string;
    prompt: string;
    enabled: boolean;
    nextRunAt: number | null;
    lastRunAt: number | null;
    lastError: string | null;
  }[];
  pendingQuestions: number;
}

type ListenerStatus = { text: string; tone: StatusTone };

const CONSUMER_LABELS: Record<string, ListenerStatus> = {
  stopped: { text: "未运行 · 没有绑定", tone: "muted" },
  starting: { text: "连接中…", tone: "warning" },
  ready: { text: "监听中", tone: "success" },
  retrying: { text: "重试中", tone: "danger" },
};

const CARD_CONSUMER_LABELS: Record<string, ListenerStatus> = {
  stopped: { text: "未运行", tone: "muted" },
  starting: { text: "连接中…", tone: "warning" },
  ready: { text: "监听中", tone: "success" },
  retrying: { text: "重试中", tone: "danger" },
};

type Selection =
  | { kind: "none" }
  | { kind: "add" }
  | { kind: "binding"; chatId: string }
  | { kind: "status" }
  | { kind: "credentials" }
  | { kind: "issues" }
  | { kind: "global" };

const PAGE_ICONS: Record<Selection["kind"], string> = {
  none: "Activity", status: "Activity", credentials: "KeyRound", global: "SlidersHorizontal",
  issues: "ClipboardList", binding: "MessageSquare", add: "Plus",
};

const WIDE_MIN_WIDTH = 800;
const NAV_WIDTH = 248;

function bindingDisplayName(binding: ChatBinding): string {
  return binding.displayName?.trim() || binding.chatName || binding.chatId;
}

export function BotCenterSurface(props: PluginSurfaceProps) {
  applyTheme(props.theme);
  const toast = useToast();
  const readRpc = useRpc(larkBotSettingsRpc.read);
  const writeRpc = useRpc(larkBotSettingsRpc.write);
  const chatsRpc = useRpc(larkBotChatsRpc);
  const providersRpc = useRpc(larkBotProvidersRpc);
  const chatMembersRpc = useRpc(larkBotChatMembersRpc);
  const statusRpc = useRpc(larkBotStatusRpc);
  const issueBaseRpc = useRpc(larkBotIssueBaseRpc);

  const [revision, setRevision] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<BotValues | null>(null);
  const [draft, setDraft] = useState<BotValues | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [confirmingUnbind, setConfirmingUnbind] = useState(false);
  const [chatCatalog, setChatCatalog] = useState<{ chatId: string; name: string }[]>([]);
  const [unmatchedChats, setUnmatchedChats] = useState<LarkBotUnmatchedChat[]>([]);
  const [providers, setProviders] = useState<LarkBotProviderInfo[]>([]);
  const [memberCatalogs, setMemberCatalogs] = useState<Record<string, MemberCatalogState>>({});
  const [allowedDrafts, setAllowedDrafts] = useState<Record<string, string>>({});
  const [acceptDrafts, setAcceptDrafts] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<StatusState | null>(null);
  const [issueBases, setIssueBases] = useState<Record<string, LarkBotIssueBase>>({});
  const [issueBusy, setIssueBusy] = useState<Record<string, boolean>>({});
  const [issueErrors, setIssueErrors] = useState<Record<string, string | null>>({});
  /** Which chat's issue-base row is expanded; error states start expanded. */
  const [openIssueFields, setOpenIssueFields] = useState<Record<string, boolean>>({});
  const [openIssueModelFields, setOpenIssueModelFields] = useState<Record<string, boolean>>({});
  const [selection, setSelection] = useState<Selection>({ kind: "none" });
  const [paneWidth, setPaneWidth] = useState(0);
  const windowWidth = useWindowDimensions().width;
  const wide = !props.layout.compact && (paneWidth || windowWidth) >= WIDE_MIN_WIDTH;
  const onPaneLayout = (event: LayoutChangeEvent) => setPaneWidth(event.nativeEvent.layout.width);

  const reload = useCallback(async () => {
    try {
      const result = await readRpc({});
      if (result.status === "ready") {
        setRevision(result.revision);
        const parsed = botValuesSchema.safeParse(result.values ?? {});
        if (parsed.success) {
          setLoaded(parsed.data);
          setDraft(parsed.data);
        } else {
          toast.error(`已保存的设置无效：${parsed.error.issues[0]?.message ?? ""}`);
        }
      } else if (result.status === "invalid") {
        setRevision(result.revision);
        toast.error(`已保存的设置无效：${result.error}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [readRpc, toast]);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await statusRpc({}));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [statusRpc, toast]);

  const refreshChats = useCallback(async () => {
    try {
      const result = await chatsRpc({});
      setChatCatalog(result.chats);
      setUnmatchedChats(result.unmatched);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [chatsRpc, toast]);

  const refreshProviders = useCallback(async () => {
    try {
      const result = await providersRpc({});
      setProviders(result.providers);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [providersRpc, toast]);

  const refreshAll = useCallback(() => {
    // Load independently: the status card must not wait for the group list or
    // provider discovery, both of which can take several seconds.
    void refreshStatus();
    void refreshChats();
    void refreshProviders();
  }, [refreshChats, refreshProviders, refreshStatus]);

  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const loadIssueBase = useCallback(
    async (chatId: string, action: "status" | "create" | "test" | "clear" = "status") => {
      setIssueBusy((current) => ({ ...current, [chatId]: true }));
      setIssueErrors((current) => ({ ...current, [chatId]: null }));
      try {
        let current = await issueBaseRpc({ action, chatId });
        setIssueBases((bases) => ({ ...bases, [chatId]: current }));
        // Creation runs as a background job in the plugin; poll until it
        // settles so the button can show a real result instead of a spinner.
        for (let attempt = 0; current.state === "creating" && attempt < 60; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          current = await issueBaseRpc({ action: "status", chatId });
          setIssueBases((bases) => ({ ...bases, [chatId]: current }));
        }
        if (current.state === "error") {
          setIssueErrors((errors) => ({ ...errors, [chatId]: current.error }));
        }
        if (current.state === "ready" && current.baseToken && current.tableId) {
          const baseToken = current.baseToken;
          const tableId = current.tableId;
          const baseUrl = current.baseUrl ?? "";
          setDraft((draft) => {
            if (!draft) return draft;
            const binding = draft.chats.find((chat) => chat.chatId === chatId);
            if (!binding || binding.issueBaseToken.trim()) return draft;
            return {
              ...draft,
              chats: draft.chats.map((chat) =>
                chat.chatId === chatId
                  ? { ...chat, issueBaseToken: baseToken, issueTableId: tableId, issueBaseUrl: baseUrl }
                  : chat,
              ),
            };
          });
        }
        return current;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setIssueErrors((errors) => ({ ...errors, [chatId]: message }));
        toast.error(message);
        return null;
      } finally {
        setIssueBusy((current) => ({ ...current, [chatId]: false }));
      }
    },
    [issueBaseRpc, toast],
  );

  useEffect(() => {
    if (selection.kind !== "issues" || !draft) return;
    // Load every binding so an auto-created Base in plugin-data shows up even
    // before the user flips this chat's tracking switch.
    for (const chat of draft.chats) {
      void loadIssueBase(chat.chatId, "status");
    }
    // Load once per page visit; explicit buttons refresh individual chats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection.kind, loadIssueBase]);

  const patchDraft = useCallback((patch: Partial<BotValues>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const patchBinding = useCallback((chatId: string, patch: Partial<ChatBinding>) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        chats: current.chats.map((chat) => (chat.chatId === chatId ? { ...chat, ...patch } : chat)),
      };
    });
  }, []);

  const boundIds = useMemo(() => new Set(draft?.chats.map((chat) => chat.chatId) ?? []), [draft]);

  const addBinding = useCallback(
    (chatId: string, chatName = "") => {
      if (!chatId) return;
      setDraft((current) => {
        if (!current || current.chats.some((chat) => chat.chatId === chatId)) return current;
        const catalogName = chatName || chatCatalog.find((chat) => chat.chatId === chatId)?.name || "";
        return {
          ...current,
          chats: [
            ...current.chats,
            {
              chatId,
              chatName: catalogName,
              provider: providers[0]?.id ?? "",
              model: "",
              thinkingOptionId: "",
              permission: "",
              allowedUsers: [],
              cwd: "",
              systemPrompt: "",
              replyStyle: "default",
              replyStylePrompt: "",
              replyRewrite: "off",
              rewriteProvider: "",
              rewriteModel: "",
              replyFormat: "markdown",
              mentionOnReply: "off",
              allowAgentDelegation: false,
              rewriteIgnoreStyle: false,
              issueTracking: "off",
              issueAiClassify: true,
              issueAiStatusReview: true,
              issueAiProvider: "",
              issueAiModel: "",
              issueBaseToken: "",
              issueTableId: "",
              issueBaseUrl: "",
              issueReactionAccept: true,
              issueReactionEmojis: [...DEFAULT_ISSUE_REACTION_EMOJIS],
              issueAcceptRequester: true,
              issueAcceptUsers: [],
            },
          ],
        };
      });
      setSelection({ kind: "binding", chatId });
    },
    [chatCatalog, providers],
  );

  const removeBinding = useCallback((chatId: string) => {
    setDraft((current) =>
      current ? { ...current, chats: current.chats.filter((chat) => chat.chatId !== chatId) } : current,
    );
    setSelection({ kind: "none" });
  }, []);

  const selectProvider = useCallback(
    (chatId: string, provider: string) => {
      // Model/thinking/permission ids are provider-specific; keeping a stale
      // value would make the next agents.create() reject the config.
      patchBinding(chatId, { provider, model: "", thinkingOptionId: "", permission: "" });
    },
    [patchBinding],
  );

  const selectModel = useCallback(
    (chatId: string, model: string) => {
      patchBinding(chatId, { model, thinkingOptionId: "" });
    },
    [patchBinding],
  );

  const addAllowedUser = useCallback((chatId: string, user: LarkBotChatMember) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        chats: current.chats.map((chat) => {
          if (chat.chatId !== chatId || chat.allowedUsers.some((entry) => entry.openId === user.openId)) {
            return chat;
          }
          return { ...chat, allowedUsers: [...chat.allowedUsers, { openId: user.openId, name: user.name }] };
        }),
      };
    });
  }, []);

  const removeAllowedUser = useCallback((chatId: string, openId: string) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        chats: current.chats.map((chat) =>
          chat.chatId === chatId
            ? { ...chat, allowedUsers: chat.allowedUsers.filter((entry) => entry.openId !== openId) }
            : chat,
        ),
      };
    });
  }, []);

  const addAllowedFromText = useCallback(
    (chatId: string) => {
      const text = (allowedDrafts[chatId] ?? "").trim();
      if (!text) return;
      const tokens = text.split(/[\s,，;；]+/u).map((token) => token.trim()).filter(Boolean);
      const invalid = tokens.find((token) => !token.startsWith("ou_"));
      if (invalid) {
        toast.error(`open_id 应以 ou_ 开头：${invalid}`);
        return;
      }
      const names = new Map<string, string>();
      for (const chat of draft?.chats ?? []) {
        for (const user of chat.allowedUsers) names.set(user.openId, user.name);
      }
      for (const member of memberCatalogs[chatId]?.members ?? []) names.set(member.openId, member.name);
      for (const openId of new Set(tokens)) {
        addAllowedUser(chatId, { openId, name: names.get(openId) ?? "" });
      }
      setAllowedDrafts((current) => ({ ...current, [chatId]: "" }));
    },
    [addAllowedUser, allowedDrafts, draft, memberCatalogs, toast],
  );

  const addAcceptUser = useCallback((chatId: string, user: { openId: string; name: string }) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        chats: current.chats.map((chat) => {
          if (chat.chatId !== chatId || chat.issueAcceptUsers.some((entry) => entry.openId === user.openId)) {
            return chat;
          }
          return { ...chat, issueAcceptUsers: [...chat.issueAcceptUsers, user] };
        }),
      };
    });
  }, []);

  const removeAcceptUser = useCallback((chatId: string, openId: string) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        chats: current.chats.map((chat) =>
          chat.chatId === chatId
            ? { ...chat, issueAcceptUsers: chat.issueAcceptUsers.filter((entry) => entry.openId !== openId) }
            : chat,
        ),
      };
    });
  }, []);

  const addAcceptFromText = useCallback(
    (chatId: string) => {
      const text = (acceptDrafts[chatId] ?? "").trim();
      if (!text) return;
      const tokens = text.split(/[\s,，;；]+/u).map((token) => token.trim()).filter(Boolean);
      const invalid = tokens.find((token) => !token.startsWith("ou_"));
      if (invalid) {
        toast.error(`open_id 应以 ou_ 开头：${invalid}`);
        return;
      }
      const names = new Map<string, string>();
      for (const chat of draft?.chats ?? []) {
        for (const user of chat.issueAcceptUsers) names.set(user.openId, user.name);
      }
      for (const member of memberCatalogs[chatId]?.members ?? []) names.set(member.openId, member.name);
      for (const openId of new Set(tokens)) {
        addAcceptUser(chatId, { openId, name: names.get(openId) ?? "" });
      }
      setAcceptDrafts((current) => ({ ...current, [chatId]: "" }));
    },
    [acceptDrafts, addAcceptUser, draft, memberCatalogs, toast],
  );

  const loadMembers = useCallback(
    async (chatId: string) => {
      setMemberCatalogs((current) => ({
        ...current,
        [chatId]: { loading: true, members: current[chatId]?.members ?? [], error: null },
      }));
      try {
        const result = await chatMembersRpc({ chatId });
        setMemberCatalogs((current) => ({
          ...current,
          [chatId]: { loading: false, members: result.members, error: result.error },
        }));
      } catch (error) {
        setMemberCatalogs((current) => ({
          ...current,
          [chatId]: {
            loading: false,
            members: current[chatId]?.members ?? [],
            error: error instanceof Error ? error.message : String(error),
          },
        }));
      }
    },
    [chatMembersRpc],
  );

  const dirty =
    draft !== null && loaded !== null && JSON.stringify(normalize(draft)) !== JSON.stringify(normalize(loaded));
  const bindingsValid = (draft?.chats ?? []).every((chat) => chat.provider.trim().length > 0);

  const discard = useCallback(() => {
    setDraft(loaded);
  }, [loaded]);

  const persistDraft = useCallback(
    async (values: BotValues, message: string): Promise<boolean> => {
      if (revision === null || savingRef.current) return false;
      savingRef.current = true;
      setSaving(true);
      try {
        const result = await writeRpc({ revision, values: normalize(values) });
        if (result.status === "saved") {
          setRevision(result.revision);
          const parsed = botValuesSchema.safeParse(result.values ?? {});
          if (parsed.success) {
            setLoaded(parsed.data);
            setDraft(parsed.data);
          }
          toast.show(message);
          void refreshStatus();
          return true;
        }
        if (result.status === "conflict") {
          toast.error("设置已被其他端修改，已重新加载，请再次操作");
          await reload();
          return false;
        }
        toast.error(`保存失败：${result.error}`);
        return false;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [reload, refreshStatus, revision, toast, writeRpc],
  );

  const save = useCallback(() => {
    if (!draft) return;
    void persistDraft(draft, "已保存，机器人设置已生效");
  }, [draft, persistDraft]);

  /** Switch to the app just created by the scan flow: clear the plugin's
   * saved credentials so lark-cli's new keychain config takes over. */
  const applyScannedApp = useCallback(
    async (appId: string): Promise<boolean> => {
      if (!draft) return false;
      setConfirmingUnbind(false);
      // Only SAVED credentials override lark-cli. If the draft was merely
      // cleared without saving, the old values still win and must be written.
      const savedOverrides = Boolean(loaded?.appId.trim() || loaded?.appSecret);
      const needsEnable = !draft.enabled;
      if (!savedOverrides && !needsEnable) {
        // Nothing saved overrides lark-cli; the server already restarted the
        // consumers. Drop any unsaved credential text so a later save cannot
        // accidentally switch back.
        if (draft.appId || draft.appSecret) patchDraft({ appId: "", appSecret: "" });
        void refreshStatus();
        return true;
      }
      return persistDraft(
        { ...draft, appId: "", appSecret: "", enabled: true },
        `已创建并切换到新应用 ${appId}；当前设置已保存、旧凭证已清空、监听已启用`,
      );
    },
    [draft, loaded, patchDraft, persistDraft, refreshStatus],
  );

  /** Keep lark-cli's app and its keychain secret, but drop the plaintext copy
   * the plugin may have saved. */
  const useCurrentApp = useCallback(() => {
    const appId = status?.currentAppId;
    if (!draft || !appId) return;
    setConfirmingUnbind(false);
    void persistDraft(
      { ...draft, appId: "", appSecret: "", enabled: true },
      `已改用 lark-cli 当前应用 ${appId}`,
    );
  }, [draft, persistDraft, status?.currentAppId]);

  /** Use the manually entered App ID/Secret and make sure listening resumes. */
  const useManualApp = useCallback(() => {
    if (!draft) return;
    if (!draft.appId.trim() || !draft.appSecret) {
      toast.error("请先填写 App ID 和 App Secret");
      return;
    }
    setConfirmingUnbind(false);
    void persistDraft({ ...draft, enabled: true }, "已保存应用凭证；服务端验证通过后会切换到该应用");
  }, [draft, persistDraft, toast]);

  /** Stop listening and clear plugin credentials; keep the Feishu app and
   * lark-cli's own configuration untouched. */
  const unbindBot = useCallback(() => {
    if (!draft) return;
    setConfirmingUnbind(false);
    void persistDraft(
      { ...draft, enabled: false, appId: "", appSecret: "" },
      "已解绑当前机器人；事件监听已停止，lark-cli 配置保持不变",
    );
  }, [draft, persistDraft]);

  const reenableBot = useCallback(() => {
    if (!draft) return;
    setConfirmingUnbind(false);
    void persistDraft({ ...draft, enabled: true }, "已重新启用事件监听");
  }, [draft, persistDraft]);

  if (!draft || !loaded) {
    return (
      <View onLayout={onPaneLayout} style={{ flex: 1, backgroundColor: colors().surface0, alignItems: "center", justifyContent: "center", gap: 12 }}>
        <ActivityIndicator color={colors().accent} />
        <Text accessibilityLiveRegion="polite" style={{ color: colors().foregroundMuted, fontSize: 13 }}>正在加载飞书机器人设置…</Text>
      </View>
    );
  }

  const consumer = status
    ? !status.enabled
      ? { text: "已停止 · 未启用", tone: "muted" as const }
      : (CONSUMER_LABELS[status.consumerState] ?? { text: status.consumerState, tone: "muted" as const })
    : null;
  const cardConsumer = status
    ? (CARD_CONSUMER_LABELS[status.cardConsumerState] ?? { text: status.cardConsumerState, tone: "muted" as const })
    : null;
  const showStatus = selection.kind === "status" || (wide && selection.kind === "none");
  const saveDisabled = !dirty || !bindingsValid || revision === null || saving;
  const invalidBinding = !bindingsValid && (selection.kind !== "none" || dirty);
  const detailContentStyle: ViewStyle = {
    paddingHorizontal: wide ? 26 : 14, paddingVertical: wide ? 24 : 14, paddingBottom: 28,
    gap: 14, maxWidth: 934, width: "100%", alignSelf: "center",
  };
  const addableChats = [
    ...chatCatalog
      .filter((chat) => !boundIds.has(chat.chatId))
      .map((chat) => ({ chatId: chat.chatId, label: chat.name || chat.chatId, chatName: chat.name })),
    ...unmatchedChats
      .filter((chat) => !boundIds.has(chat.chatId))
      .map((chat) => {
        const peerName = chat.peerName?.trim() ?? "";
        const department = chat.peerDepartment?.trim() ?? "";
        const tenant = chat.peerOrganization?.trim() ?? "";
        // Department paths often start with the tenant name; don't repeat it.
        const organization =
          department && tenant && !department.includes(tenant)
            ? `${department} · ${tenant}`
            : department || tenant;
        const fallback = chat.peerOpenId ? `open_id ${chat.peerOpenId}` : "";
        return {
          chatId: chat.chatId,
          label:
            chat.chatType === "p2p"
              ? peerName
                ? `单聊 · ${peerName}`
                : `单聊 ${chat.chatId}`
              : `会话 ${chat.chatId}`,
          note: [organization || fallback, "最近有人给机器人发过消息"].filter(Boolean).join(" · "),
          chatName: peerName,
        };
      }),
  ];
  const selectedBinding = selection.kind === "binding"
    ? draft.chats.find((chat) => chat.chatId === selection.chatId) ?? null
    : null;

  const navRow = (
    key: string, icon: string, title: string, subtitle: string, active: boolean, onPress: () => void,
    stateTone?: StatusTone,
  ) => (
    <HoverPressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={({ hovered, pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52,
        backgroundColor: active || pressed || hovered ? colors().surface2 : "transparent",
        borderWidth: 1, borderColor: active ? colors().border : "transparent",
        borderRadius: 10, paddingVertical: 8, paddingHorizontal: 9,
      })}
    >
      <View style={{
        width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center",
        backgroundColor: active ? colors().accent : colors().surface0,
      }}>
        <Icon name={icon} size={15} color={active ? colors().accentForeground : colors().foregroundMuted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: colors().foreground, fontSize: 13, fontWeight: "600" }}>
          {title}
        </Text>
        {subtitle ? <Text numberOfLines={1} style={{ color: colors().foregroundMuted, fontSize: 11 }}>{subtitle}</Text> : null}
      </View>
      {stateTone ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: toneColor(stateTone) }} /> : null}
      {!wide ? <Icon name="ChevronRight" size={14} color={colors().foregroundMuted} /> : null}
    </HoverPressable>
  );

  const listPane = (
    <View
      style={{
        width: wide ? NAV_WIDTH : undefined,
        flex: wide ? undefined : 1,
        flexShrink: 0,
        backgroundColor: colors().surface1,
        borderRightWidth: wide ? 1 : 0,
        borderRightColor: colors().border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 11, padding: 14, borderBottomWidth: 1, borderBottomColor: colors().border }}>
        <View style={{ width: 36, height: 36, borderRadius: 10, justifyContent: "center", alignItems: "center", backgroundColor: colors().accent }}>
          <Icon name="MessageCircle" size={19} color={colors().accentForeground} />
        </View>
        <Text accessibilityRole="header" numberOfLines={1} style={{ fontSize: 16, fontWeight: "700", color: colors().foreground, flex: 1 }}>飞书机器人</Text>
        <HoverPressable
          accessibilityRole="button"
          accessibilityLabel="刷新设置状态"
          onPress={refreshAll}
          style={({ hovered, pressed }) => ({
            width: 36, height: 36, borderRadius: 8, alignItems: "center", justifyContent: "center",
            backgroundColor: hovered || pressed ? colors().surface2 : "transparent",
          })}
        >
          <Icon name="RefreshCw" size={16} color={colors().foregroundMuted} />
        </HoverPressable>
      </View>
      {/* Saving stays reachable on the stacked list view too. */}
      {!wide && dirty ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: 12, paddingVertical: 8 }}>
          <Text style={{ color: colors().statusWarning, fontSize: 12, flex: 1 }}>有未保存的修改</Text>
          <PrimaryButton label="放弃" onPress={discard} subtle disabled={saving} />
          <PrimaryButton label={saving ? "保存中…" : "保存"} onPress={() => void save()} disabled={saveDisabled} />
        </View>
      ) : null}
      <ScrollView contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 12, gap: 4 }}>
        <Text style={{ fontSize: 11, fontWeight: "700", color: colors().foregroundMuted, paddingHorizontal: 9, paddingVertical: 4 }}>
          设置
        </Text>
        {navRow(
          "status",
          PAGE_ICONS.status,
          "运行状态",
          consumer?.text ?? "正在检查…",
          showStatus,
          () => setSelection({ kind: "status" }),
          consumer?.tone,
        )}
        {navRow(
          "credentials",
          PAGE_ICONS.credentials,
          "应用凭证",
          !draft.enabled
            ? "已停止 · 未启用"
            : draft.appId.trim() || status?.currentAppId || "沿用 lark-cli",
          selection.kind === "credentials",
          () => setSelection({ kind: "credentials" }),
        )}
        {navRow("global", PAGE_ICONS.global, "全局设置", "回复、通知与限制", selection.kind === "global", () => setSelection({ kind: "global" }))}
        {navRow(
          "issues",
          PAGE_ICONS.issues,
          "问题跟踪",
          draft.chats.some((chat) => chat.issueBaseToken.trim())
            ? `${draft.chats.filter((chat) => chat.issueBaseToken.trim()).length} 个会话已配置`
            : "按会话配置文档",
          selection.kind === "issues",
          () => setSelection({ kind: "issues" }),
        )}

        <View style={{ marginTop: 10, marginBottom: 4, marginHorizontal: 8 }}><Divider /></View>
        <Text style={{ fontSize: 11, fontWeight: "700", color: colors().foregroundMuted, paddingHorizontal: 9, paddingVertical: 4 }}>
          会话绑定（{draft.chats.length}）
        </Text>
        {navRow("add", PAGE_ICONS.add, "添加会话", "浏览机器人可见的会话", selection.kind === "add", () => setSelection({ kind: "add" }))}
        {draft.chats.map((binding) => {
          const providerLabel = binding.provider.trim()
            ? findProvider(providers, binding.provider)?.label ?? binding.provider
            : "未选择 provider";
          return navRow(
            binding.chatId, PAGE_ICONS.binding, bindingDisplayName(binding), providerLabel,
            selection.kind === "binding" && selection.chatId === binding.chatId,
            () => setSelection({ kind: "binding", chatId: binding.chatId }),
            binding.provider.trim() ? undefined : "warning",
          );
        })}
      </ScrollView>
    </View>
  );

  const pageTitle =
    selection.kind === "binding" ? (selectedBinding ? bindingDisplayName(selectedBinding) : "会话绑定")
    : selection.kind === "add" ? "添加会话绑定"
    : showStatus ? "运行状态"
    : selection.kind === "credentials" ? "飞书应用凭证"
    : selection.kind === "issues" ? "问题跟踪"
    : selection.kind === "global" ? "全局设置"
    : "飞书机器人";

  const detailPane = (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: colors().surface0 }}>
      <View style={{
        borderBottomWidth: 1,
        borderBottomColor: colors().border,
        backgroundColor: colors().surface1,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: wide ? 64 : 56, paddingHorizontal: wide ? 22 : 12, paddingVertical: 10 }}>
          {!wide ? (
            <HoverPressable
              accessibilityRole="button"
              accessibilityLabel="返回列表"
              onPress={() => setSelection({ kind: "none" })}
              style={({ hovered, pressed }) => ({
                width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 8,
                backgroundColor: hovered || pressed ? colors().surface2 : "transparent",
              })}
            >
              <Icon name="ArrowLeft" size={18} color={colors().foreground} />
            </HoverPressable>
          ) : (
            <Icon name={PAGE_ICONS[selection.kind]} size={18} color={colors().foregroundMuted} />
          )}
          <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors().foreground, fontSize: wide ? 17 : 15, fontWeight: "700", flex: 1, minWidth: 0 }}>
            {pageTitle}
          </Text>
          {dirty ? <PrimaryButton label="放弃" onPress={discard} subtle disabled={saving} /> : null}
          {dirty || (!showStatus && selection.kind !== "add") ? (
            <PrimaryButton label={saving ? "保存中…" : "保存"} onPress={() => void save()} disabled={saveDisabled} />
          ) : null}
        </View>
        {dirty || invalidBinding ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: wide ? 22 : 12, paddingBottom: 8 }}>
            {dirty ? <Pill text="有未保存的修改" tone="warning" /> : null}
            {invalidBinding ? <Pill text="有绑定未选 provider" tone="danger" /> : null}
          </View>
        ) : null}
      </View>

      {selection.kind === "binding" && selectedBinding ? (
        <BindingEditor
          key={selectedBinding.chatId}
          binding={selectedBinding}
          providers={providers}
          memberCatalog={memberCatalogs[selectedBinding.chatId]}
          allowedText={allowedDrafts[selectedBinding.chatId] ?? ""}
          onPatch={(patch) => patchBinding(selectedBinding.chatId, patch)}
          onSelectProvider={(provider) => selectProvider(selectedBinding.chatId, provider)}
          onSelectModel={(model) => selectModel(selectedBinding.chatId, model)}
          onRemove={() => removeBinding(selectedBinding.chatId)}
          onAllowedTextChange={(text) => setAllowedDrafts((current) => ({ ...current, [selectedBinding.chatId]: text }))}
          onAddAllowedFromText={() => addAllowedFromText(selectedBinding.chatId)}
          onAddAllowedUser={(user) => addAllowedUser(selectedBinding.chatId, user)}
          onRemoveAllowedUser={(openId) => removeAllowedUser(selectedBinding.chatId, openId)}
          onLoadMembers={() => { void loadMembers(selectedBinding.chatId); }}
        />
      ) : selection.kind === "add" ? (
        <AddChatPicker addable={addableChats} onPick={addBinding} />
      ) : showStatus ? (
        <ScrollView contentContainerStyle={detailContentStyle}>
          <Card>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View style={{ flex: 1 }}><CardTitle text="连接与身份" /></View>
              <PrimaryButton label="刷新状态" subtle onPress={() => void refreshStatus()} />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ConnectionTile label="消息监听" icon="Radio" state={consumer} error={status?.enabled ? status.lastError : null} />
              <ConnectionTile label="卡片回调" icon="MousePointer2" state={cardConsumer} error={status?.enabled ? status.cardLastError : null} />
            </View>
            <Divider />
            <InfoRow
              label="lark-cli"
              value={status === null ? "正在检查…" : status.cliPath ?? "未找到（请在全局设置填写路径）"}
              danger={status !== null && !status.cliPath}
            />
            <InfoRow label="当前应用" value={status === null ? "正在检查…" : status.currentAppId ?? "未知"} />
            <InfoRow label="机器人身份" value={status === null ? "正在检查…" : status.botOpenId ?? "尚未读取"} />
          </Card>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <StatusMetric label="处理中" icon="Activity" value={status?.sessions.filter((session) => session.busy).length} />
            <StatusMetric label="排队消息" icon="ListOrdered" value={status?.sessions.reduce((total, session) => total + session.queued, 0)} attention />
            <StatusMetric label="待答问题" icon="CircleHelp" value={status?.pendingQuestions} attention />
          </View>
          <Card>
            <CardTitle
              text={status === null ? "话题会话" : `话题会话（${status.sessions.length}）`}
            />
            {status === null ? (
              <Text style={{ color: colors().foregroundMuted, fontSize: 13 }}>正在读取状态…</Text>
            ) : status.sessions.length === 0 ? (
              <Text style={{ color: colors().foregroundMuted, fontSize: 13 }}>暂无进行中的话题会话。</Text>
            ) : (
              status.sessions.map((session) => (
                <SessionRow key={session.topicKey} session={session} />
              ))
            )}
          </Card>
          <Card>
            <CardTitle
              text={status === null ? "定时任务" : `定时任务（${status.cron.length}）`}
              hint="在飞书会话中用 /cron 管理。"
            />
            {status === null ? (
              <Text style={{ color: colors().foregroundMuted, fontSize: 13 }}>正在读取状态…</Text>
            ) : status.cron.length === 0 ? (
              <Text style={{ color: colors().foregroundMuted, fontSize: 13 }}>
                暂无定时任务。可在会话里发送 /cron add 0 6 * * * 总结 GitHub trending。
              </Text>
            ) : (
              status.cron.map((job) => <CronJobRow key={job.id} job={job} />)
            )}
          </Card>
        </ScrollView>
      ) : selection.kind === "credentials" ? (
        <ScrollView contentContainerStyle={detailContentStyle}>
          <Card>
            <CardTitle
              text="使用已有应用"
              hint="已经在飞书开放平台创建过应用时，从下面两种方式中选一种"
            />
            <InfoRow
              label="当前生效"
              value={
                status
                  ? status.currentAppId
                    ? `${status.currentAppId} · ${loaded.appId.trim() === status.currentAppId ? "插件保存" : "lark-cli"}`
                    : "未配置"
                  : "读取中…"
              }
              danger={status !== null && !status.currentAppId}
            />
            <Divider />
            <SectionLabel text="方式一 · 沿用 lark-cli 当前应用" />
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <PrimaryButton
                label="使用 lark-cli 当前应用"
                onPress={useCurrentApp}
                disabled={!status?.currentAppId || saving}
              />
            </View>
            <Text style={{ fontSize: 11, color: colors().foregroundMuted, lineHeight: 17 }}>
              清空插件内保存的凭证，改用 lark-cli 钥匙串里的 App Secret；不会改动飞书应用。
            </Text>
            <Divider />
            <SectionLabel text="方式二 · 手动填写凭证" />
            <FieldLabel text="App ID（cli_ 开头）" />
            <TextInput
              value={draft.appId}
              placeholder="cli_xxxxxxxx"
              placeholderTextColor={colors().foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(text) => patchDraft({ appId: text })}
              style={inputStyle()}
            />
            <FieldLabel text="App Secret（明文显示）" />
            <TextInput
              value={draft.appSecret}
              placeholder="与 App ID 一起填写才生效"
              placeholderTextColor={colors().foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(text) => patchDraft({ appSecret: text })}
              style={inputStyle()}
            />
            {status?.currentAppId && draft.appId.trim() && draft.appId.trim() !== status.currentAppId ? (
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>
                保存后将切换到 {draft.appId.trim()}（当前 {status.currentAppId}）。
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <PrimaryButton
                label={draft.enabled ? "保存并使用这个应用" : "保存、启用并使用这个应用"}
                onPress={useManualApp}
                disabled={!draft.appId.trim() || !draft.appSecret || saving}
              />
            </View>
            {!draft.enabled ? (
              <Text style={{ fontSize: 12, color: colors().statusWarning }}>
                当前事件监听已停止；点上面的按钮会同时启用。
              </Text>
            ) : null}
            <Text style={{ fontSize: 11, color: colors().foregroundMuted, lineHeight: 17 }}>
              App Secret 在飞书开发者后台「凭证与基础信息」页复制；已有配置的 Secret 存在系统钥匙串里、无法回显。
              按当前本地使用场景，这份值会明文保存在 Paseo 设置中并明文显示，请确保本机账户与备份安全。
            </Text>
          </Card>
          <Card>
            <CardTitle
              text="创建新应用（扫码）"
              hint="没有可用的已有应用时，用飞书扫码创建一个新的 PersonalAgent 应用；会替换 lark-cli 默认应用配置"
            />
            <AppCreationSection
              currentAppId={status?.currentAppId ?? null}
              storedAppId={draft.appId}
              onCreated={applyScannedApp}
            />
          </Card>
          <Card>
            <CardTitle
              text="解绑当前机器人"
              hint="停止接收新消息并清空插件内保存的凭证；不会删除飞书应用，也不会改动 lark-cli 配置。已开始的轮次可能仍会完成并回复"
            />
            {!draft.enabled ? (
              <>
                <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>
                  当前已停止监听。飞书应用和 lark-cli 配置都还在，可随时重新启用。
                </Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <PrimaryButton label="重新启用事件监听" onPress={reenableBot} disabled={saving} />
                </View>
              </>
            ) : confirmingUnbind ? (
              <>
                <Text style={{ fontSize: 12, color: colors().statusWarning }}>
                  确定解绑？将停止事件监听，并清空插件内保存的 App ID / Secret。飞书应用和 lark-cli 配置不受影响。
                </Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <PrimaryButton label="确认解绑" danger onPress={unbindBot} disabled={saving} />
                  <PrimaryButton label="取消" subtle onPress={() => setConfirmingUnbind(false)} />
                </View>
              </>
            ) : (
              <View style={{ flexDirection: "row", gap: 8 }}>
                <PrimaryButton
                  label="解绑并停止监听"
                  danger
                  onPress={() => setConfirmingUnbind(true)}
                  disabled={saving}
                />
              </View>
            )}
          </Card>
        </ScrollView>
      ) : selection.kind === "issues" ? (
        <ScrollView contentContainerStyle={detailContentStyle}>
          <Card>
            <CardTitle
              text="问题跟踪"
              hint="每个会话最多一个文档；同一个文档可以给多个会话复用（填相同 token/table）。机器人只在被 @ 时推进状态，不自动跑所有话题"
            />
            <ToggleRow
              label="未配置时自动创建"
              hint="会话开启采集但还没有文档时，首个话题触发自动建表并授权该群；已配置时不会重复创建"
              value={draft.issueAutoCreate}
              onChange={(value) => patchDraft({ issueAutoCreate: value })}
            />
            <FieldLabel text="自动创建的 Base 名称" />
            <TextInput
              value={draft.issueBaseName}
              placeholder="问题跟踪"
              placeholderTextColor={colors().foregroundMuted}
              onChangeText={(text) => patchDraft({ issueBaseName: text })}
              style={inputStyle()}
            />
            <Text style={{ fontSize: 11, color: colors().foregroundMuted, lineHeight: 17 }}>
              「创建跟踪表」用机器人身份新建 Base + 首表 + 全部字段，并把该群加为可编辑协作者；使用已有表时，需在飞书里把机器人加为该 Base 的可编辑协作者，再点「测试连接」校验字段。
              「清除配置」只解除本会话与 Base 的关联并关闭采集，不删除飞书里的表；自动创建的表会记录在插件数据里，只清空输入框不会彻底解除，请用「清除配置」。
            </Text>
          </Card>
          {draft.chats.length === 0 ? (
            <Card>
              <Text style={{ color: colors().foregroundMuted, fontSize: 13 }}>
                还没有会话绑定。先在左侧添加会话，再回来为它配置文档。
              </Text>
            </Card>
          ) : (
            draft.chats.map((chat) => {
              const state = issueBases[chat.chatId];
              const busy = issueBusy[chat.chatId] === true;
              const error = issueErrors[chat.chatId] ?? state?.error ?? null;
              const issueState =
                state?.state === "ready"
                  ? { text: "已就绪", tone: "success" as const }
                  : state?.state === "creating"
                    ? { text: "创建中…", tone: "warning" as const }
                    : state?.state === "error"
                      ? { text: "需要处理", tone: "danger" as const }
                      : chat.issueBaseToken.trim()
                        ? { text: "未验证", tone: "warning" as const }
                        : { text: "未配置", tone: "muted" as const };
              const rowTone = issueState.tone === "success" ? "default" : issueState.tone;
              const issueAiProviderInfo = chat.issueAiProvider
                ? providers.find((candidate) => candidate.id === chat.issueAiProvider)
                : undefined;
              const unknownIssueAiProvider =
                chat.issueAiProvider && !issueAiProviderInfo ? chat.issueAiProvider : null;
              const unknownIssueAiModel =
                chat.issueAiModel && !issueAiProviderInfo?.models.some((model) => model.id === chat.issueAiModel)
                  ? chat.issueAiModel
                  : null;
              const issueAiModelValue = !chat.issueAiProvider
                ? "跟随绑定主模型"
                : `${issueAiProviderInfo?.label ?? chat.issueAiProvider} · ${
                    !chat.issueAiModel
                      ? "默认"
                      : issueAiProviderInfo?.models.find((model) => model.id === chat.issueAiModel)?.label ??
                        `${unknownIssueAiModel}（未在列表）`
                  }`;
              const memberCatalog = memberCatalogs[chat.chatId];
              const addableAcceptUsers = (memberCatalog?.members ?? []).filter(
                (member) => !chat.issueAcceptUsers.some((user) => user.openId === member.openId),
              );
              return (
                <Card key={chat.chatId}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        flexShrink: 1,
                        fontSize: 15,
                        fontWeight: "700",
                        color: colors().foreground,
                      }}
                    >
                      {bindingDisplayName(chat)}
                    </Text>
                    <Pill text={issueState.text} tone={issueState.tone} />
                  </View>
                  <ToggleRow
                    label="采集此群话题"
                    hint="新话题根消息（未 @ 也写）登记到本会话的 Base，@ 时推进状态。仅话题群有意义；普通群会把每条消息都当新话题"
                    value={chat.issueTracking === "auto"}
                    onChange={(value) => {
                      patchBinding(chat.chatId, { issueTracking: value ? "auto" : "off" });
                      if (value) void loadIssueBase(chat.chatId, "status");
                    }}
                  />
                  {chat.issueTracking === "auto" || chat.issueBaseToken.trim() ? (
                    <>
                      {error ? (
                        <Text style={{ color: colors().statusDanger, fontSize: 12 }}>{error}</Text>
                      ) : null}
                      {state?.missingFields?.length ? (
                        <Text style={{ color: colors().statusWarning, fontSize: 12 }}>
                          缺少字段：{state.missingFields.join("、")}。可到 Base 里补齐，或删掉重建。
                        </Text>
                      ) : null}
                      <ToggleRow
                        label="AI 判断是否纳入并分类"
                        hint="新话题先用「跟踪 AI 模型」（未单独配置时用绑定主模型）判断是否属于问题/需求并给出类型；模型失败时回退关键词。每个新话题多一次小模型调用"
                        value={chat.issueAiClassify}
                        onChange={(value) =>
                          patchBinding(chat.chatId, { issueAiClassify: value })
                        }
                      />
                      <ToggleRow
                        label="AI 判断评论是否可验收"
                        hint="评论出现已修复/已新增/已上线等词时，AI 读话题最近评论；只会把待处理/处理中自动推进到待验收，已修复/已发布仍需人确认"
                        value={chat.issueAiStatusReview}
                        onChange={(value) =>
                          patchBinding(chat.chatId, { issueAiStatusReview: value })
                        }
                      />
                      {chat.issueAiClassify || chat.issueAiStatusReview ? (
                        <SelectRow
                          label="跟踪 AI 模型"
                          value={issueAiModelValue}
                          tone={unknownIssueAiProvider || unknownIssueAiModel ? "warning" : "default"}
                          expanded={openIssueModelFields[chat.chatId] ?? false}
                          onPress={() =>
                            setOpenIssueModelFields((current) => ({
                              ...current,
                              [chat.chatId]: !(current[chat.chatId] ?? false),
                            }))
                          }
                        >
                          {providers.length > 0 ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                              <ChoicePill
                                label="跟随绑定主模型"
                                active={!chat.issueAiProvider}
                                onPress={() => patchBinding(chat.chatId, { issueAiProvider: "", issueAiModel: "" })}
                              />
                              {providers.map((candidate) => (
                                <ChoicePill
                                  key={candidate.id}
                                  label={candidate.label}
                                  active={chat.issueAiProvider === candidate.id}
                                  onPress={() => patchBinding(chat.chatId, { issueAiProvider: candidate.id, issueAiModel: "" })}
                                />
                              ))}
                              {unknownIssueAiProvider ? (
                                <ChoicePill
                                  label={`${unknownIssueAiProvider}（未在列表）`}
                                  active
                                  onPress={() => patchBinding(chat.chatId, { issueAiProvider: "", issueAiModel: "" })}
                                />
                              ) : null}
                            </View>
                          ) : (
                            <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>
                              未获取到 provider 列表；留空跟随绑定主模型。
                            </Text>
                          )}
                          {chat.issueAiProvider &&
                          ((issueAiProviderInfo?.models.length ?? 0) > 0 || unknownIssueAiModel) ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                              <ChoicePill
                                label="默认"
                                active={!chat.issueAiModel}
                                onPress={() => patchBinding(chat.chatId, { issueAiModel: "" })}
                              />
                              {issueAiProviderInfo?.models.map((model) => (
                                <ChoicePill
                                  key={model.id}
                                  label={model.label + (model.isDefault ? "（默认）" : "")}
                                  active={chat.issueAiModel === model.id}
                                  onPress={() => patchBinding(chat.chatId, { issueAiModel: model.id })}
                                />
                              ))}
                              {unknownIssueAiModel ? (
                                <ChoicePill
                                  label={`${unknownIssueAiModel}（未在列表）`}
                                  active
                                  onPress={() => patchBinding(chat.chatId, { issueAiModel: "" })}
                                />
                              ) : null}
                            </View>
                          ) : null}
                          <Text style={{ fontSize: 11, color: colors().foregroundMuted }}>
                            上面两个 AI 判断都用这个模型；分类只是取舍与打标，适合选便宜快的小模型。不选则跟随绑定主模型。
                          </Text>
                        </SelectRow>
                      ) : null}
                      <SelectRow
                        label="跟踪表"
                        value={
                          issueState.text +
                          (state?.state === "ready" && chat.issueTableId
                            ? ` · ${chat.issueTableId.slice(0, 14)}`
                            : "")
                        }
                        tone={rowTone}
                        expanded={openIssueFields[chat.chatId] ?? state?.state === "error"}
                        onPress={() =>
                          setOpenIssueFields((current) => ({
                            ...current,
                            [chat.chatId]: !(current[chat.chatId] ?? state?.state === "error"),
                          }))
                        }
                      >
                        <FieldLabel text="Base 链接（粘贴后自动提取 token）" />
                        <TextInput
                          value={chat.issueBaseUrl}
                          placeholder="https://xxx.feishu.cn/base/bascn..."
                          placeholderTextColor={colors().foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          onChangeText={(text) => {
                            const match = /\/base\/([A-Za-z0-9]+)/u.exec(text);
                            patchBinding(chat.chatId, {
                              issueBaseUrl: text,
                              ...(match?.[1] ? { issueBaseToken: match[1] } : {}),
                            });
                          }}
                          style={inputStyle()}
                        />
                        <FieldLabel text="Base token" />
                        <TextInput
                          value={chat.issueBaseToken}
                          placeholder="bascn..."
                          placeholderTextColor={colors().foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          onChangeText={(text) => patchBinding(chat.chatId, { issueBaseToken: text })}
                          style={inputStyle()}
                        />
                        <FieldLabel text="Table ID（tbl 开头）" />
                        <TextInput
                          value={chat.issueTableId}
                          placeholder="tbl..."
                          placeholderTextColor={colors().foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          onChangeText={(text) => patchBinding(chat.chatId, { issueTableId: text })}
                          style={inputStyle()}
                        />
                        <ToggleRow
                          label="允许用表情验收"
                          hint="提出人对机器人在本话题里的回复/验收卡片点认可的 emoji，记录为待验收时直接变已修复"
                          value={chat.issueReactionAccept}
                          onChange={(value) =>
                            patchBinding(chat.chatId, { issueReactionAccept: value })
                          }
                        />
                        <FieldLabel text="认可的 emoji（逗号分隔，区分大小写）" />
                        <TextInput
                          value={chat.issueReactionEmojis.join(", ")}
                          placeholder="OK, THUMBSUP, DONE, CheckMark"
                          placeholderTextColor={colors().foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          onChangeText={(text) =>
                            patchBinding(chat.chatId, {
                              issueReactionEmojis: text
                                .split(/[,，\s]+/u)
                                .map((emoji) => emoji.trim())
                                .filter(Boolean),
                            })
                          }
                          style={inputStyle()}
                        />
                        <ToggleRow
                          label="提出人默认可验收"
                          hint="关闭后只有下面额外验收人可以点卡片/表情；关闭且列表为空时，只能到 Base 手动改状态"
                          value={chat.issueAcceptRequester}
                          onChange={(value) =>
                            patchBinding(chat.chatId, { issueAcceptRequester: value })
                          }
                        />
                        <FieldLabel text="额外验收人（open_id）" />
                        {chat.issueAcceptUsers.length === 0 ? (
                          <Text style={{ color: colors().foregroundMuted, fontSize: 12 }}>
                            未配置额外验收人；当前由提出人验收。
                          </Text>
                        ) : (
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                            {chat.issueAcceptUsers.map((user) => (
                              <ChoicePill
                                key={user.openId}
                                label={`${user.name || user.openId} ×`}
                                active
                                onPress={() => removeAcceptUser(chat.chatId, user.openId)}
                              />
                            ))}
                          </View>
                        )}
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <TextInput
                            value={acceptDrafts[chat.chatId] ?? ""}
                            placeholder="ou_xxx，多个用逗号分隔"
                            placeholderTextColor={colors().foregroundMuted}
                            autoCapitalize="none"
                            autoCorrect={false}
                            returnKeyType="done"
                            onSubmitEditing={() => addAcceptFromText(chat.chatId)}
                            onChangeText={(text) =>
                              setAcceptDrafts((current) => ({ ...current, [chat.chatId]: text }))
                            }
                            style={inputStyle({ flex: 1 })}
                          />
                          <PrimaryButton
                            label="添加"
                            onPress={() => addAcceptFromText(chat.chatId)}
                            subtle
                          />
                          <PrimaryButton
                            label={memberCatalog?.loading ? "读取中…" : "读取群成员"}
                            onPress={() => void loadMembers(chat.chatId)}
                            subtle
                          />
                        </View>
                        {memberCatalog?.error ? (
                          <Text style={{ color: colors().statusDanger, fontSize: 12 }}>
                            读取群成员失败：{memberCatalog.error}。仍可手动填写 open_id。
                          </Text>
                        ) : null}
                        {addableAcceptUsers.length > 0 ? (
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                            {addableAcceptUsers.slice(0, 50).map((member) => (
                              <ChoicePill
                                key={member.openId}
                                label={member.name || member.openId}
                                active={false}
                                onPress={() =>
                                  addAcceptUser(chat.chatId, {
                                    openId: member.openId,
                                    name: member.name,
                                  })
                                }
                              />
                            ))}
                          </View>
                        ) : null}
                        <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>
                          验收人按 open_id 配置，与「允许 @ 的成员」相互独立；提出人由话题根消息发送者识别。
                          表情验收需要开发者后台开启事件 im.message.reaction.created_v1 并发布版本；不知道 emoji_type
                          时先点一次，插件日志会打印「忽略未配置的验收表情：XXX」，把 XXX 填进上面的列表即可。
                        </Text>
                        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                          <PrimaryButton
                            label={busy ? "处理中…" : "创建跟踪表"}
                            onPress={() => void loadIssueBase(chat.chatId, "create")}
                            disabled={busy || state?.state === "creating"}
                          />
                          <PrimaryButton
                            label="测试连接"
                            subtle
                            onPress={() => void loadIssueBase(chat.chatId, "test")}
                            disabled={busy || !chat.issueBaseToken.trim() || !chat.issueTableId.trim()}
                          />
                          {chat.issueBaseUrl ? (
                            <PrimaryButton
                              label="打开表"
                              subtle
                              onPress={() => void Linking.openURL(chat.issueBaseUrl)}
                            />
                          ) : null}
                          <PrimaryButton
                            label="清除配置"
                            danger
                            disabled={busy}
                            onPress={() => {
                              void (async () => {
                                const result = await loadIssueBase(chat.chatId, "clear");
                                if (!result) return;
                                const next = {
                                  ...draft,
                                  chats: draft.chats.map((entry) =>
                                    entry.chatId === chat.chatId
                                      ? {
                                          ...entry,
                                          issueTracking: "off" as const,
                                          issueBaseToken: "",
                                          issueTableId: "",
                                          issueBaseUrl: "",
                                        }
                                      : entry,
                                  ),
                                };
                                patchDraft(next);
                                void persistDraft(
                                  next,
                                  "已清除该会话的问题跟踪配置；飞书里的 Base 未删除",
                                );
                              })();
                            }}
                          />
                        </View>
                      </SelectRow>
                    </>
                  ) : null}
                </Card>
              );
            })
          )}
          <Card>
            <CardTitle text="状态说明" hint="机器人只推进到待验收；已修复和已发布由人确认" />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Pill text="待处理" tone="muted" />
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>→</Text>
              <Pill text="处理中" tone="warning" />
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>→</Text>
              <Pill text="待验收" tone="warning" />
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>→</Text>
              <Pill text="已修复" tone="success" />
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>→</Text>
              <Pill text="已发布" tone="success" />
              <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>；任意状态可关闭</Text>
            </View>
            <Text style={{ fontSize: 12, color: colors().foregroundMuted, lineHeight: 18 }}>
              {"· 待处理：新话题已登记，还没人 @ 机器人处理。"}
              {"\n· 处理中：机器人或人正在处理。"}
              {"\n· 待验收：机器人认为改完了，已发验收卡片。"}
              {"\n· 已修复：提出人验收通过，但不代表已发布。"}
              {"\n· 已发布：已上线，可在话题里发 /issue release 标记。"}
            </Text>
          </Card>
        </ScrollView>
      ) : selection.kind === "global" ? (
        <ScrollView contentContainerStyle={detailContentStyle}>
          <Card>
            <CardTitle text="监听与运行" hint="插件如何接收飞书消息、调用本机 lark-cli" />
            <ToggleRow
              label="启用事件监听"
              hint="关闭后停止接收飞书消息，保留应用、凭证与群绑定；重新开启即恢复"
              value={draft.enabled}
              onChange={(value) => patchDraft({ enabled: value })}
            />
            <FieldLabel text="lark-cli 路径（空 = 自动发现：PATH / nvm / Homebrew）" />
            <TextInput
              value={draft.larkCliPath}
              placeholder="留空自动发现"
              placeholderTextColor={colors().foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(text) => patchDraft({ larkCliPath: text })}
              style={inputStyle()}
            />
          </Card>
          <Card>
            <CardTitle text="回复与话题" hint="回答发到哪里、超长时如何处理" />
            <ToggleRow
              label="回复进话题"
              hint="回复挂在被 @ 消息的话题下，而不是群消息流"
              value={draft.replyInThread}
              onChange={(value) => patchDraft({ replyInThread: value })}
            />
            <ToggleRow
              label="长回复分段发送"
              hint="超过截断长度时按代码块安全地拆成多条话题回复，而不是直接截断"
              value={draft.replySplit}
              onChange={(value) => patchDraft({ replySplit: value })}
            />
            <NumberField
              label="单条回复长度"
              hint="超过该字符数后分段（关闭分段时截断）"
              value={draft.maxReplyChars}
              onChange={(value) => patchDraft({ maxReplyChars: value })}
              suffix="字符"
            />
            <NumberField
              label="每条回复最多分几段"
              hint="超出部分截断并提示去 Paseo 查看"
              value={draft.maxReplyChunks}
              onChange={(value) => patchDraft({ maxReplyChunks: value })}
              suffix="段"
            />
            <ToggleRow
              label="回复页脚"
              hint="在回答末尾追加模型、耗时和 token 用量"
              value={draft.replyFooter}
              onChange={(value) => patchDraft({ replyFooter: value })}
            />
          </Card>
          <Card>
            <CardTitle text="回执与通知" hint="处理过程中的可见性与提醒，只影响过程提示，不影响答案内容" />
            <FieldLabel text="收到 @ 后的回执方式（表情与文字二选一）" />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {ACK_MODE_OPTIONS.map((option) => (
                <ChoicePill
                  key={option.value}
                  label={option.label}
                  active={draft.ackMode === option.value}
                  onPress={() => patchDraft({ ackMode: option.value })}
                />
              ))}
            </View>
            <Text style={{ fontSize: 12, color: colors().foregroundMuted }}>
              {ACK_MODE_OPTIONS.find((option) => option.value === draft.ackMode)?.hint ?? ""}
            </Text>
            <ToggleRow
              label="处理进度卡片"
              hint="处理中原地更新一张卡片（用时、排队、当前工具）；需要机器人能发交互卡片"
              value={draft.progressCard}
              onChange={(value) => patchDraft({ progressCard: value })}
            />
            <ToggleRow
              label="权限请求通知到群"
              hint="默认关闭；开启后普通权限请求会发到话题，仍需在 Paseo 客户端批准"
              value={draft.notifyPermission}
              onChange={(value) => patchDraft({ notifyPermission: value })}
            />
            <ToggleRow
              label="问题卡片发到话题"
              hint="dsh 的 ask_user_question 以交互卡片发到话题，点选项即可回答；需在飞书后台开启 card.action.trigger"
              value={draft.questionCards}
              onChange={(value) => patchDraft({ questionCards: value })}
            />
            <ToggleRow
              label="提示未配置会话"
              hint="未绑定的会话 @ 机器人时回复一条配置提示"
              value={draft.notifyUnmatched}
              onChange={(value) => patchDraft({ notifyUnmatched: value })}
            />
          </Card>
          <Card>
            <CardTitle text="会话与工作区" hint="智能体会话如何创建、命名与归属" />
            <ToggleRow
              label="AI 生成会话标题"
              hint="新话题首次 @ 时用绑定的模型生成一句可读标题；失败或超时回退为清洗后的话题文本"
              value={draft.aiTitle}
              onChange={(value) => patchDraft({ aiTitle: value })}
            />
            <ToggleRow
              label="按会话划分 workspace"
              hint="每个会话一个以群名命名的 workspace，适合不同绑定指向不同项目目录；默认全部放进「飞书任务」"
              value={draft.workspacePerBinding}
              onChange={(value) => patchDraft({ workspacePerBinding: value })}
            />
          </Card>
          <Card>
            <CardTitle text="安全与限制" hint="谁能用、能用多少、能发什么文件" />
            <NumberField
              label="每人每小时请求上限"
              hint="0 = 不限；按发送者计，命令不占额度"
              value={draft.rateLimitPerHour}
              onChange={(value) => patchDraft({ rateLimitPerHour: value })}
              suffix="次/时"
            />
            <ToggleRow
              label="回传生成的附件"
              hint="允许智能体通过 lark-bot-send 把图片/文件发回话题（路径限定在工作目录或临时目录）"
              value={draft.attachmentSend}
              onChange={(value) => patchDraft({ attachmentSend: value })}
            />
            <NumberField
              label="附件大小上限"
              hint="出站附件的单文件上限；入站文件另有 20MB 限制"
              value={draft.attachmentMaxMb}
              onChange={(value) => patchDraft({ attachmentMaxMb: value })}
              suffix="MB"
            />
          </Card>
        </ScrollView>
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 8 }}>
          <Text style={{ color: colors().foreground, fontSize: 15, fontWeight: "600" }}>
            {draft.chats.length === 0 ? "还没有会话绑定" : "选择一个会话绑定"}
          </Text>
          <Text style={{ color: colors().foregroundMuted, fontSize: 13, textAlign: "center" }}>
            {draft.chats.length === 0
              ? "点左侧「＋ 添加会话」把机器人所在的飞书群绑定到 provider；绑定后群里 @ 机器人即可使用。"
              : "从左侧选择会话编辑 provider、模型与权限，或在「设置」里查看运行状态。"}
          </Text>
        </View>
      )}
    </View>
  );

  return (
    <View
      onLayout={onPaneLayout}
      style={{ flex: 1, minWidth: 0, flexDirection: wide ? "row" : "column", backgroundColor: colors().surface0 }}
    >
      {wide || selection.kind === "none" ? listPane : null}
      {wide || selection.kind !== "none" ? detailPane : null}
    </View>
  );
}

function ConnectionTile({ label, icon, state, error }: { label: string; icon: string; state: ListenerStatus | null; error: string | null }) {
  const c = colors();
  return (
    <View style={{ flexGrow: 1, flexBasis: 175, minWidth: 0, padding: 11, borderRadius: 10, backgroundColor: c.surface0, gap: 7 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <Icon name={icon} size={15} color={c.foregroundMuted} />
        <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{label}</Text>
      </View>
      <Pill text={state?.text ?? "正在检查…"} tone={state?.tone ?? "muted"} />
      {error ? <Text selectable style={{ fontSize: 12, lineHeight: 17, color: c.statusDanger }}>{error}</Text> : null}
    </View>
  );
}

function StatusMetric({ label, icon, value, attention }: { label: string; icon: string; value?: number; attention?: boolean }) {
  const c = colors();
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 6, borderRadius: 12, padding: 11, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border }}>
      <Icon name={icon} size={15} color={c.foregroundMuted} />
      <Text style={{ color: attention && value ? c.statusWarning : c.foreground, fontWeight: "700", fontSize: 23, fontVariant: ["tabular-nums"] }}>{value ?? "—"}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{label}</Text>
    </View>
  );
}

/** One live topic session on the status page: topic key + state pills. */
function SessionRow({ session }: { session: StatusState["sessions"][number] }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text
        numberOfLines={1}
        style={{ color: colors().foreground, fontSize: 13, flex: 1, flexShrink: 1 }}
      >
        话题 …{session.topicKey.slice(-12)}
      </Text>
      {session.busy ? <Pill text="处理中" tone="warning" /> : <Pill text="空闲" tone="muted" />}
      {session.queued > 0 ? <Pill text={`排队 ${session.queued}`} tone="warning" /> : null}
    </View>
  );
}

/** One cron job on the status page: expression + state on the first line,
 * prompt and schedule below, last error in danger color if present. */
function CronJobRow({ job }: { job: StatusState["cron"][number] }) {
  return (
    <View style={{ gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ color: colors().foreground, fontSize: 13, fontWeight: "600" }}>{job.expression}</Text>
        <Pill text={job.enabled ? "启用" : "暂停"} tone={job.enabled ? "success" : "muted"} />
        <View style={{ flex: 1 }} />
        <Text style={{ color: colors().foregroundMuted, fontSize: 11 }}>{job.id}</Text>
      </View>
      <Text numberOfLines={1} style={{ color: colors().foregroundMuted, fontSize: 12 }}>
        {job.prompt}
      </Text>
      <Text style={{ color: colors().foregroundMuted, fontSize: 11 }}>
        下次 {job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "—"}
        {job.lastRunAt ? ` · 上次 ${new Date(job.lastRunAt).toLocaleString()}` : ""}
      </Text>
      {job.lastError ? (
        <Text numberOfLines={1} style={{ color: colors().statusDanger, fontSize: 11 }}>
          上次失败：{job.lastError}
        </Text>
      ) : null}
    </View>
  );
}

/** Trim strings so cosmetic edits do not mark the form dirty. */
function normalize(values: BotValues): BotValues {
  return {
    ...values,
    appId: values.appId.trim(),
    appSecret: values.appSecret.trim(),
    larkCliPath: values.larkCliPath.trim(),
    issueBaseName: values.issueBaseName.trim(),
    chats: values.chats.map((chat) => ({
      ...chat,
      chatName: chat.chatName.trim(),
      displayName: chat.displayName?.trim() || undefined,
      provider: chat.provider.trim(),
      model: chat.model.trim(),
      thinkingOptionId: chat.thinkingOptionId.trim(),
      permission: chat.permission.trim(),
      allowedUsers: chat.allowedUsers
        .map((user) => ({ openId: user.openId.trim(), name: user.name.trim() }))
        .filter(
          (user, index, users) =>
            user.openId.length > 0 && users.findIndex((candidate) => candidate.openId === user.openId) === index,
        ),
      cwd: chat.cwd.trim(),
      systemPrompt: chat.systemPrompt.trim(),
      replyStylePrompt: chat.replyStylePrompt.trim(),
      rewriteProvider: chat.rewriteProvider.trim(),
      rewriteModel: chat.rewriteModel.trim(),
      issueAiProvider: chat.issueAiProvider.trim(),
      issueAiModel: chat.issueAiModel.trim(),
      issueBaseToken: chat.issueBaseToken.trim(),
      issueTableId: chat.issueTableId.trim(),
      issueBaseUrl: chat.issueBaseUrl.trim(),
      issueReactionEmojis: (() => {
        const seen = new Set<string>();
        return chat.issueReactionEmojis
          .map((emoji) => emoji.trim())
          .filter((emoji) => {
            if (!emoji || seen.has(emoji)) return false;
            seen.add(emoji);
            return true;
          });
      })(),
      issueAcceptUsers: chat.issueAcceptUsers
        .map((user) => ({ openId: user.openId.trim(), name: user.name.trim() }))
        .filter(
          (user, index, users) =>
            user.openId.length > 0 &&
            users.findIndex((candidate) => candidate.openId === user.openId) === index,
        ),
    })),
  };
}
