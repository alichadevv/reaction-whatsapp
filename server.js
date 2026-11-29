import express from "express";
import cors from "cors";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";

const app = express();
const AUTH_ROOT = path.join(os.tmpdir(), "wa-sessions");
fs.mkdirSync(AUTH_ROOT, { recursive: true });

app.use(cors());
app.use(express.json({ limit: "256kb" }));

const logger = pino({ level: "silent" });
const sessionsById = new Map();
const sessionsByApiKey = new Map();

function createRateLimiter({ windowMs = 60_000, max = 10 }) {
  const hits = new Map();
  return (req, res, next) => {
    const ip =
      req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
      req.ip ||
      req.socket?.remoteAddress ||
      "unknown";
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((ts) => now - ts < windowMs);
    if (list.length >= max) {
      return res.status(429).json({
        ok: false,
        message: "Terlalu banyak permintaan. Coba lagi dalam beberapa saat.",
      });
    }
    list.push(now);
    hits.set(ip, list);
    next();
  };
}

const apiLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

function generateId(prefix = "sess") {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function generateApiKey() {
  return `war_${crypto.randomBytes(24).toString("hex")}`;
}

function cleanupSession(sessionId, removeFiles = true) {
  const sess = sessionsById.get(sessionId);
  if (!sess) return;
  try {
    sess.sock?.end?.(undefined);
  } catch {}
  sessionsById.delete(sessionId);
  sessionsByApiKey.delete(sess.apiKey);

  if (removeFiles) {
    fs.rmSync(path.join(AUTH_ROOT, sessionId), { recursive: true, force: true });
  }
}

async function createWhatsAppSession({ sessionId, phoneNumber = null, onQr = null }) {
  const authDir = path.join(AUTH_ROOT, sessionId);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    printQRInTerminal: false,
    browser: ["WA Reaction Console", "Chrome", "120.0.0"],
  });

  const record = sessionsById.get(sessionId);
  if (record) record.sock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const current = sessionsById.get(sessionId);
    if (!current) return;

    if (qr && typeof onQr === "function") {
      try {
        const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        current.qrDataUrl = dataUrl;
        onQr(dataUrl);
      } catch (err) {
        onQr(null, err);
      }
    }

    if (connection === "open") {
      current.status = "connected";
      current.expiresAt = null;
    } else if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        cleanupSession(sessionId, true);
      } else {
        current.status = "disconnected";
      }
    }
  });

  let pairingCode = null;
  if (phoneNumber && !sock.authState.creds.registered) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const rawCode = await sock.requestPairingCode(phoneNumber);
    pairingCode = rawCode?.match(/.{1,4}/g)?.join("-") || rawCode;
  }

  return { sock, pairingCode };
}

function parseChannelLink(link) {
  let url;
  try {
    url = new URL(String(link).trim());
  } catch {
    return null;
  }

  const hostOk =
    url.hostname === "whatsapp.com" ||
    url.hostname === "www.whatsapp.com" ||
    url.hostname.endsWith(".whatsapp.com");
  if (!hostOk) return null;

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "channel" || !parts[1] || !parts[2]) return null;
  if (!/^\d+$/.test(parts[2])) return null;

  const newsletterJid = parts[1].endsWith("@newsletter")
    ? parts[1]
    : `${parts[1]}@newsletter`;

  return { newsletterJid, messageId: parts[2] };
}

app.post("/pair", apiLimiter, async (req, res) => {
  try {
    const phoneNumber = String(req.body?.phoneNumber || "").trim();
    if (!/^[1-9][0-9]{7,14}$/.test(phoneNumber)) {
      return res.status(400).json({
        ok: false,
        message: "Nomor HP tidak valid. Gunakan format internasional tanpa + atau spasi.",
      });
    }

    const sessionId = generateId("pair");
    const apiKey = generateApiKey();
    const record = {
      sessionId,
      apiKey,
      phoneNumber,
      sock: null,
      status: "pairing",
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
      qrDataUrl: null,
    };

    sessionsById.set(sessionId, record);
    sessionsByApiKey.set(apiKey, record);

    const { pairingCode } = await createWhatsAppSession({ sessionId, phoneNumber });
    if (!pairingCode) {
      cleanupSession(sessionId, true);
      return res.status(500).json({ ok: false, message: "Gagal membuat pairing code." });
    }

    return res.json({
      ok: true,
      sessionId,
      apiKey,
      pairingCode,
      message: "Sesi dibuat. Masukkan pairing code di WhatsApp dalam 2 menit.",
    });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err?.message || "Error saat pairing." });
  }
});

app.post("/qr", apiLimiter, async (req, res) => {
  try {
    const sessionId = generateId("qr");
    const apiKey = generateApiKey();
    const record = {
      sessionId,
      apiKey,
      phoneNumber: null,
      sock: null,
      status: "qr_pending",
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
      qrDataUrl: null,
    };

    sessionsById.set(sessionId, record);
    sessionsByApiKey.set(apiKey, record);

    const qrUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timeout menunggu QR.")), 20_000);
      createWhatsAppSession({
        sessionId,
        onQr: (dataUrl, qrErr) => {
          clearTimeout(timeout);
          if (qrErr || !dataUrl) reject(qrErr || new Error("Gagal membuat QR."));
          else resolve(dataUrl);
        },
      }).catch((err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    return res.json({
      ok: true,
      sessionId,
      apiKey,
      qrUrl,
      message: "QR dibuat. Scan menggunakan WhatsApp dalam 2 menit.",
    });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err?.message || "Error saat membuat QR." });
  }
});

app.post("/react", apiLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization || "";
    const apiKey = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!apiKey) {
      return res.status(401).json({ ok: false, message: "API Key wajib disertakan." });
    }

    const session = sessionsByApiKey.get(apiKey);
    if (!session) {
      return res.status(401).json({ ok: false, message: "API Key tidak valid atau sesi habis." });
    }

    if (session.status !== "connected" || !session.sock) {
      return res.status(409).json({
        ok: false,
        message: "Sesi WhatsApp belum tertaut/aktif.",
      });
    }

    const link = String(req.body?.link || "").trim();
    const emojiRaw = String(req.body?.emoji || "").trim();
    if (!link || !emojiRaw) {
      return res.status(400).json({ ok: false, message: "Field 'link' dan 'emoji' wajib diisi." });
    }

    const parsed = parseChannelLink(link);
    if (!parsed) {
      return res.status(400).json({
        ok: false,
        message: "Format link channel tidak valid. Contoh: https://whatsapp.com/channel/xxxx/123",
      });
    }

    const emojis = emojiRaw.split(",").map((e) => e.trim()).filter(Boolean);
    if (emojis.length === 0) {
      return res.status(400).json({ ok: false, message: "Minimal satu emoji valid diperlukan." });
    }

    for (const emoji of emojis) {
      await session.sock.sendMessage(parsed.newsletterJid, {
        react: {
          text: emoji,
          key: {
            remoteJid: parsed.newsletterJid,
            id: parsed.messageId,
            fromMe: false,
          },
        },
      });
    }

    return res.json({
      ok: true,
      message: `Reaction (${emojis.join(", ")}) berhasil dikirim ke pesan #${parsed.messageId}.`,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err?.message || "Gagal mengirim reaction." });
  }
});

app.get("/session/:sessionId", (req, res) => {
  const sess = sessionsById.get(req.params.sessionId);
  if (!sess) {
    return res.status(404).json({ ok: false, message: "Sesi tidak ditemukan." });
  }
  return res.json({ ok: true, sessionId: sess.sessionId, status: sess.status });
});

export default app;
