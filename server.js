import "dotenv/config";
import crypto from "crypto";
import express from "express";
import pg from "pg";

const { Pool } = pg;

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "15mb" }));
app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const MIN_WITHDRAWAL = 1000;
const DEPOSIT_RATE = 0.3;
const DOGE_ADDRESS = "DR1eoKdqGPyCCkvAaDp9mjGDRUbfFGZhad";

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_NAME = process.env.ADMIN_NAME || "Administrator";
const DEFAULT_ADMIN_ALERT_EMAIL = "Kristianp12598@gmail.com";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "false" ? false : { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
});

pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err);
});

const sessions = new Map();
const sseClients = new Set();

function parseCookies(req) {
  const header = req.headers.cookie || "";
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const idx = part.indexOf("=");
        return idx === -1 ? [part, ""] : [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
      })
  );
}

function setSessionCookie(res, token) {
  const isProd = process.env.NODE_ENV === "production" || Boolean(process.env.RENDER);
  res.setHeader(
    "Set-Cookie",
    `xs_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax${isProd ? "; Secure" : ""}`
  );
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "xs_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
}

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

let hasAmountCentsColumn = false;

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS access_tokens (
      id BIGSERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    ALTER TABLE access_tokens
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'access_tokens' AND column_name = 'user_id'
      ) THEN
        ALTER TABLE access_tokens ALTER COLUMN user_id DROP NOT NULL;
      END IF;
    END $$;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      user_id TEXT PRIMARY KEY,
      cash NUMERIC(14, 2) NOT NULL DEFAULT 50000,
      invested NUMERIC(14, 2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      person_name TEXT NOT NULL DEFAULT 'Client',
      kind TEXT NOT NULL,
      amount NUMERIC(14, 2) NOT NULL,
      amount_cents BIGINT NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'completed',
      payment_method TEXT,
      payout_method TEXT,
      payout_details JSONB,
      deposit_details JSONB,
      deposit_proof_image TEXT,
      dogecoin_address TEXT,
      deposit_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      deposit_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
      admin_email_sent BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    ALTER TABLE transactions
      ADD COLUMN IF NOT EXISTS person_name TEXT NOT NULL DEFAULT 'Client',
      ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'withdrawal',
      ADD COLUMN IF NOT EXISTS amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS amount_cents BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'completed',
      ADD COLUMN IF NOT EXISTS payment_method TEXT,
      ADD COLUMN IF NOT EXISTS payout_method TEXT,
      ADD COLUMN IF NOT EXISTS payout_details JSONB,
      ADD COLUMN IF NOT EXISTS deposit_details JSONB,
      ADD COLUMN IF NOT EXISTS deposit_proof_image TEXT,
      ADD COLUMN IF NOT EXISTS dogecoin_address TEXT,
      ADD COLUMN IF NOT EXISTS deposit_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS admin_email_sent BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'transactions' AND column_name = 'description'
      ) THEN
        ALTER TABLE transactions ALTER COLUMN description DROP NOT NULL;
        ALTER TABLE transactions ALTER COLUMN description SET DEFAULT '';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'transactions' AND column_name = 'amount_cents'
      ) THEN
        ALTER TABLE transactions ALTER COLUMN amount_cents DROP NOT NULL;
        ALTER TABLE transactions ALTER COLUMN amount_cents SET DEFAULT 0;
        UPDATE transactions
        SET amount_cents = ROUND(COALESCE(amount, 0) * 100)::BIGINT
        WHERE amount_cents IS NULL;
      END IF;

      IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_name = 'transactions' AND column_name = 'person'
      ) THEN
        UPDATE transactions
        SET person_name = COALESCE(NULLIF(person_name, 'Client'), person, 'Client')
        WHERE person IS NOT NULL;
      END IF;
    END $$;
  `);

  const colCheck = await pool.query(`
    SELECT 1
    FROM information_schema.columns
    WHERE table_name = 'transactions' AND column_name = 'amount_cents'
    LIMIT 1
  `);
  hasAmountCentsColumn = colCheck.rowCount > 0;
}

async function getOrCreateAccount(userId) {
  await pool.query(
    `INSERT INTO accounts (user_id, cash, invested)
     VALUES ($1, 50000, 0)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
  const res = await pool.query(`SELECT cash, invested FROM accounts WHERE user_id = $1`, [userId]);
  const cash = Number(res.rows[0]?.cash ?? 50000);
  const invested = Number(res.rows[0]?.invested ?? 0);
  return {
    total: Number((cash + invested).toFixed(2)),
    cash: Number(cash.toFixed(2)),
    invested: Number(invested.toFixed(2)),
    holdings: [],
  };
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const sid = cookies.xs_session;
  if (!sid) return null;
  return sessions.get(sid) || null;
}

