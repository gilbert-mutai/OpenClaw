const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const { analyzeAll, buildDynamicAck, injectTicketId } = require("../triage/analyzer");

const getMessageText = (message) => {
  if (!message) return "";
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  return "";
};

const extractPhone = (jid = "") => {
  if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us")) return null;
  return jid.split("@")[0].replace(/\D/g, "") || null;
};

const selectBestSenderJid = (message) => {
  const candidates = [
    message?.key?.participantAlt,
    message?.key?.remoteJidAlt,
    message?.participant,
    message?.key?.participant,
    message?.key?.remoteJid,
  ].filter(Boolean);

  return (
    candidates.find((jid) => jid.endsWith("@s.whatsapp.net")) ||
    candidates.find((jid) => jid.endsWith("@hosted")) ||
    candidates[0] ||
    null
  );
};

// Follow-ups that fail to reach an existing ERPNext ticket (comment/reopen
// errors). Rather than a note on every Mattermost alert, post one warning
// when these start and one summary listing them when ERPNext works again.
// (Failed *new* tickets are queued and flagged on their own alert instead.)
// Module-level so it survives WhatsApp socket reconnects.
const MAX_TRACKED_FAILURES = 30;
const erpnextHealth = { degraded: false, since: null, failures: [] };

const trackErpnextHealth = async ({ notifier, ticketResult, senderName, text }) => {
  if (ticketResult?.duplicate || ticketResult?.skipped || ticketResult?.queued) return;
  const instanceName = process.env.WHATSAPP_INSTANCE_NAME || "OpenClaw";

  try {
    if (!ticketResult) {
      erpnextHealth.failures.push({
        at: new Date().toISOString().slice(11, 16),
        who: senderName || "Unknown",
        text: String(text || "").slice(0, 100),
      });
      if (erpnextHealth.failures.length > MAX_TRACKED_FAILURES) erpnextHealth.failures.shift();

      if (!erpnextHealth.degraded) {
        erpnextHealth.degraded = true;
        erpnextHealth.since = new Date().toISOString().slice(0, 16).replace("T", " ");
        await notifier.send(
          `**ERPNext problem (${instanceName}):** follow-up messages can't be added to their existing tickets. ` +
          `No further warnings will be posted; when ERPNext works again, a list of the affected messages follows so they can be added manually.`
        );
      }
      return;
    }

    if (erpnextHealth.degraded) {
      const lines = erpnextHealth.failures.map((f) => `- ${f.at} UTC ${f.who}: "${f.text}"`);
      await notifier.send(
        `**ERPNext working again (${instanceName}).** These follow-ups since ${erpnextHealth.since} UTC ` +
        `were not saved to their tickets; please add them manually (last ${erpnextHealth.failures.length} shown):\n${lines.join("\n")}`
      );
      erpnextHealth.degraded = false;
      erpnextHealth.since = null;
      erpnextHealth.failures = [];
    }
  } catch (error) {
    console.warn("ERPNext health notify failed", error?.message);
  }
};

const startWhatsAppClient = async ({
  sessionDir,
  ackFallbackName,
  autoReplyEnabled,
  escalationEnabled,
  notifier,
  ticketService,
  buildEscalationMessage,
  buildAckMessage,
}) => {
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const socket = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: "silent" }),
  });

  socket.ev.on("creds.update", saveCreds);

  socket.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) qrcode.generate(qr, { small: true });

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        startWhatsAppClient({
          sessionDir,
          ackFallbackName,
          autoReplyEnabled,
          escalationEnabled,
          notifier,
          ticketService,
          buildEscalationMessage,
          buildAckMessage,
        });
      } else {
        const instanceName = process.env.WHATSAPP_INSTANCE_NAME || "OpenClaw";
        if (notifier) {
          notifier.send(
            `Warning: The WhatsApp session on the ${instanceName} server has ended. Please rescan the QR code to continue receiving WhatsApp tickets.`
          ).catch(() => {});
        }
        console.warn(`WhatsApp session logged out on ${instanceName}`);
      }
    }
  });

  const processingIds = new Set();

  socket.ev.on("messages.upsert", async (payload) => {
    if (payload.type !== "notify") return;

    for (const message of payload.messages) {
      if (!message.message || message.key.fromMe) continue;
      if (message.key.remoteJid === "status@broadcast") continue;

      const text = getMessageText(message.message).trim();
      if (!text) continue;

      const senderName = message.pushName || message.verifiedBizName || ackFallbackName;
      const remoteJid = message.key.remoteJid;
      const senderJid = selectBestSenderJid(message);
      const isGroup = remoteJid.endsWith("@g.us");
      const phone = isGroup
        ? remoteJid.replace("@g.us", "")
        : extractPhone(senderJid) || extractPhone(remoteJid);
      const messageId = message.key.id || `${remoteJid}-${Date.now()}`;
      const receivedAt = message.messageTimestamp
        ? new Date(Number(message.messageTimestamp) * 1000).toISOString()
        : new Date().toISOString();

      if (processingIds.has(messageId)) continue;
      processingIds.add(messageId);
      setTimeout(() => processingIds.delete(messageId), 60000);

      const companyNames = (process.env.COMPANY_WHATSAPP_NAMES || "")
        .split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
      const isCompanyReply = companyNames.length > 0 &&
        companyNames.some((n) => (senderName || "").toLowerCase().includes(n));

      if (isCompanyReply) {
        if (escalationEnabled && notifier) {
          const label = remoteJid.endsWith("@g.us") ? "Response from" : "Reply by";
          await notifier.send(`${label} ${senderName}: "${text}"`);
        }
        continue;
      }

      // Single LLM call: returns triage + reply + narrative (or heuristic fallback)
      const analysis = await analyzeAll({ text, senderName });
      const triage = { summary: analysis.summary, subject: analysis.subject, priority: analysis.priority };

      let ticketResult = null;
      if (ticketService) {
        try {
          ticketResult = await ticketService.handleInbound({
            messageId,
            phone,
            senderName,
            text,
            receivedAt,
            llmSummary: triage.summary,
            llmSubject: triage.subject || null,
            llmPriority: triage.priority,
          });
        } catch (error) {
          console.error("Ticket handling failed", error?.response?.data || error.message);
        }
      }

      const ticketId = ticketResult?.ticketId || null;

      if (autoReplyEnabled && !isGroup && ticketResult?.shouldAck === true) {
        let ackText = analysis.reply
          ? injectTicketId(analysis.reply, ticketId)
          : null;
        if (!ackText) {
          ackText = buildDynamicAck({ senderName, priority: triage.priority, ticketId }) ||
            buildAckMessage({ senderName, triage, ticketResult, text });
        }
        await socket.sendMessage(remoteJid, { text: ackText });
      }

      if (escalationEnabled && notifier && ticketResult?.duplicate !== true) {
        let escalationText = analysis.narrative
          ? injectTicketId(analysis.narrative, ticketId)
          : null;
        if (!escalationText) {
          escalationText = buildEscalationMessage({ senderName, text, remoteJid, ticketResult, triage });
        }
        if (ticketResult?.queued) {
          escalationText += "\n\n_ERPNext ticket creation failed. It will be retried automatically, and the ticket number posted here once created._";
        }
        await notifier.send(escalationText);
      }

      if (notifier && ticketService) {
        await trackErpnextHealth({ notifier, ticketResult, senderName, text });
      }
    }
  });

  return socket;
};

module.exports = { startWhatsAppClient };
