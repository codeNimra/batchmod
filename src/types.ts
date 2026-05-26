// Every queue item (reported post or comment)
export type QueueItem = {
  id: string;              // "t3_abc" = post, "t1_abc" = comment
  type: "post" | "comment";
  title: string;           // post title OR first 120 chars of comment
  authorName: string;
  reportReasons: string[]; // always a real array — never "[object Object]"
  reportCount: number;
  score: number;           // priority score: higher = shown first
  createdAt: number;       // unix milliseconds
  lockedBy: string | null; // which mod is currently reviewing it
  subreddit: string;
};

// The 6 possible actions a mod can take
export type BulkAction =
  | "remove"        // remove only
  | "remove_lock"   // remove + lock comments (posts only)
  | "remove_ban"    // remove + ban author
  | "remove_all"    // remove + lock + ban + send modmail
  | "approve"       // clear the report, keep content
  | "skip";         // dismiss from local view without acting

// Message sent over realtime channel to all open dashboards
export type SyncMessage = {
  event: "lock" | "unlock" | "action_taken";
  itemId: string;
  byMod: string;
};

// Per-subreddit configuration
export type Settings = {
  banDays: number;       // 0 = permanent ban
  banMsg: string;
  mailBody: string;
  lockOnRemove: boolean;
};