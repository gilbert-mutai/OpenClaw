const axios = require("axios");

const hoursBetween = (isoA, isoB) => {
  const a = new Date(isoA).getTime();
  const b = new Date(isoB).getTime();
  return Math.abs(b - a) / (1000 * 60 * 60);
};

const minutesBetween = (isoA, isoB) => {
  const a = new Date(isoA).getTime();
  const b = new Date(isoB).getTime();
  return Math.abs(b - a) / (1000 * 60);
};

const tokenize = (text) =>
  new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2)
  );

const FOLLOWUP_PATTERNS = [
  /\b(update|status|eta|progress|any feedback|follow[- ]?up|kindly check|please check)\b/i,
  /\b(still|yet|again|same issue|not resolved|unresolved)\b/i,
  /\b(thanks|thank you)\b/i,
];

const isFollowupIntent = (text = "") => FOLLOWUP_PATTERNS.some((p) => p.test(text));

const CLOSING_PATTERNS = [
  /\b(resolved|fixed|sorted)\b/i,
  /\b(working (now|fine|well)|it'?s working|is working now)\b/i,
  /\ball (good|set|sorted)\b/i,
  /\b(in order now|back to normal|back up and running)\b/i,
  /\b(issue|problem) (is )?(resolved|fixed|solved)\b/i,
];

const stripEmojiAndSymbols = (text) =>
  String(text || "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[‍️\u{1F3FB}-\u{1F3FF}]/gu, "")
    .trim();

const isEmojiOnly = (text = "") =>
  text.trim().length > 0 && stripEmojiAndSymbols(text).length === 0;

const isClosingIntent = (text = "") =>
  isEmojiOnly(text) || CLOSING_PATTERNS.some((p) => p.test(text));

// Serializes handleInbound calls per phone number so two messages sent moments
// apart (e.g. a confirmation text immediately followed by a thumbs-up) can't
// both read the same pre-update session state and each decide to open a new
// ticket. Without this, the ~seconds-long LLM analysis call leaves a window
// where concurrent calls for the same sender race.
const phoneLocks = new Map();

const runExclusive = (phone, fn) => {
  const prior = phoneLocks.get(phone) || Promise.resolve();
  const run = prior.then(fn, fn);
  phoneLocks.set(phone, run.catch(() => {}));
  return run;
};

const sameOrNewHeuristic = ({ previousSummary, newMessage, recentMessages = [] }) => {
  const context = [previousSummary, ...recentMessages.map((x) => x.text || "")].join(" ");
  const a = tokenize(context);
  const b = tokenize(newMessage);

  if (!a.size || !b.size) return { decision: "NEW", score: 0 };

  const inter = [...a].filter((x) => b.has(x)).length;
  const union = new Set([...a, ...b]).size || 1;
  const score = inter / union;

  return {
    decision: score >= 0.42 ? "SAME" : "NEW",
    score,
  };
};

const llmCompareIssue = async ({ previousSummary, recentMessages, newMessage }) => {
  const compareUrl = process.env.ISSUE_COMPARE_URL || "http://127.0.0.1:4001/compare-issue";
  const minConf = Number(process.env.ISSUE_COMPARE_MIN_CONFIDENCE || 0.75);
  const timeout = Number(process.env.ISSUE_COMPARE_TIMEOUT_MS || 2500);

  try {
    const response = await axios.post(
      compareUrl,
      {
        previousSummary: previousSummary || "",
        recentMessages: (recentMessages || []).map((m) => m?.text || ""),
        newMessage: newMessage || "",
      },
      { timeout }
    );

    const decision = String(response?.data?.decision || "").toUpperCase();
    const confidence = Number(response?.data?.confidence || 0);

    if ((decision === "SAME" || decision === "NEW") && confidence >= minConf) {
      return { decision, confidence, source: "llm" };
    }

    return { decision: "UNKNOWN", confidence, source: "llm" };
  } catch (error) {
    return { decision: "UNKNOWN", confidence: 0, source: "llm_error" };
  }
};

const addMinutes = (iso, minutes) =>
  new Date(new Date(iso).getTime() + minutes * 60000).toISOString();

const PRIORITY_RANK = { low: 0, medium: 1, high: 2 };

const higherPriority = (a, b) => {
  const ra = PRIORITY_RANK[String(a || "").toLowerCase()] ?? 1;
  const rb = PRIORITY_RANK[String(b || "").toLowerCase()] ?? 1;
  return rb > ra ? b : a;
};

const isGenericSubject = (subject) =>
  !subject || String(subject).trim().toLowerCase() === "whatsapp support request";

const describeError = (error) => {
  const status = error?.response?.status;
  const message = error?.response?.data?.message;
  if (status) return `HTTP ${status}${message ? ` (${String(message).slice(0, 120)})` : ""}`;
  return error?.message || "unknown error";
};

// A 4xx other than timeout/rate-limit means ERPNext rejected the ticket
// itself (validation, permissions): retrying the same payload won't help.
const isPermanentError = (error) => {
  const status = error?.response?.status;
  return Boolean(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

const createTicketService = ({ store, erpnext, timeoutHours = 24, notifier = null }) => {
  const newTicketCooldownMinutes = Number(process.env.NEW_TICKET_COOLDOWN_MINUTES || 15);
  const retryMinutes = Math.max(1, Number(process.env.PENDING_TICKET_RETRY_MINUTES || 5));
  const maxRetryGapMinutes = 60;

  const notify = async (text) => {
    if (!notifier) return;
    try {
      await notifier.send(text);
    } catch (error) {
      console.warn("Mattermost notify failed", error?.message);
    }
  };

  // Creates the ticket in ERPNext, or queues it for retry if ERPNext fails.
  // While a sender has a queued ticket, their new messages are folded into it
  // instead of queuing one ticket per message.
  const createOrQueueTicket = async ({
    messageId,
    phone,
    senderName,
    text,
    nowIso,
    subject,
    description,
    priority,
  }) => {
    const doctype = erpnext.doctype;
    const pending = await store.getPendingTicketForPhone({ doctype, phone });

    if (pending) {
      await store.updatePendingTicketContent({
        id: pending.id,
        subject: isGenericSubject(pending.subject) && !isGenericSubject(subject) ? subject : pending.subject,
        description: `${pending.description}\n\nFollow-up message: ${text}\nReceived At: ${nowIso}`,
        priority: higherPriority(pending.priority, priority),
      });
      console.warn("Message added to queued ERPNext ticket", { pendingId: pending.id, phone });
      return { ticketId: null, queued: true, addedToQueue: true };
    }

    try {
      const ticketId = await erpnext.createTicket({
        subject,
        description,
        priority,
        clientPhone: phone,
        clientName: senderName,
        sourceMessageId: messageId,
      });
      return { ticketId, queued: false, addedToQueue: false };
    } catch (error) {
      await store.addPendingTicket({
        doctype,
        phone,
        messageId,
        senderName,
        subject,
        description,
        priority,
        lastError: describeError(error),
        createdAt: nowIso,
        nextAttemptAt: addMinutes(new Date().toISOString(), retryMinutes),
      });
      console.warn("ERPNext ticket queued for retry", { phone, subject, error: describeError(error) });
      return { ticketId: null, queued: true, addedToQueue: false };
    }
  };

  const isExpired = (lastActivityAt, nowIso) => {
    if (!lastActivityAt) return true;
    return hoursBetween(lastActivityAt, nowIso) > timeoutHours;
  };

  const handleInbound = (params) => runExclusive(params.phone, () => handleInboundLocked(params));

  const handleInboundLocked = async ({
    messageId,
    phone,
    senderName,
    text,
    receivedAt,
    llmSummary,
    llmSubject,
    llmPriority,
  }) => {
    if (!erpnext?.isEnabled) return { skipped: true, reason: "erpnext_disabled" };
    if (!messageId || !phone || !text) return { skipped: true, reason: "invalid_payload" };

    const claimed = await store.tryClaimMessage({ messageId, phone, receivedAt: receivedAt || new Date().toISOString(), text });
    if (!claimed) return { duplicate: true };

    const nowIso = receivedAt || new Date().toISOString();
    const session = await store.getSession(phone);
    const recentMessages = await store.getRecentMessages({ phone, limit: 3 });

    const summary = String(llmSummary || "").trim() || text.slice(0, 120);
    const ticketSubject = String(llmSubject || "").trim() || summary;
    console.log("Ticket subject:", ticketSubject, "LLM subject:", llmSubject, "Summary:", summary);
    const priority = llmPriority || "Medium";

    let action = "created";
    let ticketId = null;
    let shouldAck = false;

    const createDescription = () =>
      [
        `Source: WhatsApp`,
        `Client: ${senderName || "Unknown"} (${phone})`,
        `Message: ${text}`,
        `Received At: ${nowIso}`,
      ].join("\n");

    const canStartFresh = !session?.open_ticket_id || isExpired(session.last_activity_at, nowIso);

    const createTicket = async (createdAction) => {
      const outcome = await createOrQueueTicket({
        messageId,
        phone,
        senderName,
        text,
        nowIso,
        subject: ticketSubject,
        description: createDescription(),
        priority,
      });
      ticketId = outcome.ticketId;
      action = outcome.queued ? "queued" : createdAction;
      // Acknowledge the client once per issue, not again for each message
      // folded into an already-queued ticket.
      shouldAck = !outcome.addedToQueue;
    };

    if (canStartFresh) {
      await createTicket("created");
    } else {
      const followup = isFollowupIntent(text);
      const closing = !followup && isClosingIntent(text);

      if (followup) {
        ticketId = session.open_ticket_id;
        if (typeof erpnext.reopenTicket === "function") {
          await erpnext.reopenTicket({ ticketId });
        }
        await erpnext.appendComment({
          ticketId,
          content: `WhatsApp follow-up from ${senderName || phone}: ${text}`,
        });
        action = "appended_followup";
      } else if (closing) {
        // Client appears to be confirming the issue is resolved. Leave the
        // ticket's status alone (engineers close it themselves) and just
        // record the confirmation as a quiet comment, no new ticket, no ack.
        ticketId = session.open_ticket_id;
        await erpnext.appendComment({
          ticketId,
          content: `WhatsApp closing confirmation from ${senderName || phone}: ${text}`,
        });
        action = "appended_closing";
      } else {
        const { decision } = sameOrNewHeuristic({
          previousSummary: session.last_issue_summary || "",
          newMessage: text,
          recentMessages,
        });

        if (decision === "SAME") {
          ticketId = session.open_ticket_id;
          if (typeof erpnext.reopenTicket === "function") {
            await erpnext.reopenTicket({ ticketId });
          }
          await erpnext.appendComment({
            ticketId,
            content: `WhatsApp update from ${senderName || phone}: ${text}`,
          });
          action = "appended_same_issue";
        } else {
          const withinCooldown =
            session.last_ticket_created_at &&
            minutesBetween(session.last_ticket_created_at, nowIso) < newTicketCooldownMinutes;

          if (withinCooldown) {
            ticketId = session.open_ticket_id;
            if (typeof erpnext.reopenTicket === "function") {
              await erpnext.reopenTicket({ ticketId });
            }
            await erpnext.appendComment({
              ticketId,
              content: `WhatsApp update (cooldown applied) from ${senderName || phone}: ${text}`,
            });
            action = "appended_cooldown";
          } else {
            await createTicket("created_new_issue");
          }
        }
      }
    }

    await store.appendClientMessage({ phone, text, receivedAt: nowIso });

    await store.upsertSession({
      phone,
      openTicketId: ticketId,
      lastIssueSummary: summary,
      lastActivityAt: nowIso,
      sessionStatus: "active",
      lastTicketCreatedAt: action.startsWith("created") ? nowIso : null,
    });

    return { action, ticketId, shouldAck, queued: action === "queued" };
  };

  const retryPendingTicket = async (pendingId) => {
    const item = await store.getPendingTicketById(pendingId);
    if (!item || item.status !== "pending") return;
    const who = item.sender_name || item.phone;
    const nowIso = new Date().toISOString();

    try {
      const ticketId = await erpnext.createTicket({
        subject: item.subject,
        description: item.description,
        priority: item.priority,
        clientPhone: item.phone,
        clientName: item.sender_name,
        sourceMessageId: item.message_id,
      });
      await store.deletePendingTicket(item.id);

      // The session was left without an open ticket while this was queued;
      // point it at the new ticket so follow-ups land on it.
      const session = await store.getSession(item.phone);
      if (session && !session.open_ticket_id) {
        await store.upsertSession({
          phone: item.phone,
          openTicketId: ticketId,
          lastIssueSummary: session.last_issue_summary,
          lastActivityAt: session.last_activity_at,
          sessionStatus: session.session_status,
          lastTicketCreatedAt: nowIso,
        });
      }

      console.log("Queued ERPNext ticket created", { pendingId: item.id, ticketId, attempts: item.attempts + 1 });
      await notify(
        `Queued WhatsApp ticket now created in ERPNext: **${ticketId || "(no ID returned)"}** for ${who}.\nSubject: ${item.subject}`
      );
    } catch (error) {
      const attempts = item.attempts + 1;
      const lastError = describeError(error);

      if (isPermanentError(error)) {
        await store.recordPendingAttempt({
          id: item.id,
          attempts,
          lastError,
          nextAttemptAt: item.next_attempt_at,
          status: "failed",
        });
        console.error("Queued ERPNext ticket rejected, giving up", { pendingId: item.id, error: lastError });
        await notify(
          `ERPNext rejected a queued WhatsApp ticket for ${who} (${lastError}). **Please raise it manually.**\nSubject: ${item.subject}\n\n${item.description}`
        );
        return;
      }

      const gap = Math.min(retryMinutes * 2 ** Math.min(attempts - 1, 6), maxRetryGapMinutes);
      await store.recordPendingAttempt({
        id: item.id,
        attempts,
        lastError,
        nextAttemptAt: addMinutes(nowIso, gap),
        status: "pending",
      });
      console.warn("Queued ERPNext ticket retry failed", { pendingId: item.id, attempts, nextInMinutes: gap, error: lastError });
    }
  };

  const retryPendingTickets = async () => {
    const due = await store.getDuePendingTickets({
      doctype: erpnext.doctype,
      nowIso: new Date().toISOString(),
    });
    for (const item of due) {
      // Same per-phone lock as inbound messages, so a retry and a new message
      // from that sender can't both create a ticket.
      await runExclusive(item.phone, () => retryPendingTicket(item.id));
    }
  };

  const startRetryLoop = ({ intervalMs = 60000 } = {}) => {
    if (!erpnext?.isEnabled) return null;
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await retryPendingTickets();
      } catch (error) {
        console.error("Pending ticket retry loop failed", error?.message);
      } finally {
        running = false;
      }
    };
    return setInterval(tick, intervalMs);
  };

  return { handleInbound, retryPendingTickets, startRetryLoop };
};

module.exports = { createTicketService };
