const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");

const app = express();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const SECRET = process.env.SECRET || process.env.DATABASE_URL || "dev-secret";
const CATEGORIES = ["Accident", "Fighting", "Rioting", "Robbery", "Fire", "Other"];

app.use(express.json({ limit: "15mb" }));
app.use((req, res, next) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);
    res.status(500).json({ error: "Something went wrong on the server." });
  });

// ---- auth helpers ----
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(password, salt, 64).toString("hex");
}

function checkPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  const test = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, "hex"));
}

function makeToken(uid) {
  const body = Buffer.from(JSON.stringify({ uid, exp: Date.now() + 30 * 24 * 3600 * 1000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return body + "." + sig;
}

function readToken(token) {
  const [body, sig] = (token || "").split(".");
  if (!body || !sig) return null;
  const expected = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const data = JSON.parse(Buffer.from(body, "base64url").toString());
  return data.exp > Date.now() ? data.uid : null;
}

function auth(req, res, next) {
  const uid = readToken((req.headers.authorization || "").replace("Bearer ", ""));
  if (!uid) return res.status(401).json({ error: "Please log in again." });
  req.uid = uid;
  next();
}

// ---- database ----
async function setupDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(80) NOT NULL,
      email VARCHAR(160) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS incidents (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title VARCHAR(120) NOT NULL,
      description TEXT NOT NULL,
      category VARCHAR(20) NOT NULL,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS incident_images (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER NOT NULL REFERENCES incidents(id),
      mime VARCHAR(40) NOT NULL,
      data BYTEA NOT NULL
    );
  `);
}

let ready;
app.use("/api", (req, res, next) => {
  ready = ready || setupDb().catch((err) => { ready = null; throw err; });
  ready.then(() => next(), next);
});

// ---- routes ----
app.get("/", (req, res) => res.send("Incident Reporter API is running."));

app.post("/api/register", wrap(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "Enter your name and a valid email." });
  if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters." });
  try {
    const { rows } = await pool.query(
      "INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name",
      [name, email, hashPassword(password)]
    );
    res.json({ token: makeToken(rows[0].id), user: rows[0] });
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "That email is already registered." });
    throw err;
  }
}));

app.post("/api/login", wrap(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const { rows } = await pool.query("SELECT id, name, password_hash FROM users WHERE email = $1", [email]);
  if (!rows.length || !checkPassword(String(req.body.password || ""), rows[0].password_hash))
    return res.status(401).json({ error: "Wrong email or password." });
  res.json({ token: makeToken(rows[0].id), user: { id: rows[0].id, name: rows[0].name } });
}));

app.get("/api/incidents", auth, wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.category && CATEGORIES.includes(req.query.category)) {
    params.push(req.query.category);
    where.push(`i.category = $${params.length}`);
  }
  if (req.query.mine === "1") {
    params.push(req.uid);
    where.push(`i.user_id = $${params.length}`);
  }
  if (req.query.after) {
    params.push(Number(req.query.after) || 0);
    where.push(`i.id > $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT i.id, i.user_id, i.title, i.description, i.category, i.latitude, i.longitude, i.created_at,
            u.name AS reporter,
            COALESCE(array_agg(m.id ORDER BY m.id) FILTER (WHERE m.id IS NOT NULL), '{}') AS images
       FROM incidents i
       JOIN users u ON u.id = i.user_id
       LEFT JOIN incident_images m ON m.incident_id = i.id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      GROUP BY i.id, u.name
      ORDER BY i.id DESC
      LIMIT 100`,
    params
  );
  res.json(rows);
}));

app.post("/api/incidents", auth, wrap(async (req, res) => {
  const { title, description, category, latitude, longitude, images } = req.body || {};
  if (!String(title || "").trim() || !String(description || "").trim())
    return res.status(400).json({ error: "Add a title and a description." });
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: "Choose a category." });
  const lat = latitude === null || latitude === undefined ? null : Number(latitude);
  const lng = longitude === null || longitude === undefined ? null : Number(longitude);
  if ((lat !== null && !(lat >= -90 && lat <= 90)) || (lng !== null && !(lng >= -180 && lng <= 180)))
    return res.status(400).json({ error: "Invalid location." });
  const pics = Array.isArray(images) ? images.slice(0, 4) : [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inc = await client.query(
      `INSERT INTO incidents (user_id, title, description, category, latitude, longitude)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.uid, String(title).trim(), String(description).trim(), category, lat, lng]
    );
    for (const pic of pics) {
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(pic);
      if (!m) throw Object.assign(new Error("bad image"), { status: 400 });
      const raw = m[2].replace(/^data:[^,]*,/, ""); // some devices send the prefix twice
      await client.query("INSERT INTO incident_images (incident_id, mime, data) VALUES ($1, $2, $3)", [
        inc.rows[0].id, m[1], Buffer.from(raw, "base64")
      ]);
    }
    await client.query("COMMIT");
    res.json({ id: inc.rows[0].id });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status === 400) return res.status(400).json({ error: "One of the photos could not be read." });
    throw err;
  } finally {
    client.release();
  }
}));

app.get("/api/images/:id", wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT mime, data FROM incident_images WHERE id = $1", [Number(req.params.id)]);
  if (!rows.length) return res.sendStatus(404);
  res.set({ "Content-Type": rows[0].mime, "Cache-Control": "public, max-age=86400" });
  res.send(rows[0].data);
}));

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Running on port ${port}`));
}

module.exports = app;
