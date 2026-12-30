'use strict';
/* Pacífico Cargo USA - servidor propio. Sin dependencias externas (solo Node 22.5+). */
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');
const FILES = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'files');
fs.mkdirSync(DATA, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'casillero.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, salt TEXT NOT NULL, hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'cliente', created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS resets(token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notifs(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, uid TEXT, ch TEXT, dest TEXT, msg TEXT, status TEXT, err TEXT);
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, json TEXT NOT NULL, updated INTEGER NOT NULL);`);

/* ---------- utilidades ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPw(pw, salt, hash) { const a = Buffer.from(hashPw(pw, salt), 'hex'), b = Buffer.from(hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
function createUser(email, password, name, role) {
  const id = 'u' + crypto.randomBytes(9).toString('hex'), salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users(id,email,name,salt,hash,role,created) VALUES(?,?,?,?,?,?,?)').run(id, email, name || '', salt, hashPw(password, salt), role, now());
  return id;
}
function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase(), pw = process.env.ADMIN_PASSWORD || '';
  if (!email || !pw) { const n = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c; if (!n) console.log('\n[!] Aún no hay administrador. Inicia con ADMIN_EMAIL y ADMIN_PASSWORD (mínimo 10 caracteres). Ver LEEME.md.\n'); return; }
  if (!EMAIL_RE.test(email) || pw.length < 10) { console.log('[!] ADMIN_EMAIL inválido o ADMIN_PASSWORD con menos de 10 caracteres. No se creó el administrador.'); return; }
  const u = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (!u) { createUser(email, pw, 'Administración', 'admin'); console.log('Administrador creado:', email); }
  else { const salt = crypto.randomBytes(16).toString('hex'); db.prepare("UPDATE users SET salt=?,hash=?,role='admin' WHERE id=?").run(salt, hashPw(pw, salt), u.id); console.log('Administrador actualizado:', email); }
}
ensureAdmin();
db.prepare('DELETE FROM sessions WHERE exp<?').run(now());

const attempts = new Map();
function limited(key, max, ms) { const t = now(), e = attempts.get(key); if (!e || e.reset < t) { attempts.set(key, { n: 1, reset: t + ms }); return false; } e.n++; return e.n > max; }
setInterval(() => { const t = now(); for (const [k, v] of attempts) if (v.reset < t) attempts.delete(k); }, 60000).unref();

function ipOf(req) { return (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?'; }
function cookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function userOf(req) {
  const t = cookies(req).sid; if (!t) return null;
  const r = db.prepare('SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=? AND s.exp>?').get(sha(t), now());
  return r || null;
}
function isHttps(req) { return req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https'); }
function startSession(req, res, uid) {
  const t = crypto.randomBytes(32).toString('hex'), exp = now() + 30 * 864e5;
  db.prepare('INSERT INTO sessions(token,uid,exp) VALUES(?,?,?)').run(sha(t), uid, exp);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
function send(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); }
function readBody(req, limit = 262144) {
  return new Promise((ok, no) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > limit) { no({ status: 413, code: 'muy_grande' }); req.destroy(); } else c.push(d); }); req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch (e) { no({ status: 400, code: 'json_invalido' }); } }); req.on('error', () => no({ status: 400, code: 'error' })); });
}


/* ---------- correo (SMTP propio, sin dependencias) ---------- */
const net = require('node:net'), tls = require('node:tls');
const SMTP = { host: process.env.SMTP_HOST || '', port: +process.env.SMTP_PORT || 465, user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.MAIL_FROM || process.env.SMTP_USER || '', secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === '1' : (+process.env.SMTP_PORT || 465) === 465, starttls: process.env.SMTP_STARTTLS ? process.env.SMTP_STARTTLS === '1' : (+process.env.SMTP_PORT || 465) === 587 };
const mailOn = () => !!(SMTP.host && SMTP.from);
function sendMail(to, subject, text) {
  return new Promise((ok, no) => {
    if (!mailOn()) return no(new Error('correo_no_configurado'));
    let sock, buf = '', waiting = null, done = false;
    const fail = e => { if (!done) { done = true; try { sock && sock.destroy(); } catch (x) {} no(e instanceof Error ? e : new Error(String(e))); } };
    const timer = setTimeout(() => fail(new Error('smtp_timeout')), 25000);
    const attach = s => { sock = s; s.setEncoding('utf8'); s.on('data', d => { buf += d; pump(); }); s.on('error', fail); s.on('close', () => { if (!done) fail(new Error('smtp_cerrado')); }); };
    let lines = [], queued = [];
    function pump() { let i; while ((i = buf.indexOf('\r\n')) >= 0) { const ln = buf.slice(0, i); buf = buf.slice(i + 2); lines.push(ln); if (/^\d{3}( |$)/.test(ln)) { const r = { code: +ln.slice(0, 3), text: lines.join('\n') }; lines = []; if (waiting) { const w = waiting; waiting = null; w(r); } else queued.push(r); } } }
    const read = () => new Promise(r => { if (queued.length) return r(queued.shift()); waiting = r; });
    const cmd = async (line, expect) => { sock.write(line + '\r\n'); const r = await read(); if (!expect.includes(r.code)) throw new Error('smtp ' + r.code + ' ' + r.text.slice(0, 120)); return r; };
    const b64 = t => Buffer.from(t, 'utf8').toString('base64');
    (async () => {
      const conn = SMTP.secure ? tls.connect({ host: SMTP.host, port: SMTP.port, servername: SMTP.host }) : net.connect({ host: SMTP.host, port: SMTP.port });
      attach(conn); let r = await read(); if (r.code !== 220) throw new Error('smtp saludo ' + r.code);
      await cmd('EHLO casillero', [250]);
      if (!SMTP.secure && SMTP.starttls) { await cmd('STARTTLS', [220]); sock.removeAllListeners('data'); sock.removeAllListeners('close'); sock.removeAllListeners('error'); buf = ''; lines = []; queued = []; attach(tls.connect({ socket: conn, servername: SMTP.host })); await cmd('EHLO casillero', [250]); }
      if (SMTP.user) { await cmd('AUTH LOGIN', [334]); await cmd(b64(SMTP.user), [334]); await cmd(b64(SMTP.pass), [235]); }
      const fromAddr = (SMTP.from.match(/<([^>]+)>/) || [null, SMTP.from])[1];
      await cmd('MAIL FROM:<' + fromAddr + '>', [250]); await cmd('RCPT TO:<' + to + '>', [250, 251]); await cmd('DATA', [354]);
      const body = ['From: ' + SMTP.from, 'To: ' + to, 'Subject: =?UTF-8?B?' + b64(subject) + '?=', 'Date: ' + new Date().toUTCString(), 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', (b64(text).match(/.{1,76}/g) || []).join('\r\n')].join('\r\n');
      await cmd(body + '\r\n.', [250]); try { sock.write('QUIT\r\n'); } catch (e) {} done = true; clearTimeout(timer); try { sock.end(); } catch (e) {} ok(true);
    })().catch(e => { clearTimeout(timer); fail(e); });
  });
}

/* ---------- WhatsApp (API oficial de WhatsApp Business / Meta) ---------- */
const WA = { token: process.env.WA_TOKEN || '', phoneId: process.env.WA_PHONE_ID || '', template: process.env.WA_TEMPLATE || '', lang: process.env.WA_LANG || 'es', base: (process.env.WA_API_BASE || 'https://graph.facebook.com/v21.0').replace(/\/$/, '') };
const waOn = () => !!(WA.token && WA.phoneId);
async function sendWA(to, text) {
  const msg = WA.template ? { messaging_product: 'whatsapp', to, type: 'template', template: { name: WA.template, language: { code: WA.lang }, components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/\s*\n+\s*/g, ' | ').slice(0, 1000) }] }] } } : { messaging_product: 'whatsapp', to, type: 'text', text: { body: text.slice(0, 1000) } };
  const r = await fetch(WA.base + '/' + WA.phoneId + '/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + WA.token }, body: JSON.stringify(msg), signal: AbortSignal.timeout(20000) });
  if (!r.ok) { let d = ''; try { d = (await r.json()).error.message; } catch (e) {} throw new Error('whatsapp ' + r.status + ' ' + String(d).slice(0, 140)); }
  return true;
}
function phoneCO(raw) { const d = String(raw || '').replace(/\D/g, ''); if (/^3\d{9}$/.test(d)) return '57' + d; if (/^573\d{9}$/.test(d)) return d; if (/^\d{11,15}$/.test(d)) return d; return ''; }

/* ---------- avisos automáticos ---------- */
const CPL = { 'bodega-mia': 'Está en la bodega de Miami', 'sale-mia': 'Salió de Miami', 'en-ruta': 'Va en ruta a Colombia', 'llega-col': 'Llegó a Colombia', aduana: 'Está en aduana (DIAN)', 'bodega-col': 'Llegó a nuestra bodega en Colombia', reparto: 'Va en reparto a tu dirección', entregado: 'Fue entregado' };
const STL = { prealerta: 'aviso recibido', miami: 'en Miami', consolidado: 'consolidado', transito: 'en tránsito a Colombia', aduana: 'en aduana', disponible: 'lista para entregar', entregado: 'entregado', retenido: 'retenida, te contactaremos' };
function notifTexts(cur, next) {
  const out = [], oi = (cur && cur.items) || {}, ni = (next && next.items) || {}, first = String(((next && next.profile) || {}).name || '').trim().split(/\s+/)[0];
  const hi = first ? 'Hola ' + first + ', ' : 'Hola, ';
  for (const id of Object.keys(ni)) {
    const n = ni[id], o = oi[id]; if (!o) continue; const nm = '"' + String(n.desc || 'tu paquete').slice(0, 60) + '"'; let m = null;
    if (n.pago === 'pagado' && o.pago !== 'pagado') m = 'recibimos el pago del servicio de ' + nm + '. ¡Gracias!';
    else if (n.loc && n.loc !== o.loc) m = n.loc === 'entregado' ? 'tu paquete ' + nm + ' fue entregado. ¡Gracias por confiar en nosotros!' : 'tu paquete ' + nm + ': ' + (CPL[n.loc] || n.loc).toLowerCase() + '.' + (n.eta ? ' Llegada estimada: ' + n.eta + '.' : '');
    else if (n.status !== o.status) m = n.status === 'miami' && n.lb ? 'tu paquete ' + nm + ' llegó a nuestra bodega en Miami. Peso: ' + n.lb + ' lb.' : 'tu paquete ' + nm + ' cambió de estado: ' + (STL[n.status] || n.status) + '.';
    else if (n.eta && n.eta !== o.eta) m = 'la llegada estimada de ' + nm + ' es ' + n.eta + '.';
    if (m) out.push(hi + m + '\n— Pacífico Cargo USA');
  }
  return out;
}
const logN = db.prepare('INSERT INTO notifs(t,uid,ch,dest,msg,status,err) VALUES(?,?,?,?,?,?,?)');
const updN = db.prepare('UPDATE notifs SET status=?,err=? WHERE id=?');
async function deliver(uid, prof, msg) {
  const phone = phoneCO(prof.phone), mail = EMAIL_RE.test(String(prof.email || '').trim()) ? String(prof.email).trim() : '';
  const jobs = [];
  if (waOn() && phone) jobs.push(['whatsapp', phone, () => sendWA(phone, msg)]);
  if (mailOn() && mail) jobs.push(['correo', mail, () => sendMail(mail, 'Novedad de tu envío - Pacífico Cargo USA', msg)]);
  if (!jobs.length) { logN.run(now(), uid, '-', phone || mail || '', msg, 'sin_canal', waOn() || mailOn() ? 'el cliente no tiene teléfono o correo válido' : 'WhatsApp y correo sin configurar'); return; }
  for (const [ch, dest, fn] of jobs) {
    const id = Number(logN.run(now(), uid, ch, dest, msg, 'pendiente', '').lastInsertRowid);
    for (let i = 0; i < 2; i++) { try { await fn(); updN.run('enviado', '', id); break; } catch (e) { if (i) updN.run('error', String(e.message).slice(0, 200), id); else await new Promise(r => setTimeout(r, 2000)); } }
  }
  db.prepare('DELETE FROM notifs WHERE id<=(SELECT MAX(id)-500 FROM notifs)').run();
}
function queueNotifs(p, cur, next) {
  const uid = p.slice(5), msgs = notifTexts(cur, next);
  (async () => { for (const m of msgs) { try { await deliver(uid, next.profile || {}, m); } catch (e) { console.error('aviso', e.message); } } })();
}

function readRaw(req, limit) { return new Promise((ok, no) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > limit) { no({ status: 413, code: 'archivo_muy_grande' }); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c))); req.on('error', () => no({ status: 400, code: 'error' })); }); }

/* ---------- documentos ---------- */
const PATH_RE = /^(pkgs\/[A-Za-z0-9_-]{1,40}|config\/main|counter\/seq)$/;
const getDoc = p => { const r = db.prepare('SELECT json FROM docs WHERE path=?').get(p); return r ? JSON.parse(r.json) : null; };
const putDoc = (p, o) => db.prepare('INSERT INTO docs(path,json,updated) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET json=excluded.json,updated=excluded.updated').run(p, JSON.stringify(o), now());
function canRead(p, u) { if (u.role === 'admin') return true; if (p === 'config/main' || p === 'counter/seq') return true; return p === 'pkgs/' + u.id; }
function merge(t, p) {
  for (const k of Object.keys(p)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = p[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && v.__delete__ === true) delete t[k];
    else if (v && typeof v === 'object' && !Array.isArray(v) && t[k] && typeof t[k] === 'object' && !Array.isArray(t[k])) merge(t[k], v);
    else t[k] = v;
  }
  return t;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ADMIN_ITEM_KEYS = ['status', 'lb', 'dims', 'loc', 'eta', 'carrierTrack', 'pago', 'demo', 'invoiceFile'];
const NEW_ITEM_KEYS = ['desc', 'store', 'cat', 'val', 'units', 'track', 'order', 'notes', 'entrega', 'etaMia', 'imei', 'cons', 'invoice', 't', 'hist', 'status'];
const PROFILE_KEYS = ['name', 'doc', 'city', 'address', 'phone', 'email', 'code'];
const bad = c => { const e = new Error(c); e.code = c; e.status = 403; throw e; };
function okVal(v) { return v === null || ['string', 'number', 'boolean'].includes(typeof v) ? (typeof v !== 'string' || v.length <= 2000) : false; }
function okHist(h, st, base) {
  if (!Array.isArray(h) || h.length > 200) return false;
  for (const e of h.slice(base)) { if (!e || typeof e !== 'object' || e.s !== st || !okVal(e.t) || !okVal(e.n)) return false; if (Object.keys(e).some(k => !['t', 's', 'n', 'loc'].includes(k))) return false; }
  return true;
}
/* Qué puede escribir un cliente en su propio documento */
function validateClient(oldD, newD, uid) {
  if (!newD || typeof newD !== 'object' || Array.isArray(newD)) bad('doc_invalido');
  if (JSON.stringify(newD).length > 200000) bad('muy_grande');
  oldD = oldD || {};
  for (const k of Object.keys(newD)) if (!['profile', 'items', 'createdAt'].includes(k)) bad('campo_no_permitido');
  if ('createdAt' in oldD) newD.createdAt = oldD.createdAt; else if ('createdAt' in newD && typeof newD.createdAt !== 'number') bad('campo_no_permitido');
  const pr = newD.profile || {}, po = oldD.profile || {};
  for (const k of Object.keys(pr)) {
    if (!PROFILE_KEYS.includes(k)) bad('campo_no_permitido');
    if (k === 'code') continue;
    if (typeof pr[k] !== 'string' || pr[k].length > 300) bad('perfil_invalido');
  }
  if (po.code != null) { if (pr.code !== po.code) bad('codigo_fijo'); }
  else if (pr.code != null) {
    const n = Number((getDoc('counter/seq') || {}).n) || 0, c = pr.code;
    if (!Number.isInteger(c) || c < 1 || c > n) bad('codigo_invalido');
    const dup = db.prepare("SELECT path FROM docs WHERE path LIKE 'pkgs/%' AND path!=? AND json_extract(json,'$.profile.code')=?").get('pkgs/' + uid, c);
    if (dup) bad('codigo_repetido');
  }
  if (po.demo) pr.demo = po.demo; else if ('demo' in pr) bad('campo_no_permitido');
  const io = oldD.items || {}, inew = newD.items || {};
  if (typeof inew !== 'object' || Array.isArray(inew) || Object.keys(inew).length > 300) bad('items_invalidos');
  for (const id of Object.keys(io)) if (!(id in inew) && io[id].status !== 'prealerta') bad('no_se_puede_borrar');
  for (const id of Object.keys(inew)) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) bad('id_invalido');
    const n = inew[id], o = io[id];
    if (!n || typeof n !== 'object' || Array.isArray(n)) bad('item_invalido');
    if (!o) {
      for (const k of Object.keys(n)) if (!NEW_ITEM_KEYS.includes(k)) bad('campo_no_permitido');
      if (n.status !== 'prealerta') bad('estado_no_permitido');
      for (const k of Object.keys(n)) if (k !== 'hist' && !okVal(n[k])) bad('valor_invalido');
      if (!okHist(n.hist || [], 'prealerta', 0) || (n.hist || []).length > 3) bad('historial_invalido');
    } else {
      if (eq(n, o)) continue;
      for (const k of ADMIN_ITEM_KEYS) if (!eq(n[k], o[k])) bad('campo_de_empresa');
      for (const k of Object.keys(n)) {
        if (ADMIN_ITEM_KEYS.includes(k)) continue;
        if (['cons', 'invoice', 'imei', 'hist'].includes(k)) continue;
        if (!eq(n[k], o[k])) bad('campo_no_permitido');
      }
      for (const k of Object.keys(o)) if (!(k in n) && !ADMIN_ITEM_KEYS.includes(k) && ['desc', 'store', 'cat', 'val', 'units', 't'].includes(k)) bad('campo_no_permitido');
      if (o.invoice === true && n.invoice !== true) bad('campo_de_empresa');
      if (n.invoice !== undefined && typeof n.invoice !== 'boolean') bad('valor_invalido');
      if (n.cons !== undefined && typeof n.cons !== 'boolean') bad('valor_invalido');
      if (n.imei !== undefined && !/^\d{14,16}$/.test(String(n.imei))) bad('imei_invalido');
      const oh = o.hist || [], nh = n.hist || [];
      if (nh.length < oh.length || !eq(nh.slice(0, oh.length), oh) || nh.length - oh.length > 3 || !okHist(nh, o.status, oh.length)) bad('historial_invalido');
    }
  }
}
function writeDoc(p, op, data, u) {
  if (!PATH_RE.test(p)) bad('ruta_invalida');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) bad('doc_invalido');
  const admin = u.role === 'admin', cur = getDoc(p);
  let next = op === 'set' ? JSON.parse(JSON.stringify(data)) : merge(cur ? JSON.parse(JSON.stringify(cur)) : {}, JSON.parse(JSON.stringify(data)));
  if (!admin) {
    if (p === 'counter/seq') {
      const n = Number((cur || {}).n) || 0;
      if (op !== 'set' || Object.keys(next).length !== 1 || next.n !== n + 1) bad('contador_invalido');
      leases.delete(p);
    } else if (p === 'pkgs/' + u.id) validateClient(cur, next, u.id);
    else bad('sin_permiso');
  } else if (JSON.stringify(next).length > 500000) bad('muy_grande');
  putDoc(p, next);
  broadcast(p);
  if (admin && p.startsWith('pkgs/')) queueNotifs(p, cur, next);
  return next;
}

/* ---------- tiempo real (SSE) ---------- */
const streams = new Set();
function broadcast(p) { for (const c of streams) { if (canRead(p, c.u)) c.res.write(`data: ${JSON.stringify({ path: p })}\n\n`); } }
setInterval(() => { for (const c of streams) c.res.write(': ping\n\n'); }, 20000).unref();

/* ---------- candado del contador ---------- */
const leases = new Map();

/* ---------- IA opcional (cualquier proveedor compatible; apagada por defecto) ---------- */
const AI = { url: process.env.AI_URL || '', key: process.env.AI_KEY || '', model: process.env.AI_MODEL || '' };
const aiOn = () => !!(AI.url && AI.key && AI.model);
async function askAI(prompt) {
  const r = await fetch(AI.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AI.key }, body: JSON.stringify({ model: AI.model, messages: [{ role: 'user', content: prompt }], max_tokens: 700 }), signal: AbortSignal.timeout(45000) });
  if (!r.ok) throw { status: 502, code: 'ia_error' };
  const j = await r.json(); return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
}


/* ---------- facturas (archivos) ---------- */
function sniff(b) { if (b.length > 4 && b.slice(0, 4).toString() === '%PDF') return ['pdf', 'application/pdf']; if (b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return ['jpg', 'image/jpeg']; if (b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return ['png', 'image/png']; if (b.length > 12 && b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP') return ['webp', 'image/webp']; return null; }
async function upload(req, res, url, u) {
  const uid = url.searchParams.get('uid') || u.id, id = url.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid) || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) return send(res, 400, { error: 'ruta_invalida' });
  if (u.role !== 'admin' && uid !== u.id) return send(res, 403, { error: 'sin_permiso' });
  if (limited('up:' + u.id, 30, 36e5)) return send(res, 429, { error: 'demasiados_intentos' });
  const buf = await readRaw(req, 5 * 1024 * 1024), kind = sniff(buf); if (!kind) return send(res, 400, { error: 'tipo_no_permitido' });
  const d = getDoc('pkgs/' + uid); if (!d || !d.items || !d.items[id]) return send(res, 404, { error: 'paquete_no_existe' });
  const dir = path.join(FILES, uid); fs.mkdirSync(dir, { recursive: true });
  const name = id + '-' + crypto.randomBytes(5).toString('hex') + '.' + kind[0]; fs.writeFileSync(path.join(dir, name), buf);
  const old = d.items[id].invoiceFile; if (old && /^[A-Za-z0-9_.-]+$/.test(old.f)) fs.rmSync(path.join(dir, old.f), { force: true });
  const it = d.items[id]; it.invoice = true; it.invoiceFile = { f: name, t: now(), type: kind[1] };
  it.hist = (it.hist || []).concat([{ t: now(), s: it.status, n: u.role === 'admin' ? 'Factura adjuntada por la empresa' : 'Factura adjuntada por el cliente' }]);
  putDoc('pkgs/' + uid, d); broadcast('pkgs/' + uid); return send(res, 200, { ok: true });
}
function fileGet(res, url, u) {
  const uid = url.searchParams.get('uid') || '', id = url.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(uid) || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) return send(res, 400, { error: 'ruta_invalida' });
  if (u.role !== 'admin' && uid !== u.id) return send(res, 403, { error: 'sin_permiso' });
  const d = getDoc('pkgs/' + uid), f = d && d.items && d.items[id] && d.items[id].invoiceFile;
  if (!f || !/^[A-Za-z0-9_.-]+$/.test(f.f)) return send(res, 404, { error: 'sin_archivo' });
  const fp = path.join(FILES, uid, f.f); if (!fs.existsSync(fp)) return send(res, 404, { error: 'sin_archivo' });
  res.writeHead(200, { 'Content-Type': f.type, 'Content-Disposition': 'inline; filename="factura-' + id + '.' + f.f.split('.').pop() + '"', 'Cache-Control': 'private, no-store' }); fs.createReadStream(fp).pipe(res);
}

/* ---------- rutas de la API ---------- */
async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  if (m === 'POST') {
    const o = req.headers.origin; if (o) { let h; try { h = new URL(o).host; } catch (e) { h = ''; } if (h !== req.headers.host) return send(res, 403, { error: 'origen_no_permitido' }); }
  }
  if (p === '/api/health') return send(res, 200, { ok: true });
  if (p === '/api/register' && m === 'POST') {
    if (limited('reg:' + ipOf(req), 10, 36e5)) return send(res, 429, { error: 'demasiados_intentos' });
    const b = await readBody(req), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || ''), name = String(b.name || '').trim().slice(0, 120);
    if (!EMAIL_RE.test(email)) return send(res, 400, { error: 'correo_invalido' });
    if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'clave_corta' });
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return send(res, 409, { error: 'correo_existe' });
    const id = createUser(email, pw, name, 'cliente'); startSession(req, res, id);
    return send(res, 200, { uid: id, email, name, role: 'cliente', ai: aiOn() });
  }
  if (p === '/api/login' && m === 'POST') {
    const b = await readBody(req), email = String(b.email || '').trim().toLowerCase();
    if (limited('log:' + ipOf(req), 30, 6e5) || limited('loge:' + email, 8, 6e5)) return send(res, 429, { error: 'demasiados_intentos' });
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    const okp = u ? checkPw(String(b.password || ''), u.salt, u.hash) : (hashPw('x', 'y'), false);
    if (!okp) return send(res, 401, { error: 'datos_incorrectos' });
    startSession(req, res, u.id);
    return send(res, 200, { uid: u.id, email: u.email, name: u.name, role: u.role, ai: aiOn() });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req).sid; if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(t));
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'); return send(res, 200, { ok: true });
  }

  if (p === '/api/forgot' && m === 'POST') {
    const b = await readBody(req), email = String(b.email || '').trim().toLowerCase();
    if (limited('fg:' + ipOf(req), 10, 36e5) || limited('fge:' + email, 3, 36e5)) return send(res, 429, { error: 'demasiados_intentos' });
    const u0 = EMAIL_RE.test(email) ? db.prepare('SELECT id FROM users WHERE email=?').get(email) : null;
    if (u0) {
      const t = crypto.randomBytes(32).toString('hex'); db.prepare('DELETE FROM resets WHERE uid=?').run(u0.id); db.prepare('INSERT INTO resets(token,uid,exp) VALUES(?,?,?)').run(sha(t), u0.id, now() + 36e5);
      const link = (BASE_URL || 'http://localhost:' + PORT) + '/?reset=' + t;
      if (mailOn()) sendMail(email, 'Restablece tu clave - Pacífico Cargo USA', 'Hola,\n\nPara crear una clave nueva entra a este enlace (vale 1 hora):\n' + link + '\n\nSi no fuiste tú, ignora este mensaje.\n— Pacífico Cargo USA').catch(e => console.error('correo reset:', e.message));
      else console.log('[correo sin configurar] Enlace para restablecer la clave de ' + email + ': ' + link);
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/reset' && m === 'POST') {
    if (limited('rs:' + ipOf(req), 20, 36e5)) return send(res, 429, { error: 'demasiados_intentos' });
    const b = await readBody(req), pw = String(b.password || ''); if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'clave_corta' });
    const r = db.prepare('SELECT uid FROM resets WHERE token=? AND exp>?').get(sha(String(b.token || '')), now()); if (!r) return send(res, 400, { error: 'enlace_vencido' });
    const salt = crypto.randomBytes(16).toString('hex'); db.prepare('UPDATE users SET salt=?,hash=? WHERE id=?').run(salt, hashPw(pw, salt), r.uid);
    db.prepare('DELETE FROM resets WHERE uid=?').run(r.uid); db.prepare('DELETE FROM sessions WHERE uid=?').run(r.uid);
    startSession(req, res, r.uid); const u1 = db.prepare('SELECT id,email,name,role FROM users WHERE id=?').get(r.uid);
    return send(res, 200, { uid: u1.id, email: u1.email, name: u1.name, role: u1.role, ai: aiOn() });
  }
  const u = userOf(req);
  if (!u) return send(res, 401, { error: 'sin_sesion' });
  if (p === '/api/me') return send(res, 200, { uid: u.id, email: u.email, name: u.name, role: u.role, ai: aiOn(), ...(u.role === 'admin' ? { channels: { whatsapp: waOn(), correo: mailOn() } } : {}) });
  if (p === '/api/notifs' && m === 'GET') { if (u.role !== 'admin') return send(res, 403, { error: 'sin_permiso' }); return send(res, 200, { rows: db.prepare('SELECT t,ch,dest,msg,status,err FROM notifs ORDER BY id DESC LIMIT 30').all(), channels: { whatsapp: waOn(), correo: mailOn() } }); }
  if (p === '/api/upload' && m === 'POST') return upload(req, res, url, u);
  if (p === '/api/file' && m === 'GET') return fileGet(res, url, u);
  if (p === '/api/doc' && m === 'GET') {
    const dp = url.searchParams.get('path') || ''; if (!PATH_RE.test(dp)) return send(res, 400, { error: 'ruta_invalida' });
    if (!canRead(dp, u)) return send(res, 403, { error: 'sin_permiso' });
    const d = getDoc(dp); return send(res, 200, { exists: !!d, data: d });
  }
  if (p === '/api/doc' && m === 'POST') {
    const b = await readBody(req); if (!['set', 'update'].includes(b.op)) return send(res, 400, { error: 'operacion_invalida' });
    writeDoc(String(b.path || ''), b.op, b.data, u); return send(res, 200, { ok: true });
  }
  if (p === '/api/col' && m === 'GET') {
    if (u.role !== 'admin') return send(res, 403, { error: 'sin_permiso' });
    const rows = db.prepare("SELECT path,json FROM docs WHERE path LIKE 'pkgs/%'").all();
    return send(res, 200, { docs: rows.map(r => ({ id: r.path.slice(5), data: JSON.parse(r.json) })) });
  }
  if (p === '/api/acquire' && m === 'POST') {
    const b = await readBody(req), dp = String(b.path || ''); if (dp !== 'counter/seq') return send(res, 400, { error: 'ruta_invalida' });
    const l = leases.get(dp), t = now();
    if (!l || l.exp < t || l.holder === u.id) { leases.set(dp, { holder: u.id, exp: t + 2000 }); return send(res, 200, { acquired: true }); }
    return send(res, 200, { acquired: false });
  }
  if (p === '/api/stream' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n'); const c = { u, res }; streams.add(c); req.on('close', () => streams.delete(c)); return;
  }
  if (p === '/api/ai' && m === 'POST') {
    if (!aiOn()) return send(res, 501, { error: 'ia_no_configurada' });
    if (limited('ai:' + u.id, 40, 36e5)) return send(res, 429, { error: 'rate_limited' });
    const b = await readBody(req), pr = String(b.prompt || '').slice(0, 14000); if (!pr) return send(res, 400, { error: 'vacio' });
    return send(res, 200, { text: await askAI(pr) });
  }
  return send(res, 404, { error: 'no_existe' });
}

/* ---------- archivos estáticos ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname); if (rel === '/') rel = '/index.html';
  const f = path.normalize(path.join(PUBLIC, rel));
  if (!f.startsWith(PUBLIC + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado'); }
  const ext = path.extname(f), noCache = /index\.html$|sw\.js$|shim\.js$/.test(f);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': noCache ? 'no-cache' : 'public, max-age=86400' });
  fs.createReadStream(f).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.code || 'error_interno' }); else res.end();
    if (!e.status) console.error(e);
  }
});
if (require.main === module) server.listen(PORT, () => console.log(`Casillero Pacífico en http://localhost:${PORT}`));
module.exports = { server, db, sendMail, notifTexts };
