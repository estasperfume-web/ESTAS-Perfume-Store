const express = require("express");
const path = require("path");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
}) : null;

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use("/api/orders", rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false }));
app.use(express.static(path.join(__dirname, "public")));

async function db() {
  if (!pool) { const e = new Error("Database is not configured yet"); e.status = 503; throw e; }
  await pool.query(`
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
  `);
  return pool;
}
function admin(req,res,next) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) return res.status(503).json({error:"Admin access is not configured"});
  if (req.get("authorization") !== "Bearer " + token) return res.status(401).json({error:"Unauthorized"});
  next();
}
app.get("/api/health", async (_req,res) => res.json({ok:true,database:!!pool}));
app.get("/api/products", async (_req,res) => {
  try { const d=await db(); const q=await d.query("SELECT id,title_ar,title_en,category,description_ar,description_en,price,image_url,stock FROM products WHERE active=true AND stock>0 ORDER BY id DESC"); res.json(q.rows); }
  catch(e){res.status(e.status||500).json({error:e.status===503?"Store setup in progress":"Could not load products"});}
});
app.post("/api/orders", async (req,res) => {
  const {name,phone,city,address,notes,items}=req.body||{};
  if(!name||!phone||!city||!address||!Array.isArray(items)||!items.length||items.length>20) return res.status(400).json({error:"Please complete all required fields"});
  try {
    const d=await db(); const ids=items.map(x=>Number(x.id));
    if(ids.some(x=>!Number.isInteger(x)||x<1)) return res.status(400).json({error:"Invalid product"});
    const result=await d.query("SELECT id,title_ar,title_en,price,stock FROM products WHERE active=true AND id=ANY($1::bigint[]) FOR UPDATE",[ids]);
    const map=new Map(result.rows.map(p=>[String(p.id),p])); let total=0; const clean=[];
    for(const item of items){const p=map.get(String(item.id)),qty=Number(item.quantity);if(!p||!Number.isInteger(qty)||qty<1||qty>10||p.stock<qty)return res.status(400).json({error:"A product is unavailable or quantity exceeds stock"});total+=Number(p.price)*qty;clean.push({productId:p.id,title:p.title_ar,quantity:qty,unitPrice:Number(p.price)});}
    const inserted=await d.query("INSERT INTO orders(customer_name,phone,city,address,notes,items,total) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,created_at,status",[String(name).slice(0,120),String(phone).slice(0,30),String(city).slice(0,80),String(address).slice(0,1000),String(notes||"").slice(0,1000),JSON.stringify(clean),total]);
    for(const item of clean) await d.query("UPDATE products SET stock=stock-$1 WHERE id=$2",[item.quantity,item.productId]);
    res.status(201).json({order:inserted.rows[0],total,paymentMethod:"cash_on_delivery"});
  } catch(e){res.status(e.status||500).json({error:"Could not place order"});}
});
app.get("/api/admin/products",admin,async(_req,res)=>{try{const d=await db();res.json((await d.query("SELECT * FROM products ORDER BY id DESC")).rows)}catch(e){res.status(500).json({error:"Database error"})}});
app.post("/api/admin/products",admin,async(req,res)=>{const p=req.body||{};if(!p.title_ar||!p.title_en||!["men","women","unisex"].includes(p.category)||!Number.isFinite(Number(p.price))||Number(p.price)<0)return res.status(400).json({error:"Invalid product fields"});try{const d=await db();const q=await d.query("INSERT INTO products(title_ar,title_en,category,description_ar,description_en,price,image_url,stock,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",[p.title_ar,p.title_en,p.category,p.description_ar||"",p.description_en||"",Number(p.price),p.image_url||"",Math.max(0,Number(p.stock)||0),p.active!==false]);res.status(201).json(q.rows[0])}catch(e){res.status(500).json({error:"Could not save product"})}});
app.put("/api/admin/products/:id",admin,async(req,res)=>{const p=req.body||{};try{const d=await db();const q=await d.query("UPDATE products SET title_ar=$1,title_en=$2,category=$3,description_ar=$4,description_en=$5,price=$6,image_url=$7,stock=$8,active=$9 WHERE id=$10 RETURNING *",[p.title_ar,p.title_en,p.category,p.description_ar||"",p.description_en||"",Number(p.price),p.image_url||"",Math.max(0,Number(p.stock)||0),p.active!==false,req.params.id]);if(!q.rowCount)return res.sendStatus(404);res.json(q.rows[0])}catch(e){res.status(400).json({error:"Could not update product"})}});
app.delete("/api/admin/products/:id",admin,async(req,res)=>{try{const d=await db();await d.query("UPDATE products SET active=false WHERE id=$1",[req.params.id]);res.sendStatus(204)}catch(e){res.status(500).json({error:"Could not archive product"})}});
app.get("/api/admin/orders",admin,async(_req,res)=>{try{const d=await db();res.json((await d.query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 300")).rows)}catch(e){res.status(500).json({error:"Database error"})}});
app.patch("/api/admin/orders/:id",admin,async(req,res)=>{if(!["new","confirmed","preparing","shipped","completed","cancelled"].includes(req.body.status))return res.status(400).json({error:"Invalid status"});try{const d=await db();const q=await d.query("UPDATE orders SET status=$1 WHERE id=$2 RETURNING *",[req.body.status,req.params.id]);if(!q.rowCount)return res.sendStatus(404);res.json(q.rows[0])}catch(e){res.status(500).json({error:"Could not update order"})}});
app.get("/admin",(_req,res)=>res.sendFile(path.join(__dirname,"public","admin.html")));
app.get("*", (_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.listen(PORT,"0.0.0.0",()=>console.log("ESTAS storefront listening on "+PORT));
