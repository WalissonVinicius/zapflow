import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, { DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { handleInboundMessage, recordOutgoingFromPhone } from './inbound.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(__dirname, '..', 'data', 'baileys-auth');

let sock = null;
let status = 'disconnected'; // 'disconnected' | 'connecting' | 'qr' | 'connected'
let qrDataUrl = null;
let connectedUser = null;
let lastError = null;
let reconnectTries = 0;
let manualStop = false;

// Ids das mensagens que o próprio ZapFlow enviou: elas voltam no messages.upsert como fromMe
// e não podem ser salvas de novo como "enviadas pelo celular".
const sentByZapFlow = new Set();
function rememberSent(result) {
  const id = result?.key?.id;
  if (!id) return;
  sentByZapFlow.add(id);
  if (sentByZapFlow.size > 1000) sentByZapFlow.delete(sentByZapFlow.values().next().value);
}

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
      if (type !== 'notify' && type !== 'append') return;
      for (const m of messages) {
        if (!m.message) continue;
        const remoteJid = m.key.remoteJid || '';
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') continue;

        // Resposta digitada no celular (ou no WhatsApp Web) pelo atendente: entra na conversa como "human".
        if (m.key.fromMe) {
          const outText = m.message.conversation || m.message.extendedTextMessage?.text || '';
          // Em conversa @lid o número do cliente não vem na chave (senderPn é o nosso); sem ele, não dá para achar o contato.
          if (!outText.trim() || sentByZapFlow.has(m.key.id) || remoteJid.endsWith('@lid')) continue;
          try {
            recordOutgoingFromPhone({ phone: remoteJid.replace(/[:@].+$/, ''), text: outText, waId: m.key.id });
          } catch (err) {
            console.error('[baileys] erro ao salvar mensagem enviada pelo celular:', err?.message || err);
          }
          continue;
        }
        if (type !== 'notify') continue;

        const body =
          m.message.conversation ||
          m.message.extendedTextMessage?.text ||
          m.message.imageMessage?.caption ||
          '';
        if (!body.trim()) continue;

        // Contas novas chegam como @lid: o número real vem em senderPn.
        const pnJid = remoteJid.endsWith('@lid') ? m.key.senderPn || remoteJid : remoteJid;
        const phone = pnJid.replace(/[:@].+$/, '');
        try {
          await handleInboundMessage({
            phone,
            name: m.pushName,
            text: body,
            waId: m.key.id,
            send: async (text) => {
              if (sock && status === 'connected') rememberSent(await sock.sendMessage(remoteJid, { text }));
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
    rememberSent(await sock.sendMessage(`${clean}@s.whatsapp.net`, { text }));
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
    const sent = await sock.sendMessage(`${clean}@s.whatsapp.net`, {
      audio: buf,
      mimetype: 'audio/mpeg',
      ptt: true,
    });
    rememberSent(sent);
    return { sentViaWhatsApp: true };
  } catch (err) {
    return { sentViaWhatsApp: false, reason: err.message };
  }
}
