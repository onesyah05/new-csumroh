import path from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState,
  downloadMediaMessage,
  normalizeMessageContent,
  getContentType,
  type BaileysEventMap,
  type WASocket,
  type WAMessage,
} from '@whiskeysockets/baileys';
import { z } from 'zod';
import { addLidMappings, normalizePhone, toGatewayCall, toGatewayContact, toGatewayMessage, toMessageChange, type HistoryContact } from './messages.js';
import { editMessage, type EditSocket } from './edit.js';
import { classifyDisconnect, reconnectDelayMs, resolveWaVersion } from './connection.js';
import { acquireInstanceLock } from './instance-lock.js';
import { declaredMediaBytes, exceedsMediaLimit, MAX_INBOUND_MEDIA_BYTES } from './media-limits.js';
import { Outbox, type OutboxItem, type SendResult } from './outbox.js';

dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const env = z.object({ WA_GATEWAY_PORT: z.coerce.number().default(4001), WA_GATEWAY_SECRET: z.string().min(16), API_INTERNAL_URL: z.string().url().default('http://localhost:4000'), WEB_ORIGIN: z.string().default('http://localhost:5173'), WA_GATEWAY_HOST: z.string().default('127.0.0.1') }).parse(process.env);

/** Perbandingan secret internal yang tidak membocorkan panjang prefix yang cocok lewat waktu respons. */
function secretMatches(candidate: string | undefined) {
  const a = Buffer.from(candidate ?? '');
  const b = Buffer.from(env.WA_GATEWAY_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}
const logger = pino({ level: process.env.NODE_ENV === 'production' ? 'info' : 'warn' });
const sessions = new Map<number, WASocket>();
const statuses = new Map<number, string>();
const lidPnMaps = new Map<number, Map<string, string>>();
const reconnectTimers = new Map<number, NodeJS.Timeout>();
const reconnectAttempts = new Map<number, number>();
const generations = new Map<number, number>();
const manuallyStopped = new Set<number>();
const sessionsRoot = path.resolve(process.cwd(), 'sessions');
const brandIdSchema = z.coerce.number().int().positive();

/** Galat 500 yang sama berulang untuk satu event = bug data, bukan API mati; setelah batas ini event dibuang. */
const MAX_SERVER_ERRORS_PER_EVENT = 10;
let headServerErrors = 0;

async function deliverToApi(item: OutboxItem): Promise<SendResult> {
  try {
    const response = await fetch(`${env.API_INTERNAL_URL}/internal${item.pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-secret': env.WA_GATEWAY_SECRET },
      body: JSON.stringify(item.payload),
      // Impor riwayat 50 pesan bisa lama; timeout hanya untuk koneksi yang benar-benar menggantung.
      signal: AbortSignal.timeout(120_000),
    });
    if (response.ok) {
      headServerErrors = 0;
      return 'delivered';
    }
    // API sedang restart/di balik proxy (502–504), dibatasi (429), atau secret belum cocok (401): tunggu, jangan buang.
    if ([401, 408, 429, 502, 503, 504].includes(response.status)) return 'retry';
    if (response.status >= 500 && ++headServerErrors < MAX_SERVER_ERRORS_PER_EVENT) return 'retry';
    headServerErrors = 0;
    logger.error({ status: response.status, pathname: item.pathname, body: (await response.text().catch(() => '')).slice(0, 500) }, 'API rejected gateway event; dropped');
    return 'drop';
  } catch {
    // API tidak terjangkau (restart saat deploy): event tetap di antrean.
    return 'retry';
  }
}

const outbox = new Outbox(path.resolve(process.cwd(), 'outbox'), deliverToApi);

/** Semua event ke API lewat antrean di disk: tidak ada pesan yang hilang saat API restart atau error sementara. */
async function notify(pathname: string, payload: unknown) {
  try {
    await outbox.enqueue({ pathname, payload });
  } catch (error) {
    logger.error({ error, pathname }, 'Failed to queue API notification');
  }
}

/**
 * Ekstensi dokumen dari daftar putih, bukan dari nama file kiriman jamaah: .html/.svg/.js dsb. disimpan
 * sebagai .bin agar tidak pernah disajikan sebagai konten aktif. Samakan dengan API (`CHAT_MEDIA_EXTENSIONS`).
 */
const SAFE_MEDIA_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic',
  '.mp4', '.3gp', '.mov', '.mp3', '.ogg', '.opus', '.m4a', '.aac', '.wav',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv', '.zip', '.rar',
]);
function safeMediaExtension(fileName: string | undefined, mimeType = '') {
  const ext = path.extname(fileName ?? '').toLowerCase();
  if (SAFE_MEDIA_EXTENSIONS.has(ext)) return ext;
  if (mimeType.startsWith('image/')) return '.jpg';
  if (mimeType.includes('pdf')) return '.pdf';
  return '.bin';
}

const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
/** Pesan yang medianya diunduh ke server. Stiker (.webp) ikut agar CS melihat isinya, bukan hanya "[Stiker]". */
const MEDIA_MESSAGE_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

async function downloadAndSaveMedia(socket: WASocket, message: WAMessage): Promise<string | null> {
  try {
    const content = normalizeMessageContent(message.message);
    if (!content) return null;
    const messageType = getContentType(content);
    if (!messageType || !MEDIA_MESSAGE_TYPES.includes(messageType)) {
      return null;
    }

    // Berkas besar tidak diunduh: seluruhnya dimuat ke memori, dan beberapa berkas sekaligus mematikan gateway.
    const declaredBytes = declaredMediaBytes(content, messageType);
    if (exceedsMediaLimit(declaredBytes)) {
      logger.warn({ messageId: message.key.id, messageType, bytes: declaredBytes, limit: MAX_INBOUND_MEDIA_BYTES }, 'Media too large; forwarding message without file');
      return null;
    }

    // Unduhan yang menggantung tidak boleh menahan pesan-pesan berikutnya: setelah 30 dtk pesan diteruskan tanpa media.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), MEDIA_DOWNLOAD_TIMEOUT_MS); });
    const buffer = await Promise.race([
      downloadMediaMessage(message, 'buffer', {}, { logger, reuploadRequest: socket.updateMediaMessage }),
      timeout,
    ]).finally(() => clearTimeout(timer));
    if (buffer === null) logger.warn({ messageId: message.key.id }, 'Media download timed out');

    if (!buffer || !Buffer.isBuffer(buffer)) return null;
    // Ukuran yang dinyatakan pengirim bisa tidak ada atau salah: batas dicek lagi pada hasil unduhan.
    if (buffer.length > MAX_INBOUND_MEDIA_BYTES) return null;

    let ext = '.bin';
    if (messageType === 'imageMessage') ext = '.jpg';
    else if (messageType === 'stickerMessage') ext = '.webp';
    else if (messageType === 'videoMessage') ext = '.mp4';
    else if (messageType === 'audioMessage') ext = (content as any).audioMessage?.ptt ? '.ogg' : '.mp3';
    else if (messageType === 'documentMessage') {
      const doc = (content as any).documentMessage;
      ext = safeMediaExtension(doc?.fileName, doc?.mimetype);
    }

    // Nama acak: URL media tidak bisa ditebak dari ID pesan WhatsApp.
    const fileName = `${Date.now()}_${randomUUID()}${ext}`;

    const uploadsDir = path.resolve(process.cwd(), '..', 'api', 'uploads', 'media');
    await mkdir(uploadsDir, { recursive: true });
    await writeFile(path.join(uploadsDir, fileName), buffer);
    return `/uploads/media/${fileName}`;
  } catch (err) {
    logger.warn({ err, messageId: message.key.id }, 'Failed to download media message');
    return null;
  }
}

async function syncContacts(brandId: number, contacts: HistoryContact[], lidPnMap: Map<string, string>, devicePhone?: string) {
  const normalized = contacts
    .map((contact) => toGatewayContact(brandId, contact, lidPnMap))
    .filter((contact): contact is NonNullable<typeof contact> => Boolean(contact));
  if (!normalized.length) return;
  logger.info({ brandId, received: contacts.length, imported: normalized.length }, 'Importing WhatsApp contacts');
  for (let index = 0; index < normalized.length; index += 100) {
    await notify('/contacts/sync', { brandId, devicePhone, contacts: normalized.slice(index, index + 100) });
  }
}

async function startSession(brandId: number) {
  const generation = (generations.get(brandId) ?? 0) + 1;
  generations.set(brandId, generation);
  manuallyStopped.delete(brandId);
  const reconnectTimer = reconnectTimers.get(brandId);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimers.delete(brandId);
  const previous = sessions.get(brandId);
  sessions.delete(brandId);
  previous?.end(undefined);
  statuses.set(brandId, 'connecting');
  await notify('/wa/status', { brandId, status: 'connecting', qrCode: null });
  const authPath = path.join(sessionsRoot, `brand_${brandId}`);
  await mkdir(authPath, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const version = await resolveWaVersion(() => fetchLatestWaWebVersion(), () => fetchLatestBaileysVersion());
  const lidPnMap = new Map<string, string>();
  lidPnMaps.set(brandId, lidPnMap);
  const socket = makeWASocket({
    auth: state,
    version,
    browser: Browsers.ubuntu('CS Umroh'),
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: true,
    shouldSyncHistoryMessage: () => true,
  });
  sessions.set(brandId, socket);
  // Nomor akun yang benar-benar menerima event ini. API memakainya untuk memisahkan kontak & riwayat per device,
  // tanpa bergantung pada status sesi di database (bisa sesaat kosong saat sambung ulang).
  const devicePhone = () => socket.user?.id?.split(':')[0]?.split('@')[0] || undefined;
  // Event chat diteruskan ke API berurutan sesuai kedatangan. Pesan media menunggu download dulu; tanpa antrean ini
  // "hapus untuk semua", edit, atau centang yang datang sesudahnya bisa sampai ke API lebih dulu lalu diabaikan
  // karena pesan aslinya belum tersimpan.
  let eventChain: Promise<void> = Promise.resolve();
  const onInOrder = <E extends keyof BaileysEventMap>(event: E, handler: (arg: BaileysEventMap[E]) => Promise<void>) => {
    socket.ev.on(event, (arg) => {
      eventChain = eventChain
        .then(() => handler(arg))
        .catch((error) => logger.error({ err: error, brandId, event }, 'WhatsApp event handler failed'));
    });
  };
  socket.ev.on('creds.update', saveCreds);
  socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (generations.get(brandId) !== generation) return;
    if (qr) { statuses.set(brandId,'qr_ready'); await notify('/wa/status',{brandId,status:'qr_ready',qrCode:await QRCode.toDataURL(qr)}); }
    if (connection === 'open') {
      statuses.set(brandId, 'connected');
      reconnectAttempts.delete(brandId);
      await notify('/wa/status', { brandId, status: 'connected', qrCode: null, phoneNumber: socket.user?.id.split(':')[0] });
    }
    if (connection === 'close') {
      sessions.delete(brandId);
      statuses.set(brandId, 'disconnected');
      const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      const { kind, permanent, clearCredentials } = classifyDisconnect(code);
      if (permanent) {
        logger.error({ brandId, code, kind }, 'WhatsApp session closed permanently; auto-reconnect disabled until the device is reconnected from the CRM.');
      }
      if (clearCredentials) {
        await rm(path.join(sessionsRoot, `brand_${brandId}`), { recursive: true, force: true }).catch(() => null);
      }
      const willReconnect = !permanent && !manuallyStopped.has(brandId);
      // Putus sesaat (sambung ulang otomatis) dilaporkan sebagai "connecting": device tetap tertaut dan nomornya tetap,
      // sehingga Inbox tidak mengosongkan daftar chat setiap kali WhatsApp menutup koneksi beberapa detik.
      statuses.set(brandId, willReconnect ? 'connecting' : 'disconnected');
      await notify('/wa/status', { brandId, status: willReconnect ? 'connecting' : 'disconnected', qrCode: null, reason: kind });
      if (willReconnect) {
        // Jeda berlipat: internet mati berjam-jam tidak membuat gateway membombardir server WhatsApp.
        const attempt = reconnectAttempts.get(brandId) ?? 0;
        reconnectAttempts.set(brandId, attempt + 1);
        const delay = kind === 'restart' ? 1_000 : reconnectDelayMs(attempt);
        // Alasan teks dari WhatsApp (mis. "Stream Errored (…)") untuk mendiagnosis putus berulang.
        const error = lastDisconnect?.error as (Error & { data?: { tag?: string; attrs?: unknown; content?: unknown } }) | undefined;
        const detail = error?.data && typeof error.data === 'object'
          ? JSON.stringify({ tag: error.data.tag, attrs: error.data.attrs, content: error.data.content }).slice(0, 500)
          : undefined;
        logger.warn({ brandId, code, reason: error?.message, detail, attempt: attempt + 1, delay }, 'WhatsApp connection closed; reconnecting');
        const timer = setTimeout(() => void startSession(brandId), delay);
        reconnectTimers.set(brandId, timer);
      }
    }
  });
  onInOrder('messaging-history.set', async ({ contacts, lidPnMappings, messages, chats }: any) => {
    addLidMappings(lidPnMap, lidPnMappings, contacts);
    const unreadChatJids = new Set<string>();
    if (Array.isArray(chats)) {
      for (const chat of chats) {
        if ((chat?.unreadCount ?? 0) > 0 && chat?.id) {
          unreadChatJids.add(chat.id);
        }
      }
    }

    const history = messages
      .map((message: any) => {
        const remoteJid = message.key?.remoteJid;
        const isChatUnread = remoteJid ? unreadChatJids.has(remoteJid) : false;
        return toGatewayMessage(brandId, message, lidPnMap, {
          isHistory: true,
          isChatRead: !isChatUnread,
        });
      })
      .filter((message: any): message is NonNullable<typeof message> => Boolean(message));
    const skipped = messages.length - history.length;
    logger.info({ brandId, received: messages.length, imported: history.length, skipped }, 'Importing WhatsApp history');
    for (let index = 0; index < history.length; index += 50) {
      await notify('/messages/history', { brandId, devicePhone: devicePhone(), messages: history.slice(index, index + 50) });
    }
    // Sync contacts AFTER history messages so existing prospects get updated with WhatsApp username / contact name
    await syncContacts(brandId, contacts, lidPnMap, devicePhone());
  });
  onInOrder('messages.upsert', async ({ messages }) => {
    for (const message of messages) {
      // Pesan ditarik/diedit pengirim: perbarui pesan asli di CRM, bukan pesan baru.
      const change = toMessageChange(message, lidPnMap);
      if (change) {
        await notify(change.kind === 'revoked' ? '/messages/revoked' : '/messages/edited', { brandId, ...change });
        continue;
      }
      const payload = toGatewayMessage(brandId, message, lidPnMap);
      if (payload) {
        if (MEDIA_MESSAGE_TYPES.includes(payload.messageType) && !payload.mediaUrl) {
          const mediaUrl = await downloadAndSaveMedia(socket, message);
          if (mediaUrl) payload.mediaUrl = mediaUrl;
        }
        await notify('/messages/incoming', { ...payload, devicePhone: devicePhone() });
      }
    }
  });
  onInOrder('chats.update', async (updates) => {
    for (const update of updates) {
      if (!update.id) continue;
      const isRead = update.unreadCount === 0 || (update as any).read === true;
      if (isRead) {
        await notify('/chats/read', {
          brandId,
          devicePhone: devicePhone(),
          remoteJid: update.id,
        });
      }
    }
  });
  onInOrder('messages.update', async (updates) => {
    for (const { key, update } of updates) {
      if (!key?.id) continue;
      const rawStatus = (update as any)?.status;
      let status: string | undefined;
      if (rawStatus === 4 || rawStatus === 5 || rawStatus === 'READ' || rawStatus === 'PLAYED') {
        status = 'read';
      } else if (rawStatus === 3 || rawStatus === 'DELIVERY_ACK') {
        status = 'delivered';
      } else if (rawStatus === 2 || rawStatus === 'SERVER_ACK') {
        status = 'sent';
      }
      if (status) {
        await notify('/messages/status', {
          brandId,
          messageId: key.id,
          remoteJid: key.remoteJid,
          status,
        });
      }
    }
  });
  onInOrder('message-receipt.update', async (receipts) => {
    for (const item of receipts) {
      if (!item.key?.id) continue;
      const receipt = item.receipt;
      const isRead = Boolean(receipt?.readTimestamp || (receipt as any)?.read || receipt?.playedTimestamp);
      if (isRead) {
        await notify('/messages/status', {
          brandId,
          messageId: item.key.id,
          remoteJid: item.key.remoteJid,
          status: 'read',
        });
      } else if (receipt?.receiptTimestamp) {
        await notify('/messages/status', {
          brandId,
          messageId: item.key.id,
          remoteJid: item.key.remoteJid,
          status: 'delivered',
        });
      }
    }
  });
  // Telepon/video call dari jamaah: CS diberi tahu dan riwayatnya tercatat di chat (tidak ditolak otomatis).
  onInOrder('call', async (calls) => {
    for (const call of calls) {
      const payload = toGatewayCall(brandId, call, lidPnMap, devicePhone());
      if (payload) await notify('/calls/event', { ...payload, devicePhone: devicePhone() });
    }
  });
  onInOrder('messages.reaction', async (reactions) => {
    for (const item of reactions) {
      if (!item.key?.id) continue;
      await notify('/messages/reaction', {
        brandId,
        messageId: item.key.id,
        remoteJid: item.key.remoteJid,
        emoji: item.reaction?.text || null,
      });
    }
  });
  onInOrder('contacts.upsert', async (contacts) => {
    addLidMappings(lidPnMap, [], contacts);
    await syncContacts(brandId, contacts, lidPnMap, devicePhone());
  });
  onInOrder('contacts.update', async (contacts) => {
    addLidMappings(lidPnMap, [], contacts);
    await syncContacts(brandId, contacts, lidPnMap, devicePhone());
  });
  return socket;
}

async function stopSession(brandId: number) {
  manuallyStopped.add(brandId);
  generations.set(brandId, (generations.get(brandId) ?? 0) + 1);
  const reconnectTimer = reconnectTimers.get(brandId);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimers.delete(brandId);
  const socket = sessions.get(brandId);
  sessions.delete(brandId);
  lidPnMaps.delete(brandId);
  if (socket) {
    await socket.logout().catch((error) => logger.warn({ error, brandId }, 'WhatsApp logout failed'));
    socket.end(undefined);
  }
  statuses.set(brandId, 'disconnected');
  reconnectAttempts.delete(brandId);
  await rm(path.join(sessionsRoot, `brand_${brandId}`), { recursive: true, force: true });
  await notify('/wa/status', { brandId, status: 'disconnected', qrCode: null, phoneNumber: null, reason: 'manual' });
}

async function restoreSessions() {
  await mkdir(sessionsRoot, { recursive: true });
  const entries = await readdir(sessionsRoot, { withFileTypes: true });
  const brandIds = entries
    .filter((entry) => entry.isDirectory() && /^brand_\d+$/.test(entry.name))
    .map((entry) => Number(entry.name.slice('brand_'.length)));
  await Promise.allSettled(brandIds.map((brandId) => startSession(brandId)));
  if (brandIds.length) logger.info({ brandIds }, 'Restored WhatsApp sessions');
}

let markSessionsRestored!: () => void;
/** Selesai setelah antrean lama dimuat dan semua sesi tersimpan dicoba dipulihkan (berhasil atau tidak). */
const sessionsRestored = new Promise<void>((resolve) => { markSessionsRestored = resolve; });

const app = express();
app.use(helmet());
const origins=env.WEB_ORIGIN.split(',').map((item)=>item.trim());
app.use(cors({origin(origin,callback){callback(null,!origin||origins.includes(origin));},credentials:true}));
// Hanya dipanggil API (media base64 hingga ±40 MB); ditempatkan setelah pemeriksaan secret di bawah.
app.get('/health', (_req, res) => res.json({ success: true, data: { service: 'wa-gateway', sessions: sessions.size, queued: outbox.size } }));
app.use((req, res, next) => {
  if (!secretMatches(req.get('x-internal-secret'))) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }
  next();
});
app.use(express.json({ limit: '50mb' }));
app.post('/sessions/:brandId/start', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    // Setelah restart, peta status kosong sampai sesi tersimpan selesai dipulihkan. Menilai sebelum itu menganggap sesi
    // yang sah sebagai "tidak tertaut" dan menghapus kredensialnya (scan QR ulang).
    await sessionsRestored;
    // Kredensial hanya dihapus bila sesi memang tidak tertaut. Saat menyambung ulang (connecting), sesi masih sah:
    // menghapusnya memaksa scan QR ulang hanya karena koneksi putus sebentar.
    const current = statuses.get(brandId);
    if (current !== 'connected' && current !== 'connecting') {
      await rm(path.join(sessionsRoot, `brand_${brandId}`), { recursive: true, force: true }).catch(() => null);
    }
    reconnectAttempts.delete(brandId);
    await startSession(brandId);
    res.json({ success: true, data: { brandId, status: statuses.get(brandId) } });
  } catch (error) {
    next(error);
  }
});
app.post('/sessions/:brandId/logout', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    await stopSession(brandId);
    res.json({ success: true, data: { brandId, status: 'disconnected' } });
  } catch (error) {
    next(error);
  }
});
app.get('/sessions/:brandId/status',(req,res,next)=>{try{const brandId=brandIdSchema.parse(req.params.brandId);res.json({success:true,data:{brandId,status:statuses.get(brandId)??'disconnected',phoneNumber:sessions.get(brandId)?.user?.id}});}catch(error){next(error);}});
app.get('/sessions/:brandId/profile-pic', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const jid = req.query.jid ? String(req.query.jid) : undefined;
    const phone = req.query.phone ? String(req.query.phone) : undefined;
    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const lidPnMap = lidPnMaps.get(brandId);
    const candidates: string[] = [];
    if (jid) candidates.push(jid);
    if (jid && jid.endsWith('@lid')) {
      const pn = lidPnMap?.get(jid) || (phone ? phone.replace(/\D/g, '') : undefined);
      if (pn) candidates.push(`${pn}@s.whatsapp.net`);
      try {
        const mapped = await socket.signalRepository?.lidMapping?.getPNForLID(jid);
        if (mapped) candidates.push(`${mapped.replace(/\D/g, '')}@s.whatsapp.net`);
      } catch {}
    }
    if (phone) {
      const cleanPhone = phone.replace(/\D/g, '');
      if (cleanPhone) candidates.push(`${cleanPhone}@s.whatsapp.net`);
    }

    let url: string | null = null;
    for (const cand of candidates) {
      try {
        const fetched = await socket.profilePictureUrl(cand, 'image');
        if (fetched) {
          url = fetched;
          break;
        }
      } catch {
        try {
          const fetched = await socket.profilePictureUrl(cand, 'preview');
          if (fetched) {
            url = fetched;
            break;
          }
        } catch {}
      }
    }

    res.json({ success: true, data: { url } });
  } catch (error) {
    next(error);
  }
});
app.post('/sessions/:brandId/history',async(req,res,next)=>{try{const brandId=brandIdSchema.parse(req.params.brandId);const input=z.object({jid:z.string().min(5).max(100),phone:z.string().min(5).max(30).optional(),messageId:z.string().min(1).max(100),isFromMe:z.boolean(),timestamp:z.coerce.number().int().positive(),count:z.coerce.number().int().min(1).max(50).default(50)}).parse(req.body);const socket=sessions.get(brandId);if(!socket||statuses.get(brandId)!=='connected'){res.status(409).json({success:false,error:'WhatsApp session is not connected'});return;}if(input.jid.endsWith('@lid')){const mapped=await socket.signalRepository.lidMapping.getPNForLID(input.jid).catch(()=>undefined);if(mapped)lidPnMaps.get(brandId)?.set(input.jid,mapped);else if(input.phone)lidPnMaps.get(brandId)?.set(input.jid,input.phone);}const requestId=await socket.fetchMessageHistory(input.count,{remoteJid:input.jid,id:input.messageId,fromMe:input.isFromMe},input.timestamp*1000);logger.info({brandId,jid:input.jid,count:input.count,requestId},'Requested on-demand WhatsApp history');res.status(202).json({success:true,data:{requestId,status:'requested'}});}catch(error){next(error);}});
app.post('/sessions/:brandId/resolve-lids', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({ jids: z.array(z.string().min(5)) }).parse(req.body);
    const socket = sessions.get(brandId);
    const lidPnMap = lidPnMaps.get(brandId);
    const results: Record<string, string> = {};
    for (const jid of input.jids) {
      if (!jid.endsWith('@lid')) continue;
      let pn = lidPnMap?.get(jid);
      if (!pn && socket) {
        pn = await (socket as any).signalRepository?.lidMapping?.getPNForLID(jid).catch(() => undefined);
        if (pn) lidPnMap?.set(jid, pn);
      }
      if (pn) {
        results[jid] = pn.replace(/\D/g, '');
      }
    }
    res.json({ success: true, data: results });
  } catch (error) {
    next(error);
  }
});
/** JID tujuan kirim: nomor polos jadi JID, @lid dipetakan ke nomor HP bila gateway sudah tahu pasangannya. */
function resolveTargetJid(brandId: number, jid: string) {
  if (!jid.includes('@')) return `${jid.replace(/\D/g, '')}@s.whatsapp.net`;
  if (jid.endsWith('@lid')) {
    const clean = normalizePhone(lidPnMaps.get(brandId)?.get(jid) ?? '');
    if (clean) return `${clean}@s.whatsapp.net`;
  }
  return jid;
}

// Cek apakah nomor terdaftar di WhatsApp sebelum chat pertama ke nomor yang belum pernah menghubungi.
app.post('/sessions/:brandId/check-number', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({ phone: z.string().regex(/^\d{6,20}$/) }).parse(req.body);
    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }
    const [result] = (await socket.onWhatsApp(`${input.phone}@s.whatsapp.net`)) ?? [];
    res.json({ success: true, data: { exists: Boolean(result?.exists), jid: result?.jid ?? null } });
  } catch (error) {
    next(error);
  }
});

app.post('/sessions/:brandId/messages', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(5),
      text: z.string().min(1).max(4000),
      quotedMessageId: z.string().optional(),
      quotedText: z.string().optional(),
      isQuotedFromMe: z.boolean().optional(),
    }).parse(req.body);
    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);

    const options: any = {};
    if (input.quotedMessageId) {
      options.quoted = {
        key: {
          remoteJid: targetJid,
          id: input.quotedMessageId,
          fromMe: input.isQuotedFromMe ?? false,
        },
        message: {
          conversation: input.quotedText || '',
        },
      };
    }

    const sent = await socket.sendMessage(targetJid, { text: input.text }, options);
    res.status(201).json({ success: true, data: { messageId: sent?.key.id } });
  } catch (error) {
    next(error);
  }
});

app.post('/sessions/:brandId/media', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(5),
      fileName: z.string().min(1).max(255),
      mimeType: z.string().min(1).max(100),
      base64Data: z.string().min(1),
      mediaType: z.enum(['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage']),
      caption: z.string().max(4000).optional(),
      quotedMessageId: z.string().optional(),
      quotedText: z.string().optional(),
      isQuotedFromMe: z.boolean().optional(),
    }).parse(req.body);

    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);

    const options: any = {};
    if (input.quotedMessageId) {
      options.quoted = {
        key: {
          remoteJid: targetJid,
          id: input.quotedMessageId,
          fromMe: input.isQuotedFromMe ?? false,
        },
        message: {
          conversation: input.quotedText || '',
        },
      };
    }

    const buffer = Buffer.from(input.base64Data, 'base64');
    let messageContent: any;

    if (input.mediaType === 'imageMessage') {
      messageContent = {
        image: buffer,
        caption: input.caption || undefined,
        mimetype: input.mimeType,
      };
    } else if (input.mediaType === 'videoMessage') {
      messageContent = {
        video: buffer,
        caption: input.caption || undefined,
        mimetype: input.mimeType,
      };
    } else if (input.mediaType === 'audioMessage') {
      messageContent = {
        audio: buffer,
        mimetype: input.mimeType,
        ptt: false,
      };
    } else {
      messageContent = {
        document: buffer,
        mimetype: input.mimeType,
        fileName: input.fileName,
        caption: input.caption || undefined,
      };
    }

    const sent = await socket.sendMessage(targetJid, messageContent, options);
    res.status(201).json({ success: true, data: { messageId: sent?.key.id } });
  } catch (error) {
    next(error);
  }
});

app.post('/sessions/:brandId/delete', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(5),
      messageId: z.string().min(1),
      isFromMe: z.boolean(),
    }).parse(req.body);

    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);

    await socket.sendMessage(targetJid, {
      delete: {
        remoteJid: targetJid,
        id: input.messageId,
        fromMe: input.isFromMe,
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/** Edit teks pesan yang kita kirim (WhatsApp hanya menerima dalam ±15 menit; penolakan menjadi galat ke API). */
app.post('/sessions/:brandId/edit', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(5),
      messageId: z.string().min(1),
      // Sama dengan EDIT_MAX_LENGTH di shared-types (gateway tidak bergantung pada paket itu).
      text: z.string().min(1).max(4000),
      // Pesan asli membalas pesan lain: kutipannya harus ikut di isi edit (lihat edit.ts).
      quote: z.object({ messageId: z.string().min(1).max(100), text: z.string().max(4000).default(''), fromMe: z.boolean() }).optional(),
    }).parse(req.body);

    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);
    const path = await editMessage(
      socket as unknown as EditSocket,
      { jid: targetJid, messageId: input.messageId, text: input.text, quote: input.quote },
      (error) => logger.warn({ err: error, brandId }, 'Edit dengan kutipan lewat relay gagal; memakai jalur standar'),
    );

    res.json({ success: true, data: { path } });
  } catch (error) {
    next(error);
  }
});

app.post('/sessions/:brandId/react', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(5),
      messageId: z.string().min(1),
      isFromMe: z.boolean(),
      participant: z.string().optional(),
      emoji: z.string().max(10).default(''),
    }).parse(req.body);

    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);

    await socket.sendMessage(targetJid, {
      react: {
        text: input.emoji,
        key: {
          remoteJid: targetJid,
          id: input.messageId,
          fromMe: input.isFromMe,
          ...(input.participant ? { participant: input.participant } : {}),
        },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.post('/sessions/:brandId/read', async (req, res, next) => {
  try {
    const brandId = brandIdSchema.parse(req.params.brandId);
    const input = z.object({
      jid: z.string().min(3),
      messageIds: z.array(z.string()).optional(),
    }).parse(req.body);

    const socket = sessions.get(brandId);
    if (!socket || statuses.get(brandId) !== 'connected') {
      res.status(409).json({ success: false, error: 'WhatsApp session is not connected' });
      return;
    }

    const targetJid = resolveTargetJid(brandId, input.jid);

    // 1. Send read receipts for individual messages to WhatsApp server (sender gets blue ticks)
    if (input.messageIds && input.messageIds.length > 0) {
      const keys = input.messageIds.map((id) => ({
        remoteJid: targetJid,
        id,
        fromMe: false,
      }));
      await socket.readMessages(keys).catch((err) => logger.warn({ err, targetJid }, 'Failed to readMessages'));
    }

    // 2. Mark chat as read in WhatsApp app state (clears unread badge on physical phone)
    await socket.chatModify({ markRead: true, lastMessages: [] }, targetJid).catch(() => null);

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.use((error:unknown,_req:express.Request,res:express.Response,_next:express.NextFunction)=>{logger.error(error);res.status(500).json({success:false,error:'WhatsApp gateway error'});});
// Satu gateway per folder sesi: dua instance dengan kredensial yang sama saling memutus sesi WhatsApp.
const instanceLock = acquireInstanceLock(sessionsRoot);
if (!instanceLock.acquired) {
  logger.fatal({ holderPid: instanceLock.holderPid }, `wa-gateway lain (PID ${instanceLock.holderPid}) sudah memakai folder sesi ini. Instance ini berhenti.`);
  process.exit(1);
}
process.on('exit', () => instanceLock.release());
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));

// Hanya didengar di mesin yang sama dengan API (bawaan 127.0.0.1); set WA_GATEWAY_HOST bila API di host lain.
const server = app.listen(env.WA_GATEWAY_PORT, env.WA_GATEWAY_HOST, () => {
  logger.info(`WA gateway ready on ${env.WA_GATEWAY_HOST}:${env.WA_GATEWAY_PORT}`);
  // Antrean dari proses sebelumnya dikirim dulu (urutan tetap), baru sesi WhatsApp dipulihkan.
  void outbox.init()
    .then(() => { if (outbox.size) logger.info({ pending: outbox.size }, 'Resuming queued API notifications'); })
    .catch((error) => logger.error(error, 'Failed to load notification queue'))
    .finally(() => void restoreSessions()
      .catch((error) => logger.error(error, 'Failed to restore WhatsApp sessions'))
      .finally(markSessionsRestored));
});
// Gagal mendapat port = jangan tetap hidup setengah jalan; keluar agar tidak ada sesi yatim.
server.on('error', (error) => {
  logger.fatal({ error }, `wa-gateway gagal membuka port ${env.WA_GATEWAY_PORT}`);
  process.exit(1);
});
