import Devvit, {
  useState,
  useInterval,
  useChannel,
  type Context,
} from "@devvit/public-api";

import type { QueueItem, BulkAction, SyncMessage, SubSettings } from "./types.js";
import {
  KEYS,
  saveItem,
  fetchQueue,
  acquireLock,
  releaseLock,
  getLockHolder,
} from "./redis-helpers.js";
import { computeScore } from "./scoring.js";
import { executeBulkAction } from "./actions.js";

// ─── App config ───────────────────────────────────────────────────────────────

Devvit.configure({
  redditAPI: true,
  redis: true,
  realtime: true,
});

// ─── Subreddit settings (configurable via Devvit settings panel) ──────────────

Devvit.addSettings([
  {
    name: "banDuration",
    label: "Default ban duration in days (0 = permanent)",
    type: "number",
    defaultValue: 7,
  },
  {
    name: "banMessage",
    label: "Default ban message shown to banned user",
    type: "string",
    defaultValue:
      "You have been banned for violating community rules. Contact the mod team to appeal.",
  },
  {
    name: "modmailTemplate",
    label: "Modmail template sent on remove_all action",
    type: "string",
    defaultValue:
      "Hi, your recent content was reviewed and removed for violating our community rules. If you have questions, reply to this message.",
  },
  {
    name: "autoLockOnRemove",
    label: "Automatically lock posts when using Remove action",
    type: "boolean",
    defaultValue: false,
  },
]);

async function loadSettings(ctx: Context): Promise<SubSettings> {
  return {
    banDuration:      (await ctx.settings.get<number>("banDuration"))  ?? 7,
    banMessage:       (await ctx.settings.get<string>("banMessage"))   ?? "",
    modmailTemplate:  (await ctx.settings.get<string>("modmailTemplate")) ?? "",
    autoLockOnRemove: (await ctx.settings.get<boolean>("autoLockOnRemove")) ?? false,
  };
}

// ─── Triggers: capture reports into priority queue ───────────────────────────

Devvit.addTrigger({
  event: "PostReport",
  onEvent: async (event, ctx) => {
    const post = await ctx.reddit.getPostById(event.post.id);
    const author = await ctx.reddit.getUserByUsername(post.authorName);
    const accountAgeDays = Math.floor(
      (Date.now() - new Date(author.createdAt).getTime()) / 86_400_000
    );

    const score = await computeScore(ctx, {
      reportCount: event.reportCount ?? 1,
      authorName: post.authorName,
      subredditName: event.subreddit.name,
      accountAgeDays,
    });

    const item: QueueItem = {
      id: post.id,
      type: "post",
      title: post.title.slice(0, 120),
      authorName: post.authorName,
      reportReasons: event.reasons ?? [],   // string[] — saved via JSON.stringify in saveItem
      reportCount: event.reportCount ?? 1,
      score,
      createdAt: Date.now(),
      lockedBy: null,
      lockedAt: null,
      subreddit: event.subreddit.name,
    };

    await saveItem(ctx, item);  // FIX #1: proper serialization
    await ctx.redis.zAdd(KEYS.queue(event.subreddit.name), {
      score,
      member: post.id,
    });
  },
});

Devvit.addTrigger({
  event: "CommentReport",
  onEvent: async (event, ctx) => {
    const comment = await ctx.reddit.getCommentById(event.comment.id);
    const author = await ctx.reddit.getUserByUsername(comment.authorName);
    const accountAgeDays = Math.floor(
      (Date.now() - new Date(author.createdAt).getTime()) / 86_400_000
    );

    const score = await computeScore(ctx, {
      reportCount: event.reportCount ?? 1,
      authorName: comment.authorName,
      subredditName: event.subreddit.name,
      accountAgeDays,
    });

    const snippet = comment.body.replace(/\n/g, " ").slice(0, 120);

    const item: QueueItem = {
      id: comment.id,
      type: "comment",
      title: snippet,
      authorName: comment.authorName,
      reportReasons: event.reasons ?? [],
      reportCount: event.reportCount ?? 1,
      score,
      createdAt: Date.now(),
      lockedBy: null,
      lockedAt: null,
      subreddit: event.subreddit.name,
    };

    await saveItem(ctx, item);
    await ctx.redis.zAdd(KEYS.queue(event.subreddit.name), {
      score,
      member: comment.id,
    });
  },
});

// ─── Mod menu: open / create the dashboard ───────────────────────────────────

