// Outbound notifications: tells people about payments waiting for them,
// denials, spending alerts and the kill switch, through a webhook (Slack and
// Microsoft Teams incoming webhooks, or any endpoint taking JSON).
//
// - Fire and forget: a slow or broken webhook never delays or fails a
//   payment. Messages go out one at a time, with a timeout.
// - The webhook URL comes from the guard's own configuration only, never
//   from an agent. Messages never carry a token or a key.
// - Notifications inform; they never approve. Approving happens in the
//   console (or the API) with an admin token.
// - Text an agent wrote (reason, task) is labelled as the agent's and
//   escaped for the chat format.

export type NoticeKind =
  | "approval_needed"
  | "approval_vote"
  | "payment_denied"
  | "payment_failed"
  | "daily_threshold"
  | "spending_spike"
  | "kill_switch";

export interface Notice {
  kind: NoticeKind;
  /** The payment request id, when the notice is about one. */
  id?: string;
  /** One plain sentence written by the guard. */
  text: string;
  /** The agent's own words (its reason), shown as such. */
  reason?: string;
}

export type NotifyFormat = "slack" | "teams" | "json";

export interface NotifierOptions {
  url: string;
  format: NotifyFormat;
  /** The console's public address, for a link in each message. */
  consoleUrl?: string | null;
  timeoutMs?: number;
  /** Where delivery problems are reported (default: console.error). */
  log?: (message: string) => void;
}

/** Escapes text for Slack's mrkdwn: &, < and > only. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Removes control characters and caps the length of text shown to people. */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const TITLES: Record<NoticeKind, string> = {
  approval_needed: "Approval needed",
  approval_vote: "One approval given, one more needed",
  payment_denied: "Payment denied",
  payment_failed: "Payment failed",
  daily_threshold: "Daily budget alert",
  spending_spike: "Spending spike",
  kill_switch: "Kill switch",
};

export function formatNotice(
  notice: Notice,
  format: NotifyFormat,
  consoleUrl: string | null,
): Record<string, unknown> {
  const text = clean(notice.text, 600);
  const reason = notice.reason ? clean(notice.reason, 280) : "";
  const title = `SpendFuse · ${TITLES[notice.kind]}`;
  if (format === "json") {
    return {
      source: "spendfuse",
      kind: notice.kind,
      id: notice.id ?? null,
      title,
      text,
      agentReason: reason || null,
      console: consoleUrl,
    };
  }
  const esc = format === "slack" ? slackEscape : (s: string) => s.replace(/[<>]/g, "");
  const lines = [`*${esc(title)}*`, esc(text)];
  if (reason) lines.push(`Agent's reason (not verified): _${esc(reason)}_`);
  if (notice.id) lines.push(`Request: \`${esc(notice.id)}\``);
  if (consoleUrl) {
    lines.push(
      format === "slack"
        ? `<${consoleUrl}|Open the SpendFuse console> to decide.`
        : `Open the SpendFuse console to decide: ${consoleUrl}`,
    );
  }
  return { text: lines.join("\n") };
}

export class Notifier {
  private readonly url: string;
  private readonly format: NotifyFormat;
  private readonly consoleUrl: string | null;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;
  private chain: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  /** Delivered / failed counts, for tests and the status view. */
  sent = 0;
  failed = 0;

  constructor(options: NotifierOptions) {
    this.url = options.url;
    this.format = options.format;
    this.consoleUrl = options.consoleUrl ?? null;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.log = options.log ?? ((m) => console.error(m));
  }

  /** Queues a notice; returns at once. At most 100 wait at a time; more are dropped and logged. */
  send(notice: Notice): void {
    if (this.pendingCount >= 100) {
      this.failed += 1;
      this.log("[spendfuse] notification dropped: too many waiting.");
      return;
    }
    this.pendingCount += 1;
    const body = JSON.stringify(formatNotice(notice, this.format, this.consoleUrl));
    this.chain = this.chain.then(async () => {
      try {
        const res = await fetch(this.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await res.arrayBuffer().catch(() => undefined);
        this.sent += 1;
      } catch (error) {
        this.failed += 1;
        this.log(
          // The webhook address is a secret (it lets anyone post): never print it.
          `[spendfuse] notification not delivered (${notice.kind}): ${(error instanceof Error ? error.message : String(error)).split(this.url).join("[webhook]")}`,
        );
      } finally {
        this.pendingCount -= 1;
      }
    });
  }

  /** Resolves when every queued notice was tried (for tests and shutdown). */
  idle(): Promise<void> {
    return this.chain;
  }
}
