const express = require("express");
const path = require("path");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "8mb" }));
app.use("/api/orders", rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, "public")));

let schemaPromise;
async function db() {
  if (!pool) { const e = new Error("Database is not configured"); e.status = 503; throw e; }
  if (!schemaPromise) {
    schemaPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id BIGSERIAL PRIMARY KEY, title_ar VARCHAR(140) NOT NULL, title_en VARCHAR(140) NOT NULL,
        category VARCHAR(20) NOT NULL CHECK (category IN ('men','women','unisex')),
        description_ar TEXT DEFAULT '', description_en TEXT DEFAULT '',
        price NUMERIC(10,2) NOT NULL CHECK (price >= 0), image_url TEXT DEFAULT '',
        active BOOLEAN NOT NULL DEFAULT true, stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS orders (
        id BIGSERIAL PRIMARY KEY, customer_name VARCHAR(120) NOT NULL, phone VARCHAR(30) NOT NULL,
        city VARCHAR(80) NOT NULL, address TEXT NOT NULL, notes TEXT DEFAULT '',
        items JSONB NOT NULL, total NUMERIC(10,2) NOT NULL, payment_method VARCHAR(30) NOT NULL DEFAULT 'cash_on_delivery',
        status VARCHAR(30) NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at DESC);
      CREATE INDEX IF NOT EXISTS products_active_stock_idx ON products(active, stock);
      CREATE TABLE IF NOT EXISTS brand_assets (asset_key VARCHAR(80) PRIMARY KEY, mime_type VARCHAR(40) NOT NULL, data BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    `).catch(err => { schemaPromise = null; throw err; });
  }
  await schemaPromise;
  return pool;
}

function admin(req, res, next) {
  const token = process.env.ADMIN_TOKEN;
  const supplied = (req.get("authorization") || "").replace(/^Bearer /, "");
  if (!token) return res.status(503).json({ error: "Admin access is not configured" });
  const a = Buffer.from(supplied), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Unauthorized" });
  next();
}
function validProduct(p) {
  return p && typeof p.title_ar === "string" && p.title_ar.trim() &&
    typeof p.title_en === "string" && p.title_en.trim() &&
    ["men", "women", "unisex"].includes(p.category) &&
    Number.isFinite(Number(p.price)) && Number(p.price) >= 0 &&
    Number.isInteger(Number(p.stock)) && Number(p.stock) >= 0;
}
function productValues(p) {
  return [p.title_ar.trim().slice(0,140), p.title_en.trim().slice(0,140), p.category,
    String(p.description_ar || "").slice(0,5000), String(p.description_en || "").slice(0,5000),
    Number(p.price), String(p.image_url || "").slice(0,2000), Number(p.stock), p.active !== false];
}

app.get("/api/health", async (_req, res) => {
  try { await db(); await pool.query("SELECT 1"); res.json({ ok: true, database: "connected" }); }
  catch (_e) { res.status(503).json({ ok: false, database: "unavailable" }); }
});

app.get("/api/products", async (_req, res) => {
  try {
    const d = await db();
    const q = await d.query("SELECT id,title_ar,title_en,category,description_ar,description_en,price,image_url,stock FROM products WHERE active=true AND stock>0 ORDER BY id DESC");
    res.json(q.rows);
  } catch (_e) { res.status(503).json({ error: "Store is temporarily unavailable" }); }
});

app.post("/api/orders", async (req, res) => {
  const { name, phone, city, address, notes, items } = req.body || {};
  if (typeof name !== "string" || !name.trim() || typeof phone !== "string" || !phone.trim() ||
      typeof city !== "string" || !city.trim() || typeof address !== "string" || !address.trim() ||
      !Array.isArray(items) || !items.length || items.length > 20) {
    return res.status(400).json({ error: "Please complete all required fields" });
  }
  const quantities = new Map();
  for (const item of items) {
    const id = Number(item && item.id), qty = Number(item && item.quantity);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(qty) || qty < 1 || qty > 10) {
      return res.status(400).json({ error: "Invalid product or quantity" });
    }
    quantities.set(id, (quantities.get(id) || 0) + qty);
  }
  if ([...quantities.values()].some(q => q > 10)) return res.status(400).json({ error: "Maximum quantity per product is 10" });

  let client;
  try {
    await db();
    client = await pool.connect();
    await client.query("BEGIN");
    const ids = [...quantities.keys()].sort((a,b) => a-b);
    const result = await client.query(
      "SELECT id,title_ar,price,stock FROM products WHERE active=true AND id=ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]
    );
    const products = new Map(result.rows.map(p => [Number(p.id), p]));
    const clean = [];
    let totalCents = 0;
    for (const [id, qty] of quantities) {
      const p = products.get(id);
      if (!p || Number(p.stock) < qty) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "A product is unavailable or stock has changed. Please refresh your cart." });
      }
      const unitCents = Math.round(Number(p.price) * 100);
      totalCents += unitCents * qty;
      clean.push({ productId: Number(p.id), title: p.title_ar, quantity: qty, unitPrice: (unitCents / 100).toFixed(2) });
    }
    const total = (totalCents / 100).toFixed(2);
    const inserted = await client.query(
      "INSERT INTO orders(customer_name,phone,city,address,notes,items,total) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,created_at,status",
      [name.trim().slice(0,120), phone.trim().slice(0,30), city.trim().slice(0,80),
       address.trim().slice(0,1000), String(notes || "").slice(0,1000), JSON.stringify(clean), total]
    );
    for (const item of clean) {
      await client.query("UPDATE products SET stock=stock-$1 WHERE id=$2", [item.quantity, item.productId]);
    }
    await client.query("COMMIT");
    res.status(201).json({ order: inserted.rows[0], total, paymentMethod: "cash_on_delivery" });
  } catch (_e) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    res.status(503).json({ error: "Could not place order. Please try again." });
  } finally {
    if (client) client.release();
  }
});


app.get("/media/:key", async (req,res) => {
  if (!/^[a-z0-9-]{1,80}$/.test(req.params.key)) return res.sendStatus(404);
  try { const d=await db(); const q=await d.query("SELECT mime_type,data FROM brand_assets WHERE asset_key=$1",[req.params.key]); if(!q.rowCount)return res.sendStatus(404); res.set("Content-Type",q.rows[0].mime_type); res.set("Cache-Control","public, max-age=300, stale-while-revalidate=60"); res.send(q.rows[0].data); }
  catch(_e){res.sendStatus(503);}
});
app.put("/api/admin/assets/:key", admin, async (req,res) => {
  const key=req.params.key, mime=String(req.body && req.body.mime_type || ""), encoded=String(req.body && req.body.data_base64 || "");
  if(!/^[a-z0-9-]{1,80}$/.test(key)||!["image/jpeg","image/png","image/webp"].includes(mime)||!encoded||encoded.length>7000000)return res.status(400).json({error:"Use JPG, PNG or WebP up to 5 MB."});
  const data=Buffer.from(encoded,"base64"); if(!data.length||data.length>5*1024*1024)return res.status(413).json({error:"Image must be 5 MB or smaller."});
  try {const d=await db();await d.query("INSERT INTO brand_assets(asset_key,mime_type,data) VALUES($1,$2,$3) ON CONFLICT(asset_key) DO UPDATE SET mime_type=EXCLUDED.mime_type,data=EXCLUDED.data,updated_at=NOW()",[key,mime,data]);res.json({ok:true,url:"/media/"+key});}
  catch(_e){res.status(503).json({error:"Could not save image"});}
});
app.get("/api/admin/products", admin, async (_req,res) => {
  try { const d=await db(); res.json((await d.query("SELECT * FROM products ORDER BY id DESC")).rows); }
  catch (_e) { res.status(503).json({error:"Database unavailable"}); }
});
app.post("/api/admin/products", admin, async (req,res) => {
  const p=req.body||{};
  if(!validProduct(p)) return res.status(400).json({error:"Enter valid names, category, price and stock"});
  try {
    const d=await db();
    const q=await d.query("INSERT INTO products(title_ar,title_en,category,description_ar,description_en,price,image_url,stock,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",productValues(p));
    res.status(201).json(q.rows[0]);
  } catch (_e) { res.status(503).json({error:"Could not save product"}); }
});
app.put("/api/admin/products/:id", admin, async (req,res) => {
  const p=req.body||{};
  if(!validProduct(p)) return res.status(400).json({error:"Enter valid names, category, price and stock"});
  try {
    const d=await db();
    const q=await d.query("UPDATE products SET title_ar=$1,title_en=$2,category=$3,description_ar=$4,description_en=$5,price=$6,image_url=$7,stock=$8,active=$9 WHERE id=$10 RETURNING *",[...productValues(p),req.params.id]);
    if(!q.rowCount) return res.sendStatus(404);
    res.json(q.rows[0]);
  } catch (_e) { res.status(400).json({error:"Could not update product"}); }
});
app.delete("/api/admin/products/:id", admin, async (req,res) => {
  try { const d=await db(); const q=await d.query("UPDATE products SET active=false WHERE id=$1 RETURNING id",[req.params.id]); if(!q.rowCount)return res.sendStatus(404); res.sendStatus(204); }
  catch (_e) { res.status(503).json({error:"Could not archive product"}); }
});
app.get("/api/admin/orders", admin, async (_req,res) => {
  try { const d=await db(); res.json((await d.query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 300")).rows); }
  catch (_e) { res.status(503).json({error:"Database unavailable"}); }
});
app.patch("/api/admin/orders/:id", admin, async (req,res) => {
  const status=req.body && req.body.status;
  if(!["new","confirmed","preparing","shipped","completed","cancelled"].includes(status)) return res.status(400).json({error:"Invalid status"});
  let client;
  try {
    await db(); client=await pool.connect(); await client.query("BEGIN");
    const found=await client.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE",[req.params.id]);
    if(!found.rowCount){await client.query("ROLLBACK");return res.sendStatus(404);}
    const order=found.rows[0];
    if(order.status==="cancelled" && status!=="cancelled"){await client.query("ROLLBACK");return res.status(409).json({error:"Cancelled orders cannot be reopened"});}
    if(status==="cancelled" && order.status!=="cancelled"){
      for(const item of order.items || []) await client.query("UPDATE products SET stock=stock+$1 WHERE id=$2",[item.quantity,item.productId]);
    }
    const updated=await client.query("UPDATE orders SET status=$1 WHERE id=$2 RETURNING *",[status,req.params.id]);
    await client.query("COMMIT"); res.json(updated.rows[0]);
  } catch (_e) {
    if(client) await client.query("ROLLBACK").catch(()=>{});
    res.status(503).json({error:"Could not update order"});
  } finally { if(client) client.release(); }
});

app.get("/admin", (_req,res) => res.sendFile(path.join(__dirname,"public","admin.html")));
app.get("*", (_req,res) => res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,"0.0.0.0",()=>console.log("ESTAS storefront listening on "+PORT));