function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: "Authentication required." });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin access required." });
  next();
}

function sendSseEvent(client, eventName, payload) {
  try {
    if (eventName) client.res.write(`event: ${eventName}\n`);
    client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch {
    sseClients.delete(client);
  }
}

function broadcastTransaction(tx) {
  for (const client of sseClients) {
    if (tx.status !== "pending") {
      const publicTx = { ...tx, depositProofImage: null, hasDepositProof: Boolean(tx.depositProofImage) };
      sendSseEvent(client, null, publicTx);
    }
    if (tx.kind === "withdrawal" && tx.status === "pending" && client.role === "admin") {
      sendSseEvent(client, "admin-withdrawal", tx);
    }
  }
}

function normalizeDetailsObject(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return { manualInput: trimmed };
    }
  }
  if (typeof value === "object" && Object.keys(value).length === 0) return null;
  return value;
}

function safeJsonString(value) {
  const normalized = normalizeDetailsObject(value);
  if (normalized === null || normalized === undefined) return null;
  try {
    return JSON.stringify(normalized);
  } catch {
    return null;
  }
}

function formatDetailsForEmail(details) {
  const obj = normalizeDetailsObject(details);
  if (!obj) return "None provided";
  if (typeof obj !== "object") return String(obj);
  const lines = Object.entries(obj)
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
    .map(([k, v]) => `  - ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
  return lines.length ? lines.join("\n") : "None provided";
}

function extractImageAttachment(imageData, txId) {
  if (typeof imageData !== "string") return null;
  const trimmed = imageData.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, "");
  if (!b64 || b64.length > 14_000_000) return null;
  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  return { filename: `security-deposit-proof-${txId}.${ext}`, content: b64, mime };
}

function pickUploadedImage(body) {
  const candidates = [
    body?.giftCardImage,
    body?.depositImage,
    body?.receiptImage,
    body?.proofImage,
    body?.image,
    body?.depositDetails?.image,
    body?.depositDetails?.giftCardImage,
    body?.depositDetails?.photo,
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim().startsWith("data:image/")) {
      return item.trim();
    }
  }
  return null;
}

async function sendAdminWithdrawalEmail(tx, userEmail = null, uploadedImage = null) {
  const to = (process.env.ADMIN_ALERT_EMAIL || DEFAULT_ADMIN_ALERT_EMAIL).trim();
  if (!to) {
    return { sent: false, reason: "ADMIN_ALERT_EMAIL not configured" };
  }

  const subject = `[XSHARES] Pending Withdrawal Alert — $${Number(tx.amount).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  const attachment = extractImageAttachment(uploadedImage, tx.id);

  const textBody = [
    "A user has submitted a pending withdrawal on XSHARES.",
    "",
    `Transaction ID: ${tx.id}`,
    `User: ${tx.person} (${tx.userId})${userEmail ? ` <${userEmail}>` : ""}`,
    `Withdrawal Amount: $${Number(tx.amount).toFixed(2)}`,
    `Status: ${tx.status}`,
    `Created At: ${tx.createdAt}`,
    "",
    "--- PAYOUT / WITHDRAWAL METHOD ---",
    `Preferred Withdrawal Method: ${tx.payoutMethod || "N/A"}`,
    formatDetailsForEmail(tx.payoutDetails),
    "",
    "--- SECURITY DEPOSIT (30%) ---",
    `Deposit Amount (30%): $${Number(tx.depositAmount || 0).toFixed(2)}`,
    `Preferred Payment Method for Security Deposit: ${tx.paymentMethod || "N/A"}`,
    `Manual Deposit Details:\n${formatDetailsForEmail(tx.depositDetails)}`,
    `Dedicated Dogecoin Address: ${tx.dogecoinAddress || "N/A"}`,
    `Uploaded Photo Proof: ${
      attachment
        ? `Attached (${attachment.filename})`
        : uploadedImage
          ? "Provided, but invalid or too large to attach"
          : "No photo uploaded"
    }`,
    `Admin Panel Proof URL: /api/admin/withdrawals/${tx.id}/proof`,
  ].join("\n");

  if (process.env.RESEND_API_KEY && process.env.EMAIL_FROM) {
    const payload = { from: process.env.EMAIL_FROM, to: [to], subject, text: textBody };
    if (attachment) {
      payload.attachments = [{ filename: attachment.filename, content: attachment.content }];
    }
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Resend error (${resp.status}): ${errText}`);
    }
    return { sent: true, provider: "resend", to, attachedImage: Boolean(attachment) };
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const nodemailer = await import("nodemailer");
    const transporter = nodemailer.default.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    const mailOpts = {
      from: process.env.EMAIL_FROM || process.env.SMTP_USER,
      to,
      subject,
      text: textBody,
    };
    if (attachment) {
      mailOpts.attachments = [
        { filename: attachment.filename, content: attachment.content, encoding: "base64" },
      ];
    }
    await transporter.sendMail(mailOpts);
    return { sent: true, provider: "smtp", to, attachedImage: Boolean(attachment) };
  }

  return { sent: false, reason: "No email provider configured" };
}

function mapRowToTx(row, { includeProofImage = false } = {}) {
  const proofImage = row.deposit_proof_image || null;
  return {
    id: String(row.id),
    userId: row.user_id,
    person: row.person_name || "Client",
    kind: row.kind,
    amount: Number(row.amount),
    description: row.description || "",
    status: row.status || "completed",
    paymentMethod: row.payment_method || null,
    payoutMethod: row.payout_method || null,
    payoutDetails: row.payout_details || null,
    depositDetails: row.deposit_details || null,
    hasDepositProof: Boolean(proofImage),
    depositProofImage: includeProofImage ? proofImage : null,
    proofUrl: proofImage ? `/api/admin/withdrawals/${row.id}/proof` : null,
    dogecoinAddress: row.dogecoin_address || null,
    depositConfirmed: Boolean(row.deposit_confirmed),
    depositAmount: Number(row.deposit_amount || 0),
    adminEmailSent: Boolean(row.admin_email_sent),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}

app.post("/api/login", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!email || !password) return res.status(400).json({ error: "Email and password are required." });
    if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
      return res.status(500).json({ error: "Admin credentials are not configured." });
    }

    const emailMatch = email === ADMIN_EMAIL;
    const passBuf = Buffer.from(password);
    const expectedBuf = Buffer.from(ADMIN_PASSWORD);
    const passwordMatch =
      passBuf.length === expectedBuf.length && crypto.timingSafeEqual(passBuf, expectedBuf);
    if (!emailMatch || !passwordMatch) {
      return res.status(401).json({ error: "Invalid admin email or password." });
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const user = { id: "admin", name: ADMIN_NAME, email: ADMIN_EMAIL, role: "admin" };
    sessions.set(sessionToken, user);
    setSessionCookie(res, sessionToken);
    const account = await getOrCreateAccount(user.id);
    return res.json({ user, account });
  } catch (err) {
    console.error("POST /api/login error:", err);
    return res.status(500).json({ error: "Sign-in failed." });
  }
});

app.post("/api/auth/token-login", async (req, res) => {
  try {
    const rawToken = String(req.body?.token || "").trim();
    if (!rawToken) return res.status(400).json({ error: "Access token is required." });

    const result = await pool.query(
      `SELECT id, display_name, is_active, expires_at FROM access_tokens WHERE token_hash = $1 LIMIT 1`,
      [hashToken(rawToken)]
    );
    const row = result.rows[0];
    if (!row || !row.is_active) return res.status(401).json({ error: "Invalid or revoked access token." });
    if (row.expires_at && new Date(row.expires_at) <= new Date()) {
      return res.status(401).json({ error: "Access token has expired." });
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const user = { id: `token-${row.id}`, name: row.display_name, email: null, role: "user" };
    sessions.set(sessionToken, user);
    setSessionCookie(res, sessionToken);
    const account = await getOrCreateAccount(user.id);
    return res.json({ user, account });
  } catch (err) {
    console.error("POST /api/auth/token-login error:", err);
    return res.status(500).json({ error: "Token sign-in failed." });
  }
});

app.get("/api/me", requireAuth, async (req, res) => {
  try {
    const account = await getOrCreateAccount(req.user.id);
    return res.json({ user: req.user, account });
  } catch (err) {
    console.error("GET /api/me error:", err);
    return res.status(500).json({ error: "Failed to load account." });
  }
});

app.post("/api/logout", (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.xs_session) sessions.delete(cookies.xs_session);
  clearSessionCookie(res);
  return res.json({ ok: true });
});

app.get("/api/admin/tokens", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, display_name, is_active, expires_at, created_at FROM access_tokens ORDER BY id DESC`
    );
    return res.json({ tokens: result.rows });
  } catch {
    return res.status(500).json({ error: "Failed to load tokens." });
  }
});