Devvit.addMenuItem({
  label: "Open BatchMod Queue",
  location: "subreddit",
  forUserType: "moderator",
  onPress: async (_event, ctx) => {
    const sub = await ctx.reddit.getCurrentSubreddit();

    // ── FIX #2: Privacy gate ────────────────────────────────────────────────
    // The dashboard post shows snippets of reported content and author usernames.
    // We must never surface this in a public subreddit. Only create the post
    // if the subreddit is private (type === "private").
    if (sub.type !== "private") {
      ctx.ui.showToast({
        text: "⚠ BatchMod requires a PRIVATE subreddit. Create a private mod-only sub (e.g. r/yoursubname_mod) and install BatchMod there to protect reported content from public view.",
        appearance: "neutral",
      });
      return;
    }

    const storedId = await ctx.redis.get(KEYS.dashPostId(sub.name));
    if (storedId) {
      ctx.ui.navigateTo(
        `https://www.reddit.com/r/${sub.name}/comments/${storedId.replace("t3_", "")}/`
      );
      return;
    }

    // First run: create the dashboard post in this private mod sub
    const post = await ctx.reddit.submitPost({
      title: "BatchMod – Moderation Queue (do not delete)",
      subredditName: sub.name,
      preview: <LoadingView />,
    });

    await ctx.redis.set(KEYS.dashPostId(sub.name), post.id);
    await ctx.reddit.approve(post.id);

    ctx.ui.navigateTo(post.url);
  },
});

// ─── Loading placeholder ──────────────────────────────────────────────────────

function LoadingView(): JSX.Element {
  return (
    <vstack alignment="center middle" height="100%" width="100%">
      <text size="large" weight="bold">BatchMod</text>
      <text size="small" color="secondary-plain">Loading queue…</text>
    </vstack>
  );
}

// ─── Custom post: main dashboard ─────────────────────────────────────────────

Devvit.addCustomPostType({
  name: "BatchMod Dashboard",
  height: "tall",
  render: (ctx) => <BatchModApp ctx={ctx} />,
});

// ─────────────────────────────────────────────────────────────────────────────
// ROOT COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

function BatchModApp({ ctx }: { ctx: Context }): JSX.Element {
  // ── Viewer identity check ─────────────────────────────────────────────────
  // FIX #2 (runtime layer): even if someone navigates to the post URL directly,
  // non-mods see a blank screen — no reported content is ever rendered for them.
  const [isMod] = useState(async () => {
    const user = await ctx.reddit.getCurrentUser();
    if (!user) return false;
    const sub = await ctx.reddit.getCurrentSubreddit();
    const modList = await sub.getModerators({ username: user.username }).all();
    return modList.length > 0;
  });

  if (!isMod) {
    return (
      <vstack alignment="center middle" height="100%" width="100%">
        <text size="medium" color="secondary-plain">
          This tool is for moderators only.
        </text>
      </vstack>
    );
  }

  return <ModDashboard ctx={ctx} />;
}

// ─────────────────────────────────────────────────────────────────────────────
// MOD DASHBOARD — the real UI
// ─────────────────────────────────────────────────────────────────────────────

