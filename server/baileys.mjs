import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion, downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { handleInboundMessage } from './inbound.mjs';
import { transcribeAudio } from './transcribe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, '..', 'data', 'baileys-auth');
const MEDIA_DIR = path.resolve(__dirname, '..', 'data', 'media'); // servido em /api/media

const EXT = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

/**
 * Áudio, imagem e documento recebidos: salva o arquivo e devolve o texto e o meta da mensagem.
 * Áudio é transcrito se houver provedor em Conexões → Transcrição. Devolve null se não for mídia.
 */
async function readIncomingMedia(m) {
  const msg = m.message;
  const doc = msg.documentMessage || msg.documentWithCaptionMessage?.message?.documentMessage;
  const kind = msg.audioMessage ? 'audio' : msg.imageMessage ? 'image' : doc ? 'document' : null;
  if (!kind) return null;
  const part = msg.audioMessage || msg.imageMessage || doc;
  const mimetype = String(part.mimetype || '');
  const buffer = await downloadMediaMessage(m, 'buffer', {});
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const file = `wa_${String(m.key.id).replace(/[^\w-]/g, '')}.${EXT[mimetype.split(';')[0]] || 'bin'}`;
  fs.writeFileSync(path.join(MEDIA_DIR, file), buffer);
  const url = `/api/media/${file}`;
  const caption = String(part.caption || '').trim();

  if (kind === 'audio') {
    let transcription = null;
    try {
      transcription = await transcribeAudio(buffer, mimetype);
    } catch (err) {
      console.error('[baileys] falha ao transcrever áudio:', err?.message || err);
    }
    return { text: transcription || '🎤 Áudio recebido (sem transcrição)', hasText: Boolean(transcription), meta: { audioUrl: url, transcription } };
  }
  if (kind === 'image') return { text: caption || '📷 Imagem recebida', hasText: Boolean(caption), meta: { imageUrl: url, caption } };
  return { text: caption || `📄 ${part.fileName || 'Documento recebido'}`, hasText: Boolean(caption), meta: { fileUrl: url, fileName: part.fileName || '' } };
}

let sock = null;
let status = 'disconnected'; // 'disconnected' | 'connecting' | 'qr' | 'connected'
let qrDataUrl = null;
let connectedUser = null;
let lastError = null;
let reconnectTries = 0;
let manualStop = false;

export function getWhatsAppStatus() {
  return {
    status,
    qrDataUrl,
    connectedUser,
    lastError,
  };
}

export async function connectWhatsApp() {
  if (status === 'connecting' || status === 'connected') {
    return getWhatsAppStatus();
  }
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  manualStop = false;
  status = 'connecting';
  qrDataUrl = null;
  lastError = null;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: ['ZapFlow OS', 'Chrome', '1.0.0'],
      syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        status = 'qr';
        try {
          qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        } catch (err) {
          lastError = err.message;
        }
      }
      if (connection === 'open') {
        status = 'connected';
        reconnectTries = 0;
        qrDataUrl = null;
        lastError = null;
        connectedUser = {
          id: sock?.user?.id || '',
          name: sock?.user?.name || 'WhatsApp Conectado',
        };
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = code !== DisconnectReason.loggedOut;
        status = 'disconnected';
        qrDataUrl = null;
        connectedUser = null;
        sock = null;
        if (code === DisconnectReason.loggedOut) {
          lastError = 'Sessão desconectada no celular. Clique em Conectar para gerar novo QR.';
        } else if (shouldReconnect && !manualStop) {
          // 515 (restartRequired) é normal logo depois de ler o QR: reconecta sozinho.
          lastError = code === DisconnectReason.restartRequired ? null : `Conexão interrompida (código ${code || 'desconhecido'}). Reconectando…`;
          reconnectTries += 1;
          const wait = Math.min(30_000, 1000 * 2 ** Math.min(reconnectTries, 5));
          setTimeout(() => connectWhatsApp().catch(() => {}), code === DisconnectReason.restartRequired ? 500 : wait);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        if (!m.message || m.key.fromMe) continue;
        const remoteJid = m.key.remoteJid || '';
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

        let body = m.message.conversation || m.message.extendedTextMessage?.text || '';
        let meta = {};
        let skipAutomation = false;
        if (!body.trim()) {
          // Antes, áudio, imagem sem legenda e documento eram descartados sem deixar rastro.
          let media = null;
          try {
            media = await readIncomingMedia(m);
          } catch (err) {
            console.error('[baileys] falha ao baixar mídia recebida:', err?.message || err);
            media = { text: '📎 Mídia recebida (não foi possível baixar)', hasText: false, meta: {} };
          }
          if (!media) continue;
          body = media.text;
          meta = media.meta;
          skipAutomation = !media.hasText; // sem texto não há o que a IA/regras responderem: fica para o atendente
        }

        // Contas novas chegam como @lid: o número real vem em senderPn.
        const pnJid = remoteJid.endsWith('@lid') ? m.key.senderPn || remoteJid : remoteJid;
        const phone = pnJid.replace(/[:@].+$/, '');
        try {
          await handleInboundMessage({
            phone,
            name: m.pushName,
            text: body,
            waId: m.key.id,
            meta,
            skipAutomation,
            send: async (text) => {
              if (sock && status === 'connected') await sock.sendMessage(remoteJid, { text });
            },
          });
        } catch (err) {
          console.error('[baileys] erro ao processar mensagem:', err?.message || err);
        }
      }
    });
  } catch (err) {
    status = 'disconnected';
    lastError = err.message;
  }

  return getWhatsAppStatus();
}

export async function disconnectWhatsApp(wipeSession = false) {
  manualStop = true;
  try {
    if (sock) {
      await sock.logout().catch(() => {});
      sock.end(undefined);
    }
  } catch {}
  sock = null;
  status = 'disconnected';
  qrDataUrl = null;
  connectedUser = null;
  if (wipeSession && fs.existsSync(AUTH_DIR)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }
  return getWhatsAppStatus();
}

export async function sendWhatsAppText(phone, text) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!sock || status !== 'connected') {
    return { sentViaWhatsApp: false, reason: 'WhatsApp não conectado (salvo na inbox local).' };
  }
  try {
    await sock.sendMessage(`${clean}@s.whatsapp.net`, { text });
    return { sentViaWhatsApp: true };
  } catch (err) {
    return { sentViaWhatsApp: false, reason: err.message };
  }
}

export async function sendWhatsAppAudio(phone, filePath) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!sock || status !== 'connected') {
    return { sentViaWhatsApp: false, reason: 'WhatsApp não conectado (áudio salvo na conversa local).' };
  }
  try {
    const buf = fs.readFileSync(filePath);
    await sock.sendMessage(`${clean}@s.whatsapp.net`, {
      audio: buf,
      mimetype: 'audio/mpeg',
      ptt: true,
    });
    return { sentViaWhatsApp: true };
  } catch (err) {
    return { sentViaWhatsApp: false, reason: err.message };
  }
}