app.post("/api/admin/tokens", requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const expiresInDays = Math.min(3650, Math.max(1, Number(req.body?.expiresInDays || 30)));
    if (!name) return res.status(400).json({ error: "Display name is required." });

    const rawToken = `xs_${crypto.randomBytes(24).toString("hex")}`;
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString();
    await pool.query(
      `INSERT INTO access_tokens (token_hash, display_name, is_active, expires_at) VALUES ($1, $2, TRUE, $3)`,
      [hashToken(rawToken), name, expiresAt]
    );
    return res.status(201).json({ displayName: name, token: rawToken, expiresAt });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Failed to issue token." });
  }
});

app.post("/api/admin/tokens/:id/revoke", requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid token ID." });
    await pool.query(`UPDATE access_tokens SET is_active = FALSE WHERE id = $1`, [id]);
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: "Failed to revoke token." });
  }
});

app.post("/api/investments", requireAuth, async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid investment amount." });
    }

    const account = await getOrCreateAccount(req.user.id);
    if (account.cash < amount) {
      return res.status(400).json({ error: "Insufficient available cash balance." });
    }

    await pool.query(
      `UPDATE accounts SET cash = cash - $1, invested = invested + $1, updated_at = NOW() WHERE user_id = $2`,
      [amount, req.user.id]
    );
    const amountCents = Math.round(amount * 100);
    const insertResult = hasAmountCentsColumn
      ? await pool.query(
          `INSERT INTO transactions (user_id, person_name, kind, amount, amount_cents, description, status)
           VALUES ($1, $2, 'investment', $3, $4, 'Portfolio investment', 'completed')
           RETURNING *`,
          [req.user.id, req.user.name, amount, amountCents]
        )
      : await pool.query(
          `INSERT INTO transactions (user_id, person_name, kind, amount, description, status)
           VALUES ($1, $2, 'investment', $3, 'Portfolio investment', 'completed')
           RETURNING *`,
          [req.user.id, req.user.name, amount]
        );
    const tx = mapRowToTx(insertResult.rows[0]);
    broadcastTransaction(tx);
    return res.status(201).json({ transaction: tx });
  } catch {
    return res.status(500).json({ error: "Failed to record investment." });
  }
});