function ModDashboard({ ctx }: { ctx: Context }): JSX.Element {
  const [currentUser] = useState(async () => {
    const u = await ctx.reddit.getCurrentUser();
    return u?.username ?? "unknown_mod";
  });

  const [subredditName] = useState(async () => {
    const s = await ctx.reddit.getCurrentSubreddit();
    return s.name;
  });

  const [settings] = useState<SubSettings>(async () => loadSettings(ctx));

  // Full queue (max 50 items, sorted by priority)
  const [items, setItems] = useState<QueueItem[]>(async () =>
    fetchQueue(ctx, subredditName as string)
  );

  // FIX #3: Multi-select — Set of item IDs the mod has checked
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Page state
  const [page, setPage] = useState<"queue" | "detail">("queue");
  const [detailItemId, setDetailItemId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [isWorking, setIsWorking] = useState<boolean>(false);

  // ── Realtime sync ─────────────────────────────────────────────────────────
  const channel = useChannel<SyncMessage>({
    name: `bm-${subredditName}`,
    onMessage: (msg) => {
      if (msg.event === "lock") {
        setItems((prev) =>
          prev.map((i) =>
            i.id === msg.itemId
              ? { ...i, lockedBy: msg.modUsername, lockedAt: Date.now() }
              : i
          )
        );
      } else if (msg.event === "unlock") {
        setItems((prev) =>
          prev.map((i) =>
            i.id === msg.itemId ? { ...i, lockedBy: null, lockedAt: null } : i
          )
        );
      } else if (msg.event === "action_taken") {
        setItems((prev) => prev.filter((i) => i.id !== msg.itemId));
        setSelectedIds((prev) => prev.filter((id) => id !== msg.itemId));
        if (detailItemId === msg.itemId) {
          setDetailItemId(null);
          setPage("queue");
        }
      }
    },
  });

  // ── Auto-refresh every 30 seconds ─────────────────────────────────────────
  useInterval(async () => {
    const fresh = await fetchQueue(ctx, subredditName as string);
    setItems(fresh);
  }, 30_000);

  // ── Toggle single item selection ──────────────────────────────────────────
  function toggleSelect(id: string): void {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function toggleSelectAll(): void {
    const allIds = (items as QueueItem[]).map((i) => i.id);
    setSelectedIds((prev) =>
      prev.length === allIds.length ? [] : allIds
    );
  }

  // ── Open detail view (with lock acquisition) ──────────────────────────────
  async function openDetail(itemId: string): Promise<void> {
    const acquired = await acquireLock(ctx, itemId, currentUser as string);
    if (!acquired) {
      const holder = await getLockHolder(ctx, itemId);
      setStatusMsg(`⚠ u/${holder} is already reviewing this item.`);
      return;
    }
    setDetailItemId(itemId);
    setPage("detail");
    await channel.send({ event: "lock", itemId, modUsername: currentUser as string });
  }

  async function closeDetail(itemId: string): Promise<void> {
    await releaseLock(ctx, itemId);
    setDetailItemId(null);
    setPage("queue");
    await channel.send({ event: "unlock", itemId, modUsername: currentUser as string });
  }

  // ── FIX #3: Execute batch action on ALL selected items ────────────────────
  async function handleBulkAction(action: BulkAction): Promise<void> {
    const toProcess = (items as QueueItem[]).filter((i) =>
      (selectedIds as string[]).includes(i.id)
    );
    if (toProcess.length === 0) {
      setStatusMsg("Select at least one item first.");
      return;
    }

    setIsWorking(true);
    setStatusMsg(`Working on ${toProcess.length} item(s)…`);

    try {
      const result = await executeBulkAction(
        ctx,
        toProcess,
        action,
        settings as SubSettings,
        currentUser as string
      );

      // Broadcast removal to co-mods for each processed item
      for (const item of toProcess) {
        await channel.send({
          event: "action_taken",
          itemId: item.id,
          modUsername: currentUser as string,
          actionLabel: action,
        });
      }

      // Refresh local state
      const fresh = await fetchQueue(ctx, subredditName as string);
      setItems(fresh);
      setSelectedIds([]);

      const msg =
        result.failed === 0
          ? `✓ ${result.succeeded} item(s) — ${action.replace("_", " ")}`
          : `✓ ${result.succeeded} ok · ✗ ${result.failed} failed`;
      setStatusMsg(msg);
    } catch (err) {
      setStatusMsg(`✗ Error: ${String(err)}`);
    } finally {
      setIsWorking(false);
    }
  }

  // ── Render: detail view ───────────────────────────────────────────────────
  if (page === "detail" && detailItemId) {
    const item = (items as QueueItem[]).find((i) => i.id === detailItemId);
    if (!item) {
      setPage("queue");
      return <LoadingView />;
    }
    return (
      <DetailView
        item={item}
        onBack={() => closeDetail(item.id)}
        onAction={async (action) => {
          await handleBulkAction(action);
          await closeDetail(item.id);
        }}
        statusMsg={statusMsg}
        isWorking={isWorking}
      />
    );
  }

  // ── Render: main queue view (the batch-selection screen) ──────────────────
  const queueItems = items as QueueItem[];
  const selected = selectedIds as string[];
  const allSelected = queueItems.length > 0 && selected.length === queueItems.length;
  const hasSelection = selected.length > 0;

  return (
    <vstack width="100%" height="100%" gap="none">

      {/* ── Header ── */}
      <hstack
        backgroundColor="secondary-background"
        padding="small"
        gap="small"
        alignment="start middle"
      >
        <text size="large" weight="bold">BatchMod</text>
        <text size="small" color="secondary-plain">
          r/{subredditName} · {queueItems.length} item{queueItems.length !== 1 ? "s" : ""}
        </text>
        <spacer grow />
        <button
          size="small"
          appearance="secondary"
          onPress={toggleSelectAll}
        >
          {allSelected ? "Deselect all" : "Select all"}
        </button>
      </hstack>

      {/* ── Status banner ── */}
      {statusMsg ? (
        <hstack
          backgroundColor={
            (statusMsg as string).startsWith("✓")
              ? "success-background"
              : (statusMsg as string).startsWith("⚠") || (statusMsg as string).startsWith("✗")
              ? "danger-background"
              : "secondary-background"
          }
          padding="xsmall"
          alignment="center middle"
        >
          <text size="xsmall" color="primary-plain">{statusMsg}</text>
        </hstack>
      ) : null}

      {/* ── Queue list ── */}
      <vstack grow gap="xsmall" padding="small">
        {queueItems.length === 0 ? (
          <vstack alignment="center middle" grow>
            <text size="xlarge">🎉</text>
            <text size="medium" weight="bold">Queue is clear!</text>
            <text size="small" color="secondary-plain">No reported items right now.</text>
          </vstack>
        ) : (
          queueItems.slice(0, 20).map((item) => (
            <QueueRow
              key={item.id}
              item={item}
              isSelected={(selectedIds as string[]).includes(item.id)}
              onToggle={() => toggleSelect(item.id)}
              onOpenDetail={() => openDetail(item.id)}
            />
          ))
        )}
      </vstack>

      {/* ── FIX #3: Batch action bar — visible only when items are selected ── */}
      {hasSelection ? (
        <BatchActionBar
          selectedCount={selected.length}
          isWorking={isWorking}
          onAction={handleBulkAction}
        />
      ) : null}
    </vstack>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// QUEUE ROW
// ─────────────────────────────────────────────────────────────────────────────

function QueueRow({
  item,
  isSelected,
  onToggle,
  onOpenDetail,
}: {
  item: QueueItem;
  isSelected: boolean;
  onToggle: () => void;
  onOpenDetail: () => void;
}): JSX.Element {
  const isLocked = !!item.lockedBy;

  const priorityColor =
    item.score > 80 ? "danger-plain"
    : item.score > 40 ? "caution-plain"
    : "secondary-plain";

  return (
    <hstack
      backgroundColor={
        isSelected ? "primary-background" : "secondary-background"
      }
      cornerRadius="small"
      padding="small"
      gap="small"
      alignment="start middle"
    >
      {/* Checkbox column — onPress toggles selection */}
      <text
        size="large"
        color={isSelected ? "primary-plain" : "secondary-plain"}
        onPress={onToggle}
      >
        {isSelected ? "☑" : "☐"}
      </text>

      {/* Content column — onPress opens detail */}
      <vstack grow gap="none" onPress={isLocked ? undefined : onOpenDetail}>
        <hstack gap="xsmall">
          <text size="xsmall" color="secondary-plain" weight="bold">
            {item.type === "post" ? "POST" : "CMT"}
          </text>
          <text size="small" weight="bold" overflow="ellipsis" grow>
            {item.title}
          </text>
        </hstack>
        <hstack gap="xsmall">
          <text size="xsmall" color="secondary-plain">u/{item.authorName}</text>
          <text size="xsmall" color="secondary-plain">·</text>
          <text size="xsmall" color="secondary-plain">
            {item.reportCount} report{item.reportCount !== 1 ? "s" : ""}
          </text>
          {item.reportReasons[0] ? (
            <>
              <text size="xsmall" color="secondary-plain">·</text>
              <text size="xsmall" color="secondary-plain" overflow="ellipsis">
                {item.reportReasons[0]}
              </text>
            </>
          ) : null}
        </hstack>
      </vstack>

      {/* Priority badge + lock indicator */}
      <vstack alignment="end middle" gap="none">
        <text size="xsmall" color={priorityColor} weight="bold">
          P{Math.round(item.score)}
        </text>
        {isLocked ? (
          <text size="xsmall" color="caution-plain">🔒 {item.lockedBy}</text>
        ) : (
          <text size="xsmall" color="secondary-plain">▶</text>
        )}
      </vstack>
    </hstack>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// BATCH ACTION BAR — slides up when ≥1 item is selected (FIX #3)
// ─────────────────────────────────────────────────────────────────────────────

function BatchActionBar({
  selectedCount,
  isWorking,
  onAction,
}: {
  selectedCount: number;
  isWorking: boolean;
  onAction: (a: BulkAction) => void;
}): JSX.Element {
  return (
    <vstack
      backgroundColor="secondary-background"
      padding="small"
      gap="xsmall"
      borderColor="secondary-border"
    >
      <text size="xsmall" color="secondary-plain" alignment="center">
        {selectedCount} item{selectedCount !== 1 ? "s" : ""} selected
      </text>
      <hstack gap="xsmall" alignment="center middle">
        <button
          size="small"
          appearance="destructive"
          disabled={isWorking}
          onPress={() => onAction("remove")}
          grow
        >
          Remove
        </button>
        <button
          size="small"
          appearance="destructive"
          disabled={isWorking}
          onPress={() => onAction("remove_ban")}
          grow
        >
          Remove + Ban
        </button>
        <button
          size="small"
          appearance="secondary"
          disabled={isWorking}
          onPress={() => onAction("approve")}
          grow
        >
          Approve
        </button>
        <button
          size="small"
          appearance="secondary"
          disabled={isWorking}
          onPress={() => onAction("skip")}
          grow
        >
          Skip
        </button>
      </hstack>
      <hstack gap="xsmall" alignment="center middle">
        <button
          size="small"
          appearance="secondary"
          disabled={isWorking}
          onPress={() => onAction("remove_lock")}
          grow
        >
          Remove + Lock
        </button>
        <button
          size="small"
          appearance="destructive"
          disabled={isWorking}
          onPress={() => onAction("remove_all")}
          grow
        >
          🔥 Remove + Lock + Ban + Mail
        </button>
      </hstack>
    </vstack>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// DETAIL VIEW — single item with full context + single-item actions
// ─────────────────────────────────────────────────────────────────────────────

function DetailView({
  item,
  onBack,
  onAction,
  statusMsg,
  isWorking,
}: {
  item: QueueItem;
  onBack: () => void;
  onAction: (a: BulkAction) => void;
  statusMsg: string;
  isWorking: boolean;
}): JSX.Element {
  return (
    <vstack width="100%" height="100%" gap="small" padding="medium">
      <hstack gap="small" alignment="start middle">
        <button size="small" appearance="secondary" onPress={onBack}>
          ← Back
        </button>
        <text size="medium" weight="bold" overflow="ellipsis" grow>
          {item.type === "post" ? "[POST]" : "[CMT]"} {item.title}
        </text>
      </hstack>

      {/* Author and report info */}
      <vstack
        backgroundColor="secondary-background"
        cornerRadius="medium"
        padding="small"
        gap="xsmall"
      >
        <hstack gap="small">
          <text size="xsmall" color="secondary-plain">Author:</text>
          <text size="xsmall" weight="bold">u/{item.authorName}</text>
        </hstack>
        <hstack gap="small">
          <text size="xsmall" color="secondary-plain">Reports:</text>
          <text size="xsmall" weight="bold" color="danger-plain">
            {item.reportCount}
          </text>
        </hstack>
        <hstack gap="small">
          <text size="xsmall" color="secondary-plain">Priority score:</text>
          <text size="xsmall" weight="bold">{Math.round(item.score)}</text>
        </hstack>
        {item.reportReasons.length > 0 ? (
          <hstack gap="small">
            <text size="xsmall" color="secondary-plain">Reason:</text>
            <text size="xsmall" color="danger-plain">
              {item.reportReasons.join(", ")}
            </text>
          </hstack>
        ) : null}
      </vstack>

      {statusMsg ? (
        <text
          size="xsmall"
          color={
            (statusMsg as string).startsWith("✓")
              ? "success-plain"
              : "danger-plain"
          }
        >
          {statusMsg}
        </text>
      ) : null}

      <text size="small" weight="bold">Apply action to this item:</text>

      <vstack gap="xsmall">
        <hstack gap="xsmall">
          <button
            appearance="destructive"
            size="small"
            disabled={isWorking}
            onPress={() => onAction("remove")}
            grow
          >
            Remove
          </button>
          <button
            appearance="destructive"
            size="small"
            disabled={isWorking}
            onPress={() => onAction("remove_ban")}
            grow
          >
            Remove + Ban
          </button>
        </hstack>
        <hstack gap="xsmall">
          <button
            appearance="secondary"
            size="small"
            disabled={isWorking}
            onPress={() => onAction("remove_lock")}
            grow
          >
            Remove + Lock
          </button>
          <button
            appearance="secondary"
            size="small"
            disabled={isWorking}
            onPress={() => onAction("approve")}
            grow
          >
            Approve
          </button>
        </hstack>
        <button
          appearance="destructive"
          size="medium"
          disabled={isWorking}
          onPress={() => onAction("remove_all")}
        >
          🔥 Remove + Lock + Ban + Modmail
        </button>
      </vstack>
    </vstack>
  );
}

export default Devvit;