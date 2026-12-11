import { exec, execSync, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import makeWASocket, {
  Browsers,
  DisconnectReason,
  WASocket,
  WAMessage,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

import { ASSISTANT_HAS_OWN_NUMBER, ASSISTANT_NAME, OPEN_MENTIONS, STORE_DIR, MEDIA_DIR, MAX_MEDIA_SIZE_MB } from '../config.js';
import {
  getChatChannel,
  getLastGroupSync,
  setLastGroupSync,
  updateChatName,
} from '../db.js';
import { validateFileType } from '../file-validation.js';
import { logger } from '../logger.js';
import { Channel, OnInboundMessage, OnChatMetadata, RegisteredGroup, SendOptions } from '../types.js';

const GROUP_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Shared across all channel instances to deduplicate messages received by
// multiple connections (e.g. multi-device sync delivering the same message
// to both WhatsApp accounts).  Cleared every 10 minutes; a message that
// genuinely arrives 10 minutes late would be processed twice, but that is
// an acceptable edge-case compared to the alternative of a memory leak.
const processedMessageIds = new Set<string>();
setInterval(() => processedMessageIds.clear(), 10 * 60 * 1000);

interface MediaInfo {
  type: 'image' | 'video' | 'audio' | 'document';
  path: string;
  mimetype: string;
  size: number;
  transcription?: string;
}

export interface WhatsAppChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  /** Channel identifier — used for routing replies. Default: 'whatsapp' */
  name?: string;
  /** Auth state directory. Default: store/auth */
  authDir?: string;
  /** If false, QR auth and logout don't crash the process. Default: true */
  primary?: boolean;
  /** Called when connection is restored after being down for > 30s */
  onReconnect?: (downMs: number) => void;
}

export class WhatsAppChannel implements Channel {
  name: string;

  private isPrimary: boolean;
  private sock!: WASocket;
  private connected = false;
  private lidToPhoneMap: Record<string, string> = {};
  private outgoingQueue: Array<{ jid: string; text: string }> = [];
  private outgoingFileQueue: Array<{ jid: string; buffer: Buffer; mimetype: string; filename: string; caption?: string }> = [];
  private flushing = false;
  private groupSyncTimerStarted = false;

  private opts: WhatsAppChannelOpts;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogStrikes = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly WATCHDOG_MS = 15 * 60 * 1000; // 15 minutes — allow quiet periods without false alarms
  private static readonly WATCHDOG_MAX_STRIKES = 3; // after 3 failed reconnects (~45 min), force-exit process
  private static readonly HEARTBEAT_MS = 5 * 60 * 1000; // 5 min — active presence ping so watchdog doesn't fire on quiet periods
  // LRU of outbound messages for retry-receipt honoring (Baileys getMessage)
  private sentMessageCache: Map<string, any> = new Map();
  private static readonly SENT_CACHE_MAX = 500;
  // Stored so reconnect attempts can still resolve the original connect() Promise
  private connectResolve?: () => void;
  // Track when connection dropped to report downtime on reconnect
  private disconnectedAt: number | null = null;

  constructor(opts: WhatsAppChannelOpts) {
    this.opts = opts;
    this.name = opts.name ?? 'whatsapp';
    this.isPrimary = opts.primary !== false;
  }

  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectInternal(resolve, reject).catch(reject);
    });
  }

  /** Insert into sent-message LRU; evict oldest when full. */
  private cacheSentMessage(id: string, message: any): void {
    this.sentMessageCache.set(id, message);
    if (this.sentMessageCache.size > WhatsAppChannel.SENT_CACHE_MAX) {
      const oldest = this.sentMessageCache.keys().next().value;
      if (oldest) this.sentMessageCache.delete(oldest);
    }
  }

  /** Re-arm the watchdog timer. Only resets the strike counter when
   *  called with realActivity=true (i.e. from messages.upsert). */
  private resetWatchdog(realActivity = false): void {
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer);
    if (realActivity) this.watchdogStrikes = 0;
    this.watchdogTimer = setTimeout(() => {
      this.watchdogStrikes++;
      if (this.watchdogStrikes >= WhatsAppChannel.WATCHDOG_MAX_STRIKES) {
        // Known baileys bug: messages.upsert stops firing after hours while
        // connection stays up. Full socket teardown + reconnect as last resort.
        logger.error(
          { channel: this.name, strikes: this.watchdogStrikes },
          'Watchdog: messages.upsert dead — tearing down socket for full reconnect',
        );
        this.watchdogStrikes = 0;
        try { this.sock?.end(undefined); } catch {}
        this.connected = false;
        this.scheduleReconnect();
        return; // Don't kill the process — active agents would be lost
      }
      logger.warn(
        { channel: this.name, strike: this.watchdogStrikes },
        `Watchdog: no WhatsApp activity for ${WhatsAppChannel.WATCHDOG_MS / 60000} min, forcing reconnect (strike ${this.watchdogStrikes}/${WhatsAppChannel.WATCHDOG_MAX_STRIKES})`,
      );
      try { this.sock?.end(undefined); } catch {}
      this.connected = false;
      this.scheduleReconnect();
    }, WhatsAppChannel.WATCHDOG_MS);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return; // already scheduled
    // Exponential backoff: 2s, 4s, 8s, 16s, 32s, 60s, 60s, ...
    const delayMs = Math.min(2000 * Math.pow(2, this.reconnectAttempts), 60_000);
    this.reconnectAttempts++;
    logger.info({ attempt: this.reconnectAttempts, delayMs }, 'Reconnecting...');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectInternal().catch((err) => {
        logger.error({ err }, 'Reconnect attempt failed');
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  private async connectInternal(
    onFirstOpen?: () => void,
    onFirstFail?: (err: Error) => void,
  ): Promise<void> {
    const authDir = this.opts.authDir ?? path.join(STORE_DIR, 'auth');
    fs.mkdirSync(authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    const { version } = await Promise.race([
      fetchLatestWaWebVersion(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('fetchLatestWaWebVersion timeout')), 5000)),
    ]).catch(() => ({ version: [2, 3000, 1027934701] as [number, number, number] }));

    this.sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      printQRInTerminal: false,
      logger,
      browser: Browsers.macOS('Chrome'),
      version,
      keepAliveIntervalMs: 15_000, // ping every 15s (default ~30s) — keeps NAT mappings alive
      // Stay offline. While a linked client shows as online, WhatsApp posts the
      // owner's phone and watch notifications silently (Baileys README,
      // "Receive Notifications in Whatsapp App"). Never send 'available'.
      markOnlineOnConnect: false,
      // Honor retry-receipts from recipients whose Signal session lapsed: Baileys
      // calls getMessage to re-encrypt our outbound message. Without this, a
      // session-not-found at the receiver = permanent silent drop on our side.
      getMessage: async (key) => {
        if (!key.id) return undefined;
        return this.sentMessageCache.get(key.id) ?? undefined;
      },
    });

    this.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (!this.isPrimary) {
          // Secondary channel: fail gracefully — don't crash the process
          logger.warn(
            { channel: this.name },
            'Secondary WhatsApp channel needs QR auth. Run: npm run auth -- --slot 2',
          );
          onFirstFail?.(new Error(`${this.name}: QR authentication required — run: npm run auth -- --slot 2`));
          onFirstFail = undefined;
          return;
        }
        const msg =
          'WhatsApp authentication required. Run /setup in Claude Code.';
        logger.error(msg);
        exec(
          `osascript -e 'display notification "${msg}" with title "NanoClaw" sound name "Basso"'`,
        );
        // Don't exit — keep the process alive for dispatch/API. WA will retry on next restart.
        onFirstFail?.(new Error('WhatsApp QR authentication required'));
        onFirstFail = undefined;
      }

      if (connection === 'close') {
        this.connected = false;
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
        if (this.disconnectedAt === null) this.disconnectedAt = Date.now();
        const reason = (lastDisconnect?.error as any)?.output?.statusCode;
        const shouldReconnect = reason !== DisconnectReason.loggedOut;
        logger.info({ reason, shouldReconnect, queuedMessages: this.outgoingQueue.length }, 'Connection closed');

        if (shouldReconnect) {
          this.scheduleReconnect();
        } else {
          logger.error({ channel: this.name }, 'Logged out. Run /setup to re-authenticate.');
          // Don't exit — keep process alive for active agents. WA will be unavailable but agents keep working.
          // Secondary: just stop — don't bring down the whole process
        }
      } else if (connection === 'open') {
        this.connected = true;
        this.reconnectAttempts = 0; // reset backoff on successful connect
        this.resetWatchdog();
        logger.info('Connected to WhatsApp');

        // Active 5-min heartbeat: many days messages.upsert goes quiet for hours
        // even when the socket is healthy. Send a periodic presence update to
        // both keep the pipeline warm and confirm liveness — succeeds → reset
        // watchdog, fails → let watchdog detect the dead socket.
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (!this.connected || !this.sock) return;
          this.sock.sendPresenceUpdate('unavailable')
            .then(() => this.resetWatchdog())
            .catch((err) => logger.debug({ err }, 'Presence heartbeat failed'));
        }, WhatsAppChannel.HEARTBEAT_MS);

        // Build LID to phone mapping from auth state for self-chat translation
        if (this.sock.user) {
          const phoneUser = this.sock.user.id.split(':')[0];
          const lidUser = this.sock.user.lid?.split(':')[0];
          if (lidUser && phoneUser) {
            this.lidToPhoneMap[lidUser] = `${phoneUser}@s.whatsapp.net`;
            logger.debug({ lidUser, phoneUser }, 'LID to phone mapping set');
          }
        }

        // Flush any messages queued while disconnected
        this.flushOutgoingQueue().catch((err) =>
          logger.error({ err }, 'Failed to flush outgoing queue'),
        );

        // Sync group metadata on startup (respects 24h cache)
        this.syncGroupMetadata().catch((err) =>
          logger.error({ err }, 'Initial group sync failed'),
        );
        // Set up daily sync timer (only once)
        if (!this.groupSyncTimerStarted) {
          this.groupSyncTimerStarted = true;
          setInterval(() => {
            this.syncGroupMetadata().catch((err) =>
              logger.error({ err }, 'Periodic group sync failed'),
            );
          }, GROUP_SYNC_INTERVAL_MS);
        }

        // Signal first connection to caller.
        // Use stored connectResolve so reconnect attempts (which don't receive onFirstOpen)
        // can still resolve the original connect() Promise.
        const resolver = onFirstOpen ?? this.connectResolve;
        if (resolver) {
          resolver();
          this.connectResolve = undefined;
          onFirstOpen = undefined;
        }

        // Notify caller if connection was restored after a meaningful outage
        if (this.disconnectedAt !== null) {
          const downMs = Date.now() - this.disconnectedAt;
          this.disconnectedAt = null;
          if (downMs > 30_000 && this.opts.onReconnect) {
            this.opts.onReconnect(downMs);
          }
        }
      }
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('messages.upsert', async ({ messages }) => {
      // Only reset watchdog strikes after confirming real messages exist.
      // Empty/protocol-only upserts fire during reconnection and must NOT
      // reset the strike counter — otherwise the 3-strike kill never triggers.
      let hasRealMessage = false;
      for (const msg of messages) {
        if (!msg.message) continue;
        const rawJid = msg.key.remoteJid;
        if (!rawJid || rawJid === 'status@broadcast') continue;
        hasRealMessage = true;
        break;
      }
      if (hasRealMessage) {
        this.resetWatchdog(true);
      } else {
        this.resetWatchdog(); // timer reset only, no strike reset
      }

      for (const msg of messages) {
        if (!msg.message) continue;
        const rawJid = msg.key.remoteJid;
        if (!rawJid || rawJid === 'status@broadcast') continue;

        // Skip messages already handled by another channel instance (multi-device
        // sync can deliver the same message to multiple connected accounts).
        const msgId = msg.key.id ?? '';
        if (msgId && processedMessageIds.has(msgId)) continue;
        if (msgId) processedMessageIds.add(msgId);

        // Translate LID JID to phone JID if applicable
        const chatJid = await this.translateJid(rawJid);

        const timestamp = new Date(
          Number(msg.messageTimestamp) * 1000,
        ).toISOString();

        // Always notify about chat metadata for group discovery
        const isGroup = chatJid.endsWith('@g.us');
        this.opts.onChatMetadata(chatJid, timestamp, undefined, this.name, isGroup);

        // Deliver full message for registered groups, and for non-registered
        // chats when open mentions is enabled and the message contains a trigger.
        const groups = this.opts.registeredGroups();
        const inRegisteredGroup = Boolean(groups[chatJid]);

        // Extract text content for registered groups and for mention detection
        const content =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          msg.message?.videoMessage?.caption ||
          msg.message?.documentMessage?.caption ||
          '';

        // For non-registered chats: only proceed if open mentions is on and
        // the message @-mentions the assistant (text-only, no media download)
        const isOpenMention =
          !inRegisteredGroup &&
          OPEN_MENTIONS &&
          content.toLowerCase().includes(`@${ASSISTANT_NAME.toLowerCase()}`);

        if (inRegisteredGroup || isOpenMention) {
          // Download media attached to this message
          const mediaInfo = await this.downloadAndSaveMedia(msg);

          // Extract quoted message context (when user replies to a message)
          const contextInfo =
            msg.message?.extendedTextMessage?.contextInfo ??
            msg.message?.imageMessage?.contextInfo ??
            msg.message?.videoMessage?.contextInfo ??
            msg.message?.audioMessage?.contextInfo ??
            msg.message?.documentMessage?.contextInfo;

          let quotedText = '';
          let quotedMediaInfo: MediaInfo | null = null;

          if (contextInfo?.quotedMessage) {
            const qm = contextInfo.quotedMessage;

            // Extract the quoted text
            quotedText =
              qm.conversation ||
              qm.extendedTextMessage?.text ||
              qm.imageMessage?.caption ||
              qm.videoMessage?.caption ||
              qm.documentMessage?.caption ||
              '';

            // Download quoted media if present
            const hasQuotedMedia = !!(
              qm.imageMessage || qm.videoMessage || qm.audioMessage || qm.documentMessage
            );
            if (hasQuotedMedia) {
              const qmType = qm.imageMessage ? 'image'
                : qm.videoMessage ? 'video'
                : qm.audioMessage ? 'audio'
                : 'document';
              const qmFileName = qm.documentMessage?.fileName ?? '';
              const quotedWAMsg: WAMessage = {
                key: {
                  id: contextInfo.stanzaId ?? `quoted-${Date.now()}`,
                  remoteJid: chatJid,
                  participant: contextInfo.participant ?? undefined,
                  fromMe: false,
                },
                message: qm,
              };
              logger.debug({
                messageId: msg.key.id,
                quotedId: contextInfo.stanzaId,
                qmType,
                qmFileName,
                hasUrl: !!(qm.documentMessage?.url ?? qm.imageMessage?.url ?? qm.videoMessage?.url ?? qm.audioMessage?.url),
              }, 'Attempting quoted media download');
              // downloadAndSaveMedia catches errors internally and returns null on failure.
              // If it returns null here, we know the download failed (hasQuotedMedia is true),
              // so notify the agent rather than silently omitting the quoted file.
              quotedMediaInfo = await this.downloadAndSaveMedia(quotedWAMsg);
              if (!quotedMediaInfo) {
                const fileDesc = qmFileName ? `${qmType}: ${qmFileName}` : qmType;
                logger.warn({ messageId: msg.key.id, qmType, qmFileName }, 'Failed to download quoted media');
                quotedText = `${quotedText ? quotedText + ' ' : ''}[quoted ${fileDesc} — could not download]`;
              }
            }
          }

          // Build full content — prefix with quoted context so the agent sees it
          let fullContent = content;
          if (quotedText || quotedMediaInfo) {
            const label = quotedText
              ? `> ${quotedText.slice(0, 300)}${quotedText.length > 300 ? '…' : ''}`
              : `> [${quotedMediaInfo!.type}]`;
            fullContent = `${label}\n${content}`;
          }

          // New message media takes priority; fall back to quoted media
          const effectiveMedia = mediaInfo ?? quotedMediaInfo;

          // Skip protocol messages with no content of any kind
          if (!fullContent && !effectiveMedia) continue;

          const rawSender = msg.key.participant || msg.key.remoteJid || '';
          // Translate LID participant JID to phone JID so reactions work correctly
          const sender = rawSender.endsWith('@lid')
            ? await this.translateJid(rawSender)
            : rawSender;
          const senderName = msg.pushName || sender.split('@')[0];

          const fromMe = msg.key.fromMe || false;
          // Detect bot messages: with own number, fromMe is reliable.
          // With a shared number, only the bot adds the "${ASSISTANT_NAME}:" prefix
          // (see sendMessage below), so any prefixed message is ours. Baileys echoes
          // our IPC-sent messages back with the sender's JID and fromMe=false, and the
          // sender no longer matches ownPhoneJid() — relying on the prefix alone breaks
          // that echo loop without a fragile sender-JID guard.
          const isBotMessage = ASSISTANT_HAS_OWN_NUMBER
            ? fromMe
            : content.startsWith(`${ASSISTANT_NAME}:`);

          // Append audio transcription to message content
          let messageContent = fullContent || (effectiveMedia ? `[${effectiveMedia.type}]` : '');
          if (effectiveMedia?.transcription) {
            messageContent = messageContent
              ? `${messageContent}\n[Voice transcription: ${effectiveMedia.transcription}]`
              : `[Voice transcription: ${effectiveMedia.transcription}]`;
          }

          // Copy media to per-group subdirectory for container isolation
          if (effectiveMedia?.path) {
            const groupEntry = Object.entries(this.opts.registeredGroups()).find(([jid]) => jid === chatJid);
            if (groupEntry) {
              const groupMediaDir = path.join(MEDIA_DIR, groupEntry[1].folder);
              fs.mkdirSync(groupMediaDir, { recursive: true });
              const destPath = path.join(groupMediaDir, path.basename(effectiveMedia.path));
              if (!fs.existsSync(destPath)) {
                try { fs.copyFileSync(effectiveMedia.path, destPath); } catch { /* best effort */ }
                // Also copy any sidecar files (transcriptions, thumbnails, frames)
                for (const suffix of ['.txt', '.thumb.jpg', '.frame0.jpg', '.frame1.jpg', '.frame2.jpg', '.frame3.jpg', '.audio.ogg', '.audio.ogg.txt']) {
                  const sidecar = effectiveMedia.path + suffix;
                  if (fs.existsSync(sidecar)) {
                    try { fs.copyFileSync(sidecar, destPath + suffix); } catch { /* best effort */ }
                  }
                }
              }
            }
          }

          this.opts.onMessage(chatJid, {
            id: msg.key.id || '',
            chat_jid: chatJid,
            sender,
            sender_name: senderName,
            content: messageContent,
            timestamp,
            is_from_me: fromMe,
            is_bot_message: isBotMessage,
            media_type: effectiveMedia?.type ?? null,
            media_path: effectiveMedia?.path ?? null,
            media_mimetype: effectiveMedia?.mimetype ?? null,
            media_size: effectiveMedia?.size ?? null,
          }, this.name);
        }
      }
    });
  }

  async sendMessage(jid: string, text: string, opts?: SendOptions): Promise<void> {
    // Prefix bot messages with assistant name so users know who's speaking.
    // On a shared number, prefix is also needed in DMs (including self-chat)
    // to distinguish bot output from user messages.
    // Skip when the assistant has its own dedicated phone number, and for plain
    // sends to notify-only chats, where no agent reads the echo.
    const prefixed = ASSISTANT_HAS_OWN_NUMBER || opts?.plain
      ? text
      : `${ASSISTANT_NAME}: ${text}`;

    if (!this.connected) {
      if (opts?.plain) throw new Error(`${this.name} is not connected`);
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.info({ jid, length: prefixed.length, queueSize: this.outgoingQueue.length }, 'WA disconnected, message queued');
      return;
    }
    try {
      const sent = await this.sock.sendMessage(jid, { text: prefixed });
      this.resetWatchdog(true); // outgoing message proves connection is alive
      // Cache for retry-receipt honoring (getMessage above)
      if (sent?.key?.id && sent.message) this.cacheSentMessage(sent.key.id, sent.message);
      logger.info({ jid, length: prefixed.length }, 'Message sent');
    } catch (err) {
      if (opts?.plain) throw err;
      // If send fails, queue it for retry on reconnect (transient during initial sync)
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.info({ jid, err, queueSize: this.outgoingQueue.length }, 'Failed to send, message queued for retry');
    }
  }

  async sendFile(jid: string, buffer: Buffer, mimetype: string, filename: string, caption?: string): Promise<void> {
    if (!this.connected) {
      this.outgoingFileQueue.push({ jid, buffer, mimetype, filename, caption });
      logger.info({ jid, filename, queueSize: this.outgoingFileQueue.length }, 'WA disconnected, file queued');
      return;
    }
    try {
      await this._sendFileInternal(jid, buffer, mimetype, filename, caption);
    } catch (err) {
      // Retry once after 2s, then queue for later
      logger.info({ jid, filename, err }, 'File send failed, retrying in 2s');
      await new Promise((r) => setTimeout(r, 2000));
      try {
        await this._sendFileInternal(jid, buffer, mimetype, filename, caption);
      } catch (retryErr) {
        this.outgoingFileQueue.push({ jid, buffer, mimetype, filename, caption });
        logger.warn({ jid, filename, retryErr, queueSize: this.outgoingFileQueue.length }, 'File send retry failed, queued for reconnect');
      }
    }
  }

  private async _sendFileInternal(jid: string, buffer: Buffer, mimetype: string, filename: string, caption?: string): Promise<void> {
    if (mimetype.startsWith('image/')) {
      await this.sock.sendMessage(jid, { image: buffer, caption: caption ?? '', mimetype });
    } else if (mimetype.startsWith('video/')) {
      await this.sock.sendMessage(jid, { video: buffer, caption: caption ?? '', mimetype });
    } else {
      await this.sock.sendMessage(jid, { document: buffer, mimetype, fileName: filename, caption: caption ?? '' });
    }
    logger.info({ jid, filename, mimetype, bytes: buffer.length }, 'File sent');
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    if (!jid.endsWith('@g.us') && !jid.endsWith('@s.whatsapp.net')) return false;
    const chatChannel = getChatChannel(jid);
    // Unknown chats (no DB entry yet) fall to the primary channel
    if (!chatChannel) return this.isPrimary;
    return chatChannel === this.name;
  }

  ownPhoneJid(): string | undefined {
    if (!this.sock?.user?.id) return undefined;
    const phone = this.sock.user.id.split(':')[0];
    return `${phone}@s.whatsapp.net`;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.sock?.end(undefined);
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    try {
      const status = isTyping ? 'composing' : 'paused';
      logger.info({ jid, status, channel: this.name }, 'Sending presence update');
      await this.sock.sendPresenceUpdate(status, jid);
    } catch (err) {
      logger.warn({ jid, err }, 'Failed to update typing status');
    }
  }

  async sendReaction(jid: string, messageId: string, senderJid: string, emoji: string): Promise<void> {
    const MAX_ATTEMPTS = 3;
    const RETRY_DELAY_MS = 2000;

    // Translate LID once before any attempt
    const resolvedSender = senderJid.endsWith('@lid')
      ? await this.translateJid(senderJid)
      : senderJid;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        logger.info({ jid, messageId, emoji, senderJid, resolvedSender, attempt, channel: this.name }, 'Sending reaction');
        await this.sock.sendMessage(jid, {
          react: {
            text: emoji,
            key: {
              id: messageId,
              remoteJid: jid,
              participant: resolvedSender || undefined,
              fromMe: false,
            },
          },
        });
        logger.info({ jid, messageId, emoji, attempt }, 'Reaction sent');
        return;
      } catch (err) {
        if (attempt < MAX_ATTEMPTS) {
          logger.debug({ jid, messageId, emoji, attempt, err }, 'Reaction failed, retrying after delay');
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
        } else {
          logger.warn({ jid, messageId, senderJid, err }, 'Failed to send reaction after all attempts');
        }
      }
    }
  }

  /**
   * Update WhatsApp group description.
   * Used to post DashClaw URL and status info into the group info pane.
   */
  async updateGroupDescription(jid: string, description: string): Promise<void> {
    if (!this.connected) {
      logger.warn({ jid }, 'Cannot update group description: not connected');
      return;
    }
    try {
      await this.sock.groupUpdateDescription(jid, description);
      logger.info({ jid }, 'Updated group description');
    } catch (err) {
      logger.error({ err, jid }, 'Failed to update group description');
    }
  }

  /**
   * Sync group metadata from WhatsApp.
   * Fetches all participating groups and stores their names in the database.
   * Called on startup, daily, and on-demand via IPC.
   */
  async syncGroupMetadata(force = false): Promise<void> {
    if (!force) {
      const lastSync = getLastGroupSync();
      if (lastSync) {
        const lastSyncTime = new Date(lastSync).getTime();
        if (Date.now() - lastSyncTime < GROUP_SYNC_INTERVAL_MS) {
          logger.debug({ lastSync }, 'Skipping group sync - synced recently');
          return;
        }
      }
    }

    try {
      logger.info('Syncing group metadata from WhatsApp...');
      const groups = await this.sock.groupFetchAllParticipating();

      let count = 0;
      for (const [jid, metadata] of Object.entries(groups)) {
        if (metadata.subject) {
          updateChatName(jid, metadata.subject);
          count++;
        }
      }

      setLastGroupSync();
      logger.info({ count }, 'Group metadata synced');
    } catch (err) {
      logger.error({ err }, 'Failed to sync group metadata');
    }
  }

  private async translateJid(jid: string): Promise<string> {
    if (!jid.endsWith('@lid')) return jid;
    const lidUser = jid.split('@')[0].split(':')[0];

    // Check local cache first
    const cached = this.lidToPhoneMap[lidUser];
    if (cached) {
      logger.debug({ lidJid: jid, phoneJid: cached }, 'Translated LID to phone JID (cached)');
      return cached;
    }

    // Query Baileys' signal repository for the mapping
    try {
      const pn = await this.sock.signalRepository?.lidMapping?.getPNForLID(jid);
      if (pn) {
        const phoneJid = `${pn.split('@')[0].split(':')[0]}@s.whatsapp.net`;
        this.lidToPhoneMap[lidUser] = phoneJid;
        logger.info({ lidJid: jid, phoneJid }, 'Translated LID to phone JID (signalRepository)');
        return phoneJid;
      }
    } catch (err) {
      logger.debug({ err, jid }, 'Failed to resolve LID via signalRepository');
    }

    return jid;
  }

  /**
   * Download media from a WhatsApp message and save it to disk.
   * Returns media metadata if successful, null otherwise.
   */
  private async downloadAndSaveMedia(msg: WAMessage): Promise<MediaInfo | null> {
    try {
      // Determine media type and get the message content
      const messageContent = msg.message;
      if (!messageContent) return null;

      let mediaType: 'image' | 'video' | 'audio' | 'document' | null = null;
      let mimetype: string | null = null;
      let extension = '';
      let fileSize = 0;

      if (messageContent.imageMessage) {
        mediaType = 'image';
        mimetype = messageContent.imageMessage.mimetype || 'image/jpeg';
        extension = mimetype.split('/')[1] || 'jpg';
        fileSize = Number(messageContent.imageMessage.fileLength || 0);
      } else if (messageContent.stickerMessage) {
        mediaType = 'image';
        mimetype = messageContent.stickerMessage.mimetype || 'image/webp';
        extension = mimetype.includes('webp') ? 'webp' : 'png';
        fileSize = Number(messageContent.stickerMessage.fileLength || 0);
      } else if (messageContent.videoMessage) {
        // WhatsApp sends GIFs as videoMessage with gifPlayback=true
        const isGif = messageContent.videoMessage.gifPlayback;
        mediaType = isGif ? 'image' : 'video';
        mimetype = messageContent.videoMessage.mimetype || 'video/mp4';
        extension = isGif ? 'gif' : (mimetype.split('/')[1] || 'mp4');
        fileSize = Number(messageContent.videoMessage.fileLength || 0);
      } else if (messageContent.audioMessage) {
        mediaType = 'audio';
        mimetype = messageContent.audioMessage.mimetype || 'audio/ogg';
        extension = mimetype.includes('ogg') ? 'ogg' : 'mp3';
        fileSize = Number(messageContent.audioMessage.fileLength || 0);
      } else if (messageContent.documentMessage) {
        mediaType = 'document';
        mimetype = messageContent.documentMessage.mimetype || 'application/octet-stream';
        const fileName = messageContent.documentMessage.fileName || '';
        extension = fileName.split('.').pop() || 'bin';
        fileSize = Number(messageContent.documentMessage.fileLength || 0);
      } else {
        return null; // No media to download
      }

      // Check file size limit
      const effectiveMaxMB = MAX_MEDIA_SIZE_MB;
      const maxSizeBytes = effectiveMaxMB * 1024 * 1024;
      if (fileSize > maxSizeBytes) {
        logger.warn({
          messageId: msg.key.id,
          fileSize,
          maxSize: maxSizeBytes,
          fileSizeMB: (fileSize / 1024 / 1024).toFixed(2),
          maxSizeMB: effectiveMaxMB
        }, 'Media file exceeds size limit, skipping download');
        return null;
      }

      // Download the media. Baileys only auto-retries reupload for 404/410;
      // 403 is not in its list, so we catch it and refresh the URL manually.
      let buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        {
          logger: logger,
          reuploadRequest: this.sock.updateMediaMessage,
        },
      ).catch(async (err) => {
        if (err?.output?.statusCode === 403) {
          logger.debug({ messageId: msg.key.id }, 'Got 403 on media download, refreshing URL via reupload');
          const refreshed = await this.sock.updateMediaMessage(msg);
          return downloadMediaMessage(refreshed, 'buffer', {}, { logger, reuploadRequest: this.sock.updateMediaMessage }) as Promise<Buffer>;
        }
        throw err;
      }) as Buffer;

      if (!buffer || buffer.length === 0) {
        logger.warn({ messageId: msg.key.id }, 'Downloaded media buffer is empty');
        return null;
      }

      // Validate file type matches claimed MIME type (magic byte check)
      if (!validateFileType(buffer, mimetype)) {
        logger.warn({
          messageId: msg.key.id,
          claimedMimetype: mimetype,
          actualSize: buffer.length,
        }, 'File type validation failed - magic bytes do not match claimed MIME type');
        return null;
      }

      // Ensure media directory exists
      fs.mkdirSync(MEDIA_DIR, { recursive: true });

      // Save to disk with message ID as filename.
      // SECURITY: `extension` derives from attacker-controlled protobuf fields
      // (mimetype / document fileName). Whitelist it to alphanumerics so it can
      // neither traverse the path (../) nor inject shell metacharacters into the
      // sips/ffmpeg commands below. Any sender in any registered group can set
      // these fields, so this runs before every media message touches the disk.
      const safeExt = (extension || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
      const messageId = msg.key.id || `${Date.now()}`;
      const sanitizedId = messageId.replace(/[^a-zA-Z0-9-_]/g, '_');
      const filename = `${sanitizedId}.${safeExt}`;
      const filePath = path.join(MEDIA_DIR, filename);

      // Defense in depth: never write outside MEDIA_DIR.
      if (!path.resolve(filePath).startsWith(path.resolve(MEDIA_DIR) + path.sep)) {
        logger.warn({ messageId, filePath }, 'Refusing media write outside MEDIA_DIR');
        return null;
      }

      fs.writeFileSync(filePath, buffer);

      // Resize images to max 1568px (Claude API limit for multi-image is 2000px;
      // 1568px gives headroom and is Claude's recommended long-edge for best quality/token ratio).
      if (mediaType === 'image' && process.platform === 'darwin') {
        try {
          execFileSync(
            'sips',
            ['--resampleHeightWidthMax', '1568', filePath],
            { stdio: 'pipe', timeout: 30000 },
          );
          const newSize = fs.statSync(filePath).size;
          logger.debug({ messageId, originalSize: buffer.length, newSize }, 'Image resized for API compatibility');
          buffer = fs.readFileSync(filePath);
        } catch {
          // sips failed (unsupported format, etc) — use original
        }
      }

      // ── Video: extract keyframes + transcribe audio track ────────────
      if (mediaType === 'video') {
        try {
          // Extract up to 4 evenly-spaced keyframes so the agent can see the video
          const duration = (() => {
            try {
              const out = execFileSync(
                'ffprobe',
                ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
                { stdio: 'pipe', timeout: 10000 },
              ).toString().trim();
              return parseFloat(out) || 10;
            } catch { return 10; }
          })();
          const frameCount = Math.min(4, Math.max(1, Math.floor(duration / 3)));
          for (let i = 0; i < frameCount; i++) {
            const timestamp = Math.min(duration * (i + 1) / (frameCount + 1), duration - 0.5);
            const framePath = `${filePath}.frame${i}.jpg`;
            execFileSync(
              'ffmpeg',
              ['-i', filePath, '-ss', timestamp.toFixed(2), '-vframes', '1', '-q:v', '2', framePath, '-y'],
              { stdio: 'pipe', timeout: 15000 },
            );
            if (process.platform === 'darwin' && fs.existsSync(framePath)) {
              try { execFileSync('sips', ['--resampleHeightWidthMax', '1568', framePath], { stdio: 'pipe', timeout: 10000 }); } catch {}
            }
          }
          // Keep backward-compatible thumbnail
          const thumbPath = `${filePath}.thumb.jpg`;
          if (!fs.existsSync(thumbPath) && fs.existsSync(`${filePath}.frame0.jpg`)) {
            fs.copyFileSync(`${filePath}.frame0.jpg`, thumbPath);
          }
          // Extract audio track for transcription
          const audioTrack = `${filePath}.audio.ogg`;
          try {
            execFileSync('ffmpeg', ['-i', filePath, '-vn', '-acodec', 'libopus', '-y', audioTrack], { stdio: 'pipe', timeout: 30000 });
          } catch { /* no audio track or ffmpeg issue */ }
          logger.info({ messageId, frameCount, duration: duration.toFixed(1) }, 'Video frames extracted');
        } catch {
          // ffmpeg not available or failed
        }
      }

      logger.info({
        messageId,
        mediaType,
        mimetype,
        size: buffer.length,
        path: filePath
      }, 'Media downloaded and saved');

      // ── Transcribe audio using local mlx-whisper (Apple Silicon) ────
      // Falls back to OpenAI Whisper API if local model unavailable
      let transcription: string | undefined;
      const transcribeTargets: string[] = [];
      if (mediaType === 'audio') transcribeTargets.push(filePath);
      // Also transcribe video audio tracks
      if (mediaType === 'video') {
        const audioTrack = `${filePath}.audio.ogg`;
        if (fs.existsSync(audioTrack)) transcribeTargets.push(audioTrack);
      }

      for (const target of transcribeTargets) {
        try {
          // Try local mlx-whisper first (fast, free, private)
          const venvPython = path.join(process.cwd(), '.venv', 'bin', 'python3');
          const transcribeScript = path.join(process.cwd(), 'scripts', 'transcribe.py');
          if (fs.existsSync(venvPython) && fs.existsSync(transcribeScript)) {
            const result = execFileSync(venvPython, [transcribeScript, target], {
              stdio: 'pipe',
              timeout: 120000, // 2 min for large files
              env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
            }).toString().trim();
            if (result) {
              transcription = result;
              fs.writeFileSync(`${target}.txt`, transcription);
              logger.info({ messageId, chars: transcription.length, method: 'mlx-whisper' }, 'Audio transcribed (local)');
            }
          } else {
            // Fallback: OpenAI Whisper API
            const apiKey = process.env.OPENAI_API_KEY;
            if (apiKey) {
              const FormData = (await import('form-data')).default;
              const form = new FormData();
              form.append('file', fs.createReadStream(target), { filename: path.basename(target), contentType: 'audio/ogg' });
              form.append('model', 'whisper-1');
              const resp = await fetch('https://api.openai.com/v1/audio/transcriptions', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${apiKey}`, ...form.getHeaders() },
                body: form as any,
              });
              if (resp.ok) {
                const json = await resp.json() as { text: string };
                transcription = json.text;
                fs.writeFileSync(`${target}.txt`, transcription);
                logger.info({ messageId, chars: transcription.length, method: 'openai' }, 'Audio transcribed (API)');
              }
            }
          }
        } catch (err) {
          logger.warn({ err, messageId, target }, 'Audio transcription error (non-fatal)');
        }
      }

      return {
        type: mediaType,
        path: filePath,
        mimetype,
        size: buffer.length,
        transcription,
      };
    } catch (err) {
      logger.error({ err, messageId: msg.key.id }, 'Failed to download media');
      return null;
    }
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || (this.outgoingQueue.length === 0 && this.outgoingFileQueue.length === 0)) return;
    this.flushing = true;
    try {
      // Flush text messages (dedup by jid+text)
      const flushedKeys = new Set<string>();
      logger.info({ texts: this.outgoingQueue.length, files: this.outgoingFileQueue.length }, 'Flushing outgoing queues');
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        const key = `${item.jid}:${item.text}`;
        if (flushedKeys.has(key)) {
          logger.info({ jid: item.jid }, 'Skipped duplicate in flush queue');
          continue;
        }
        flushedKeys.add(key);
        // Send directly — queued items are already prefixed by sendMessage
        await this.sock.sendMessage(item.jid, { text: item.text });
        logger.info({ jid: item.jid, length: item.text.length }, 'Queued message sent');
      }
      // Flush file queue
      while (this.outgoingFileQueue.length > 0) {
        const item = this.outgoingFileQueue.shift()!;
        try {
          await this._sendFileInternal(item.jid, item.buffer, item.mimetype, item.filename, item.caption);
          logger.info({ jid: item.jid, filename: item.filename }, 'Queued file sent');
        } catch (err) {
          logger.warn({ jid: item.jid, filename: item.filename, err }, 'Failed to send queued file');
        }
      }
    } finally {
      this.flushing = false;
    }
  }
}