app.get("/api/transactions/mine", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [req.user.id]
    );
    return res.json({ transactions: result.rows.map((r) => mapRowToTx(r, { includeProofImage: false })) });
  } catch {
    return res.status(500).json({ error: "Failed to load transaction history." });
  }
});

app.get("/api/transactions/stream", requireAuth, async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const client = { res, role: req.user.role, userId: req.user.id };
  sseClients.add(client);

  try {
    const historyResult = await pool.query(
      `SELECT * FROM transactions WHERE status <> 'pending' ORDER BY created_at DESC LIMIT 25`
    );
    sendSseEvent(
      client,
      "history",
      historyResult.rows.map((r) => mapRowToTx(r, { includeProofImage: false }))
    );

    if (req.user.role === "admin") {
      const pendingResult = await pool.query(
        `SELECT * FROM transactions WHERE kind = 'withdrawal' AND status = 'pending' ORDER BY created_at DESC LIMIT 50`
      );
      for (const row of pendingResult.rows) {
        sendSseEvent(client, "admin-withdrawal", mapRowToTx(row, { includeProofImage: true }));
      }
    }
  } catch (err) {
    console.error("SSE history error:", err);
  }

  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(client);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(client);
  });
});

app.post("/api/transactions", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const body = req.body || {};
    const {
      kind = "withdrawal",
      amount,
      status = "pending",
      depositConfirmed = false,
      paymentMethod = null,
      payoutMethod = null,
      payoutDetails = null,
      depositDetails = null,
      dogecoinAddress = null,
    } = body;

    const uploadedImage = pickUploadedImage(body);

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: "Invalid transaction amount." });
    }
    if (kind !== "withdrawal") {
      return res.status(400).json({ error: "Unsupported transaction kind." });
    }
    if (numericAmount < MIN_WITHDRAWAL) {
      return res.status(400).json({ error: `Minimum withdrawal amount is $${MIN_WITHDRAWAL.toLocaleString()}.00.` });
    }

    const normalizedStatus = String(status).toLowerCase() === "pending" ? "pending" : "completed";
    const normalizedMethod = paymentMethod ? String(paymentMethod).trim() : null;
    const normalizedPayout = payoutMethod ? String(payoutMethod).trim() : null;
    const normalizedDogeAddress =
      normalizedMethod === "Dogecoin" ? String(dogecoinAddress || DOGE_ADDRESS).trim() : null;
    const depositAmount = Number((numericAmount * DEPOSIT_RATE).toFixed(2));
    const amountCents = Math.round(numericAmount * 100);
    const description = `Withdrawal via ${normalizedPayout || "portal"} (30% deposit: $${depositAmount.toFixed(2)})`;

    const payoutJson = safeJsonString(payoutDetails);
    const depositJson = safeJsonString(depositDetails);

    await client.query("BEGIN");
    await client.query(
      `INSERT INTO accounts (user_id, cash, invested) VALUES ($1, 50000, 0) ON CONFLICT (user_id) DO NOTHING`,
      [req.user.id]
    );
    const accRes = await client.query(`SELECT cash FROM accounts WHERE user_id = $1 FOR UPDATE`, [req.user.id]);
    const currentCash = Number(accRes.rows[0]?.cash ?? 0);
    if (currentCash < numericAmount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient available cash balance for withdrawal." });
    }

    await client.query(
      `UPDATE accounts SET cash = cash - $1, updated_at = NOW() WHERE user_id = $2`,
      [numericAmount, req.user.id]
    );

    const insertResult = hasAmountCentsColumn
      ? await client.query(
          `INSERT INTO transactions (
             user_id, person_name, kind, amount, amount_cents, description, status,
             payment_method, payout_method, payout_details, deposit_details, deposit_proof_image,
             dogecoin_address, deposit_confirmed, deposit_amount, admin_email_sent
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, FALSE)
           RETURNING *`,
          [
            req.user.id,
            req.user.name || "Client",
            kind,
            numericAmount,
            amountCents,
            description,
            normalizedStatus,
            normalizedMethod,
            normalizedPayout,
            payoutJson,
            depositJson,
            uploadedImage,
            normalizedDogeAddress,
            Boolean(depositConfirmed),
            depositAmount,
          ]
        )
      : await client.query(
          `INSERT INTO transactions (
             user_id, person_name, kind, amount, description, status,
             payment_method, payout_method, payout_details, deposit_details, deposit_proof_image,
             dogecoin_address, deposit_confirmed, deposit_amount, admin_email_sent
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, FALSE)
           RETURNING *`,
          [
            req.user.id,
            req.user.name || "Client",
            kind,
            numericAmount,
            description,
            normalizedStatus,
            normalizedMethod,
            normalizedPayout,
            payoutJson,
            depositJson,
            uploadedImage,
            normalizedDogeAddress,
            Boolean(depositConfirmed),
            depositAmount,
          ]
        );
    await client.query("COMMIT");

    const tx = mapRowToTx(insertResult.rows[0], { includeProofImage: true });
    let emailStatus = { sent: false, reason: "Not a pending withdrawal" };

    if (normalizedStatus === "pending") {
      try {
        emailStatus = await sendAdminWithdrawalEmail(tx, req.user.email, uploadedImage);
        if (emailStatus.sent) {
          await pool.query(`UPDATE transactions SET admin_email_sent = TRUE WHERE id = $1`, [tx.id]).catch(() => {});
          tx.adminEmailSent = true;
        }
      } catch (err) {
        console.error("Failed to send admin withdrawal email:", err);
        emailStatus = { sent: false, reason: err?.message || "Email send failed" };
      }
    }

    broadcastTransaction(tx);
    const account = await getOrCreateAccount(req.user.id);
    const safeTx = req.user.role === "admin" ? tx : { ...tx, depositProofImage: null };
    return res.status(201).json({ transaction: safeTx, account, emailStatus });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("POST /api/transactions error:", err);
    return res.status(500).json({
      error: err?.message || "Failed to record transaction.",
      code: err?.code || null,
    });
  } finally {
    client.release();
  }
});

app.use((err, _req, res, next) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Uploaded image is too large. Please choose a smaller photo." });
  }
  next(err);
});

app.get("/api/admin/withdrawals", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM transactions WHERE kind = 'withdrawal' ORDER BY created_at DESC LIMIT 100`
    );
    return res.json({
      withdrawals: result.rows.map((r) => mapRowToTx(r, { includeProofImage: true })),
    });
  } catch {
    return res.status(500).json({ error: "Failed to load withdrawals." });
  }
});

app.get("/api/admin/withdrawals/pending", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM transactions WHERE kind = 'withdrawal' AND status = 'pending' ORDER BY created_at DESC`
    );
    return res.json({
      withdrawals: result.rows.map((r) => mapRowToTx(r, { includeProofImage: true })),
    });
  } catch {
    return res.status(500).json({ error: "Failed to load pending withdrawals." });
  }
});

app.get("/api/admin/withdrawals/:id/proof", requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid transaction ID." });
    const result = await pool.query(
      `SELECT deposit_proof_image FROM transactions WHERE id = $1 AND kind = 'withdrawal' LIMIT 1`,
      [id]
    );
    const dataUrl = result.rows[0]?.deposit_proof_image;
    if (!dataUrl || typeof dataUrl !== "string") {
      return res.status(404).json({ error: "No uploaded proof image found for this withdrawal." });
    }
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) return res.status(400).json({ error: "Stored proof image format is invalid." });

    const mime = match[1].toLowerCase();
    const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    res.setHeader("Content-Type", mime);
    res.setHeader("Cache-Control", "no-store");
    return res.send(buf);
  } catch (err) {
    console.error("GET /api/admin/withdrawals/:id/proof error:", err);
    return res.status(500).json({ error: "Failed to load proof image." });
  }
});

app.post("/api/admin/withdrawals/:id/approve", requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid transaction ID." });
    const result = await pool.query(
      `UPDATE transactions SET status = 'completed' WHERE id = $1 AND kind = 'withdrawal' RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "Withdrawal not found." });
    const tx = mapRowToTx(result.rows[0], { includeProofImage: true });
    broadcastTransaction(tx);
    return res.json({ transaction: tx });
  } catch (err) {
    console.error("POST /api/admin/withdrawals/:id/approve error:", err);
    return res.status(500).json({ error: "Failed to approve withdrawal." });
  }
});

process.on("unhandledRejection", (reason) => console.error("Unhandled Rejection:", reason));

ensureSchema()
  .then(() => app.listen(PORT, () => console.log(`XSHARES server listening on port ${PORT}`)))
  .catch((err) => {
    console.error("Failed to initialize database schema:", err);
    process.exit(1);
  });
