'use strict';
/* 雲端檔案總管 電腦版 — 原生功能
   本機磁碟（含 USB 隨身碟、SD 卡）、網路位置（FTP/FTPS、SFTP、SMB、WebDAV/Nextcloud）、
   從其他裝置存取（HTTP 與 FTP 分享伺服器）、清理暫存檔。
   這個模組只用 Node.js，Electron 相關的功能（資源回收筒、加密）由 main.js 注入。 */
const fs = require('fs'), fsp = fs.promises, path = require('path'), os = require('os'), net = require('net'), http = require('http');
const { Readable, Writable, PassThrough } = require('stream');
const { execFile } = require('child_process');
const crypto = require('crypto');

const FOLDER = 'application/vnd.google-apps.folder';
const MIME = { jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',heic:'image/heic',bmp:'image/bmp',svg:'image/svg+xml',tif:'image/tiff',tiff:'image/tiff',mp4:'video/mp4',mov:'video/quicktime',mkv:'video/x-matroska',avi:'video/x-msvideo',webm:'video/webm',m4v:'video/mp4',wmv:'video/x-ms-wmv',mp3:'audio/mpeg',m4a:'audio/mp4',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',aac:'audio/aac',pdf:'application/pdf',zip:'application/zip',rar:'application/x-rar-compressed','7z':'application/x-7z-compressed',gz:'application/gzip',tar:'application/x-tar',txt:'text/plain',md:'text/markdown',csv:'text/csv',json:'application/json',xml:'text/xml',html:'text/html',htm:'text/html',js:'text/javascript',css:'text/css',log:'text/plain',ini:'text/plain',srt:'text/plain',doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',rtf:'application/rtf',apk:'application/vnd.android.package-archive',exe:'application/x-msdownload',msi:'application/x-msi',dmg:'application/x-apple-diskimage',iso:'application/x-iso9660-image' };
const extOf = n => { const m = /\.([^.\\/]+)$/.exec(n || ''); return m ? m[1].toLowerCase() : ''; };
const mimeOf = n => MIME[extOf(n)] || 'application/octet-stream';
const isWin = process.platform === 'win32', isMac = process.platform === 'darwin';
const run = (cmd, args, opt = {}) => new Promise((res, rej) => execFile(cmd, args, { windowsHide: true, maxBuffer: 16 << 20, ...opt }, (e, so, se) => e ? rej(Object.assign(e, { stderr: String(se || '') })) : res(String(so))));
const err = (m) => Object.assign(new Error(m), { user: true });
const toBuf = d => Buffer.isBuffer(d) ? d : d instanceof ArrayBuffer ? Buffer.from(d) : ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(d || '');
const sanitize = name => { name = String(name || '').trim(); if (!name || /[\\/]/.test(name) || name === '.' || name === '..') throw err('名稱不正確：不能是空白，也不能包含 / 或 \\'); if (isWin && /[<>:"|?*\x00-\x1f]/.test(name)) throw err('名稱不能包含 < > : " | ? * 這些字元'); return name; };
function friendly(e) {
  if (!e) return '發生錯誤';
  if (e.user) return e.message;
  const c = e.code || '';
  const map = { ENOENT: '找不到這個檔案或資料夾', EACCES: '沒有權限（檔案可能被其他程式使用，或需要系統管理員權限）', EPERM: '沒有權限（檔案可能是唯讀或被其他程式使用）', EEXIST: '已經有同名的檔案或資料夾', ENOTEMPTY: '資料夾不是空的', EBUSY: '檔案正在被其他程式使用', ENOSPC: '磁碟空間不足', EROFS: '這是唯讀的磁碟', ECONNREFUSED: '無法連線：伺服器拒絕連線，請檢查位址與連接埠', ETIMEDOUT: '連線逾時，請檢查網路或位址', ENOTFOUND: '找不到這個伺服器位址', EHOSTUNREACH: '無法連到這台主機', ECONNRESET: '連線被中斷', EADDRINUSE: '這個連接埠已經被使用，請換一個' };
  if (map[c]) return map[c];
  const m = String(e.message || e);
  if (/530|Login|auth|All configured authentication methods failed/i.test(m)) return '帳號或密碼錯誤';
  if (/401/.test(m)) return '帳號或密碼錯誤（401）';
  return m.slice(0, 300);
}

/* ---------- 檔案系統後端：本機與 SMB 都用這個 ---------- */
function fsBackend(base) {
  const P = path;
  const full = p => p;
  async function item(p, st) {
    st = st || await fsp.stat(p);
    const name = P.basename(p) || p;
    return { id: p, name, mimeType: st.isDirectory() ? FOLDER : mimeOf(name), size: st.isDirectory() ? undefined : st.size, modifiedTime: st.mtime.toISOString(), createdTime: (st.birthtime || st.ctime).toISOString(), parents: [P.dirname(p)] };
  }
  return {
    async list(p) {
      const ents = await fsp.readdir(p, { withFileTypes: true });
      const out = [];
      await Promise.all(ents.map(async d => { const fp = P.join(p, d.name); try { const st = await fsp.stat(fp); out.push(await item(fp, st)); } catch { /* 無法讀取的系統檔略過 */ } }));
      return out;
    },
    async mkdir(dir, name) { const p = P.join(dir, sanitize(name)); let q = p, i = 2; while (fs.existsSync(q)) q = `${p} (${i++})`; await fsp.mkdir(q); return item(q); },
    async rename(p, name) { const q = P.join(P.dirname(p), sanitize(name)); if (q !== p && fs.existsSync(q) && q.toLowerCase() !== p.toLowerCase()) throw err('已經有同名的檔案或資料夾'); await fsp.rename(p, q); return item(q); },
    async move(p, to) { let q = uniq(P.join(to, P.basename(p))); if (P.resolve(to).startsWith(P.resolve(p) + P.sep)) throw err('不能把資料夾移到它自己裡面'); try { await fsp.rename(p, q); } catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.cp(p, q, { recursive: true, preserveTimestamps: true }); await fsp.rm(p, { recursive: true, force: true }); } return item(q); },
    async copy(p, to, name) { const q = uniq(P.join(to, name ? sanitize(name) : P.basename(p))); if (P.resolve(to).startsWith(P.resolve(p) + P.sep)) throw err('不能把資料夾複製到它自己裡面'); await fsp.cp(p, q, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false }); return item(q); },
    async remove(p) { await fsp.rm(p, { recursive: true, force: false }); },
    async read(p) { return fsp.readFile(p); },
    async write(dir, name, data, overwriteId) { const p = overwriteId || uniq(P.join(dir, sanitize(name))); await fsp.writeFile(p, toBuf(data)); return item(p); },
    item,
    async quota(p) { try { const s = await fsp.statfs(p); return { limit: s.blocks * s.bsize, usage: (s.blocks - s.bavail) * s.bsize }; } catch { return null; } },
    sep: P.sep, join: (a, b) => P.join(a, b), dirname: P.dirname,
  };
}
function uniq(p) { if (!fs.existsSync(p)) return p; const d = path.dirname(p), x = path.extname(p), b = path.basename(p, x); for (let i = 2; i < 10000; i++) { const q = path.join(d, `${b} (${i})${x}`); if (!fs.existsSync(q)) return q; } return p; }

/* ---------- FTP / FTPS（basic-ftp） ---------- */
function ftpBackend(cfg) {
  const ftp = require('basic-ftp');
  let client = null, chain = Promise.resolve();
  const P = path.posix;
  async function conn() {
    if (client && !client.closed) return client;
    client = new ftp.Client(30000);
    await client.access({ host: cfg.host, port: +cfg.port || 21, user: cfg.user || 'anonymous', password: cfg.pass || 'guest', secure: cfg.type === 'ftps' ? true : false, secureOptions: cfg.insecure ? { rejectUnauthorized: false } : undefined });
    return client;
  }
  const q = fn => { const r = chain.then(async () => { try { return await fn(await conn()); } catch (e) { if (/closed|ECONNRESET|not connected/i.test(String(e && e.message))) { try { client && client.close(); } catch {} client = null; return fn(await conn()); } throw e; } }); chain = r.catch(() => {}); return r; };
  const itemOf = (dir, f) => ({ id: P.join(dir, f.name), name: f.name, mimeType: f.isDirectory ? FOLDER : mimeOf(f.name), size: f.isDirectory ? undefined : f.size, modifiedTime: f.modifiedAt ? f.modifiedAt.toISOString() : undefined, parents: [dir] });
  const listRaw = (c, p) => c.list(p).then(a => a.filter(f => f.name !== '.' && f.name !== '..'));
  const B = {
    list: p => q(async c => (await listRaw(c, p)).map(f => itemOf(p, f))),
    async mkdir(dir, name) { const p = P.join(dir, sanitize(name)); await q(c => c.send('MKD ' + p)); return { id: p, name: P.basename(p), mimeType: FOLDER, parents: [dir] }; },
    async rename(p, name) { const t = P.join(P.dirname(p), sanitize(name)); await q(c => c.rename(p, t)); return { id: t }; },
    async move(p, to) { const t = P.join(to, P.basename(p)); await q(c => c.rename(p, t)); return { id: t }; },
    async remove(p, isDir) { await q(async c => { if (isDir === undefined) { const par = await listRaw(c, P.dirname(p)); const me = par.find(f => f.name === P.basename(p)); isDir = me && me.isDirectory; } return isDir ? c.removeDir(p) : c.remove(p); }); },
    read: p => q(async c => { const chunks = []; const w = new Writable({ write(ch, e, cb) { chunks.push(ch); cb(); } }); await c.downloadTo(w, p); return Buffer.concat(chunks); }),
    async write(dir, name, data, overwriteId) { const p = overwriteId || P.join(dir, sanitize(name)); await q(c => c.uploadFrom(Readable.from([toBuf(data)]), p)); return { id: p, name: P.basename(p), mimeType: mimeOf(p), size: toBuf(data).length, parents: [P.dirname(p)] }; },
    close() { try { client && client.close(); } catch {} client = null; },
    sep: '/', join: (a, b) => P.join(a, b), dirname: P.dirname, quota: async () => null,
  };
  return B;
}

/* ---------- SFTP（ssh2-sftp-client） ---------- */
function sftpBackend(cfg) {
  const Client = require('ssh2-sftp-client');
  let client = null, ready = null;
  const P = path.posix;
  async function conn() {
    if (client && ready) return ready.then(() => client);
    client = new Client();
    ready = client.connect({ host: cfg.host, port: +cfg.port || 22, username: cfg.user, password: cfg.pass || undefined, privateKey: cfg.key || undefined, passphrase: cfg.passphrase || undefined, readyTimeout: 20000 });
    client.on && client.on('close', () => { client = null; ready = null; });
    try { await ready; } catch (e) { client = null; ready = null; throw e; }
    return client;
  }
  const itemOf = (dir, f) => ({ id: P.join(dir, f.name), name: f.name, mimeType: f.type === 'd' ? FOLDER : mimeOf(f.name), size: f.type === 'd' ? undefined : f.size, modifiedTime: f.modifyTime ? new Date(f.modifyTime).toISOString() : undefined, parents: [dir] });
  return {
    async list(p) { const c = await conn(); return (await c.list(p)).filter(f => f.name !== '.' && f.name !== '..').map(f => itemOf(p, f)); },
    async mkdir(dir, name) { const c = await conn(); const p = P.join(dir, sanitize(name)); await c.mkdir(p, true); return { id: p, name: P.basename(p), mimeType: FOLDER, parents: [dir] }; },
    async rename(p, name) { const c = await conn(); const t = P.join(P.dirname(p), sanitize(name)); await c.rename(p, t); return { id: t }; },
    async move(p, to) { const c = await conn(); const t = P.join(to, P.basename(p)); await c.rename(p, t); return { id: t }; },
    async remove(p) { const c = await conn(); const t = await c.exists(p); if (t === 'd') await c.rmdir(p, true); else await c.delete(p); },
    async read(p) { const c = await conn(); return c.get(p); },
    async write(dir, name, data, overwriteId) { const c = await conn(); const p = overwriteId || P.join(dir, sanitize(name)); await c.put(toBuf(data), p); return { id: p, name: P.basename(p), mimeType: mimeOf(p), size: toBuf(data).length, parents: [P.dirname(p)] }; },
    close() { try { client && client.end(); } catch {} client = null; ready = null; },
    sep: '/', join: (a, b) => P.join(a, b), dirname: P.dirname, quota: async () => null,
  };
}

/* ---------- WebDAV / Nextcloud（直接用 HTTP） ---------- */
function davBackend(cfg) {
  let base = String(cfg.url || '').trim();
  if (cfg.type === 'nextcloud' && !/remote\.php/.test(base)) base = base.replace(/\/+$/, '') + '/remote.php/dav/files/' + encodeURIComponent(cfg.user) + '/';
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
  if (!base.endsWith('/')) base += '/';
  const u = new URL(base), rootPath = decodeURIComponent(u.pathname);
  const auth = 'Basic ' + Buffer.from(`${cfg.user || ''}:${cfg.pass || ''}`).toString('base64');
  const P = path.posix;
  const urlOf = p => u.origin + P.join(rootPath, p).split('/').map(encodeURIComponent).join('/') + (p.endsWith('/') ? '/' : '');
  async function req(method, p, { body, headers = {}, ok = [200, 201, 204, 207] } = {}) {
    const r = await fetch(urlOf(p), { method, body, headers: { Authorization: auth, ...headers } });
    if (!ok.includes(r.status)) { if (r.status === 401) throw err('帳號或密碼錯誤（401）'); if (r.status === 404) throw err('找不到這個路徑（404）'); if (r.status === 405 && method === 'MKCOL') throw err('已經有同名的檔案或資料夾'); if (r.status === 412) throw err('已經有同名的檔案或資料夾'); throw err(`伺服器回應 ${r.status} ${r.statusText}`); }
    return r;
  }
  const tag = (x, n) => { const m = new RegExp(`<(?:[\\w-]+:)?${n}[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${n}>`, 'i').exec(x); return m ? m[1].trim() : ''; };
  const unesc = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  async function propfind(p, depth) {
    const body = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/><d:quota-available-bytes/><d:quota-used-bytes/></d:prop></d:propfind>';
    const r = await req('PROPFIND', p, { body, headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' } });
    const x = await r.text();
    return x.split(/<(?:[\w-]+:)?response[\s>]/i).slice(1).map(blk => {
      let href = unesc(tag(blk, 'href')); try { href = decodeURIComponent(new URL(href, u.origin).pathname); } catch {}
      const rel = '/' + P.relative(rootPath, href).replace(/^\/+/, '');
      const isDir = /<(?:[\w-]+:)?collection\s*\/?>/i.test(tag(blk, 'resourcetype')) || /collection/i.test(tag(blk, 'resourcetype'));
      const lm = tag(blk, 'getlastmodified');
      return { rel: rel === '/.' ? '/' : rel.replace(/\/$/, '') || '/', isDir, size: +tag(blk, 'getcontentlength') || 0, mtime: lm ? new Date(lm).toISOString() : undefined, ctype: tag(blk, 'getcontenttype'), qa: tag(blk, 'quota-available-bytes'), qu: tag(blk, 'quota-used-bytes') };
    });
  }
  const itemOf = e => ({ id: e.rel, name: P.basename(e.rel), mimeType: e.isDir ? FOLDER : (e.ctype || mimeOf(e.rel)).split(';')[0], size: e.isDir ? undefined : e.size, modifiedTime: e.mtime, parents: [P.dirname(e.rel)] });
  return {
    async list(p) { const all = await propfind(p.endsWith('/') ? p : p + '/', 1); const me = (p.replace(/\/$/, '') || '/'); return all.filter(e => e.rel !== me && e.rel !== '/' || (me !== '/' && e.rel === '/' && false)).filter(e => e.rel !== me).map(itemOf); },
    async mkdir(dir, name) { const p = P.join(dir, sanitize(name)); await req('MKCOL', p + '/', { ok: [201] }); return { id: p, name: P.basename(p), mimeType: FOLDER, parents: [dir] }; },
    async rename(p, name) { const t = P.join(P.dirname(p), sanitize(name)); await req('MOVE', p, { headers: { Destination: urlOf(t), Overwrite: 'F' } }); return { id: t }; },
    async move(p, to) { const t = P.join(to, P.basename(p)); await req('MOVE', p, { headers: { Destination: urlOf(t), Overwrite: 'F' } }); return { id: t }; },
    async copy(p, to, name) { const t = P.join(to, name ? sanitize(name) : P.basename(p)); await req('COPY', p, { headers: { Destination: urlOf(t), Overwrite: 'F', Depth: 'infinity' } }); return { id: t }; },
    async remove(p) { await req('DELETE', p); },
    async read(p) { const r = await req('GET', p, { ok: [200] }); return Buffer.from(await r.arrayBuffer()); },
    async write(dir, name, data, overwriteId) { const p = overwriteId || P.join(dir, sanitize(name)); const b = toBuf(data); await req('PUT', p, { body: b, headers: { 'Content-Type': mimeOf(p) }, ok: [200, 201, 204] }); return { id: p, name: P.basename(p), mimeType: mimeOf(p), size: b.length, parents: [P.dirname(p)] }; },
    async quota() { try { const [e] = await propfind('/', 0); const a = +e.qa, used = +e.qu; if (!(a >= 0) || !(used >= 0)) return used >= 0 ? { limit: null, usage: used } : null; return { limit: a + used, usage: used }; } catch { return null; } },
    close() {}, sep: '/', join: (a, b) => P.join(a, b), dirname: P.dirname,
  };
}

/* ---------- SMB（Windows 直接用 \\主機\共用；macOS 掛載；Linux 用 gio） ---------- */
async function smbRoot(cfg, mountDir) {
  const host = cfg.host.replace(/^\\+|^smb:\/\//i, '').replace(/[\\/].*$/, ''), share = String(cfg.share || '').replace(/^[\\/]+|[\\/]+$/g, '');
  if (!host || !share) throw err('請填入主機與共用資料夾名稱');
  if (isWin) {
    const unc = `\\\\${host}\\${share}`;
    if (cfg.user) { try { await run('net', ['use', unc, cfg.pass || '', '/user:' + cfg.user, '/persistent:no']); } catch (e) { if (!/1219|already|多重連線|已經/.test(e.stderr + e.message)) throw err('無法連到共用資料夾：' + (e.stderr || e.message).trim().slice(0, 200)); } }
    await fsp.readdir(unc + '\\');
    return unc + '\\';
  }
  if (isMac) {
    const mp = path.join(mountDir, crypto.createHash('md5').update(host + '/' + share + '/' + (cfg.user || '')).digest('hex').slice(0, 10));
    await fsp.mkdir(mp, { recursive: true });
    try { await fsp.access(path.join(mp, '.')); const ls = await fsp.readdir(mp); if (ls.length) return mp; } catch {}
    const cred = cfg.user ? `${encodeURIComponent(cfg.user)}${cfg.pass ? ':' + encodeURIComponent(cfg.pass) : ''}@` : 'guest@';
    try { await run('/sbin/mount_smbfs', ['-N', `//${cred}${host}/${encodeURIComponent(share)}`, mp]); } catch (e) { throw err('無法掛載共用資料夾：' + (e.stderr || e.message).trim().slice(0, 200)); }
    return mp;
  }
  try { await run('gio', ['mount', `smb://${cfg.user ? encodeURIComponent(cfg.user) + '@' : ''}${host}/${share}`], { input: (cfg.pass || '') + '\n' }); } catch {}
  const g = `/run/user/${process.getuid()}/gvfs/smb-share:server=${host.toLowerCase()},share=${share.toLowerCase()}`;
  if (!fs.existsSync(g)) throw err('無法連到共用資料夾（Linux 需要安裝 gvfs-smb）');
  return g;
}

/* ---------- 分享伺服器：HTTP ---------- */
function lanUrls(port, proto) { const out = []; for (const [n, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(`${proto}://${a.address}:${port}/`); return out.length ? out : [`${proto}://127.0.0.1:${port}/`]; }
function inside(root, p) { const r = path.resolve(root), q = path.resolve(p); return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep); }
const hesc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtSize(b) { if (b == null) return ''; if (b < 1024) return b + ' B'; const u = ['KB', 'MB', 'GB', 'TB']; let i = -1; do { b /= 1024; i++; } while (b >= 1024 && i < 3); return (b < 10 ? b.toFixed(1) : Math.round(b)) + ' ' + u[i]; }
function startHttp({ root, port, user, pass, readonly }) {
  const need = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const srv = http.createServer(async (req, res) => {
    try {
      const a = req.headers.authorization || '';
      const ok = a.length === need.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(need));
      if (!ok) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="CloudExplorer", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('需要帳號與密碼'); }
      const url = new URL(req.url, 'http://x'); const rel = decodeURIComponent(url.pathname);
      const p = path.join(root, rel);
      if (!inside(root, p)) { res.writeHead(403); return res.end('Forbidden'); }
      if (req.method === 'PUT') {
        if (readonly) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('唯讀分享，不能上傳'); }
        if (!fs.existsSync(path.dirname(p)) || !inside(root, path.dirname(p))) { res.writeHead(404); return res.end(); }
        const target = uniq(p); const w = fs.createWriteStream(target, { flags: 'wx' });
        req.pipe(w); w.on('finish', () => { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ name: path.basename(target) })); }); w.on('error', e => { res.writeHead(500); res.end(friendly(e)); });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      const st = await fsp.stat(p);
      if (st.isDirectory()) {
        if (!url.pathname.endsWith('/')) { res.writeHead(301, { Location: url.pathname + '/' }); return res.end(); }
        const ents = (await fsp.readdir(p, { withFileTypes: true })).filter(d => !d.name.startsWith('.'));
        const rows = await Promise.all(ents.map(async d => { let s = null; try { s = await fsp.stat(path.join(p, d.name)); } catch {} return { n: d.name, dir: s && s.isDirectory(), size: s && s.size, m: s && s.mtime }; }));
        rows.sort((x, y) => (y.dir - x.dir) || x.n.localeCompare(y.n, 'zh-Hant', { numeric: true }));
        const crumbs = rel.split('/').filter(Boolean); let acc = '/';
        const html = `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${hesc(path.basename(p) || '分享資料夾')}</title><style>body{font:15px/1.5 system-ui,"Microsoft JhengHei","PingFang TC",sans-serif;margin:0;color:#141a2b;background:#f4f6fb}header{background:#0b1433;color:#fff;padding:14px 18px;font-weight:700}main{max-width:960px;margin:0 auto;padding:14px}nav a{color:#3b4fd8}table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden}td{padding:10px 12px;border-bottom:1px solid #e2e6ef}td:nth-child(2),td:nth-child(3){color:#5d667a;white-space:nowrap;text-align:right;font-size:13px}a{text-decoration:none;color:#141a2b}a:hover{text-decoration:underline}.up{margin:12px 0;padding:14px;border:2px dashed #b9c3ff;border-radius:10px;background:#fff}</style></head><body><header>雲端檔案總管・分享資料夾</header><main><nav><a href="/">分享根目錄</a>${crumbs.map(c => { acc += encodeURIComponent(c) + '/'; return ` / <a href="${acc}">${hesc(c)}</a>`; }).join('')}</nav>${readonly ? '' : '<div class="up">上傳檔案到這裡：<input type="file" id="f" multiple> <span id="s"></span></div>'}<table>${rel !== '/' ? '<tr><td><a href="../">⬆ 上一層</a></td><td></td><td></td></tr>' : ''}${rows.map(r => `<tr><td><a href="${encodeURIComponent(r.n)}${r.dir ? '/' : ''}">${r.dir ? '📁' : '📄'} ${hesc(r.n)}</a></td><td>${r.dir ? '' : fmtSize(r.size)}</td><td>${r.m ? r.m.toLocaleString('zh-TW') : ''}</td></tr>`).join('')}</table></main>${readonly ? '' : `<script>f.onchange=async()=>{for(const x of f.files){s.textContent='上傳中：'+x.name;const r=await fetch(encodeURIComponent(x.name),{method:'PUT',body:x});if(!r.ok){s.textContent='上傳失敗：'+x.name;return}}location.reload()}</script>`}</body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(req.method === 'HEAD' ? undefined : html);
      }
      const total = st.size, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      const hdr = { 'Content-Type': mimeOf(p), 'Accept-Ranges': 'bytes', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(path.basename(p))}` };
      if (range) { let s = range[1] === '' ? total - +range[2] : +range[1], e = range[1] !== '' && range[2] !== '' ? +range[2] : total - 1; s = Math.max(0, s); e = Math.min(total - 1, e); if (s > e) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); return res.end(); } res.writeHead(206, { ...hdr, 'Content-Range': `bytes ${s}-${e}/${total}`, 'Content-Length': e - s + 1 }); if (req.method === 'HEAD') return res.end(); return fs.createReadStream(p, { start: s, end: e }).pipe(res); }
      res.writeHead(200, { ...hdr, 'Content-Length': total }); if (req.method === 'HEAD') return res.end(); fs.createReadStream(p).pipe(res);
    } catch (e) { if (!res.headersSent) { res.writeHead(e.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' }); } res.end(friendly(e)); }
  });
  return new Promise((ok, no) => { srv.once('error', no); srv.listen(port, '0.0.0.0', () => ok(srv)); });
}

/* ---------- 分享伺服器：FTP（被動模式） ---------- */
function startFtp({ root, port, user, pass, readonly, pasvRange = [50000, 50100] }) {
  const sessions = new Set();
  const srv = net.createServer(sock => {
    sessions.add(sock); sock.setEncoding('utf8');
    let authed = false, uname = '', cwd = '/', pasv = null, pasvSock = null, pasvWait = [], rnfr = null, restAt = 0;
    const reply = (c, m) => { try { sock.write(`${c} ${m}\r\n`); } catch {} };
    const abs = p => { const v = path.posix.resolve(cwd, p || '.'); const real = path.join(root, v); if (!inside(root, real)) throw err('outside'); return { v, real }; };
    const dataConn = () => new Promise((ok, no) => { if (pasvSock) { const s = pasvSock; pasvSock = null; return ok(s); } if (!pasv) return no(err('no pasv')); pasvWait.push(ok); setTimeout(() => no(err('timeout')), 15000); });
    const closePasv = () => { if (pasv) { try { pasv.close(); } catch {} pasv = null; } };
    const lsLine = (n, s) => { const d = s.mtime, mon = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[d.getMonth()]; const t = (Date.now() - d) < 180 * 864e5 ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ' ' + d.getFullYear(); return `${s.isDirectory() ? 'd' : '-'}rw-r--r-- 1 owner group ${String(s.size).padStart(12)} ${mon} ${String(d.getDate()).padStart(2)} ${t} ${n}`; };
    reply(220, 'CloudExplorer FTP ready');
    let buf = '';
    sock.on('data', async chunk => {
      buf += chunk; let i;
      while ((i = buf.indexOf('\r\n')) >= 0 || (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + (buf[i] === '\r' ? 2 : 1));
        const sp = line.indexOf(' '), cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase(), arg = sp < 0 ? '' : line.slice(sp + 1);
        try { await handle(cmd, arg); } catch (e) { reply(550, e.message === 'outside' ? 'Permission denied' : friendly(e)); }
      }
    });
    sock.on('close', () => { sessions.delete(sock); closePasv(); });
    sock.on('error', () => {});
    async function handle(cmd, arg) {
      if (cmd === 'USER') { uname = arg; return reply(331, 'Password required'); }
      if (cmd === 'PASS') { if (uname === user && arg === pass) { authed = true; return reply(230, 'Logged in'); } return reply(530, 'Login incorrect'); }
      if (cmd === 'QUIT') { reply(221, 'Bye'); return sock.end(); }
      if (cmd === 'FEAT') { sock.write('211-Features\r\n UTF8\r\n SIZE\r\n MDTM\r\n EPSV\r\n PASV\r\n REST STREAM\r\n211 End\r\n'); return; }
      if (cmd === 'OPTS') return reply(200, 'OK');
      if (cmd === 'SYST') return reply(215, 'UNIX Type: L8');
      if (cmd === 'NOOP') return reply(200, 'OK');
      if (!authed) return reply(530, 'Please login');
      if (cmd === 'PWD' || cmd === 'XPWD') return reply(257, `"${cwd.replace(/"/g, '""')}"`);
      if (cmd === 'CWD' || cmd === 'XCWD') { const { v, real } = abs(arg); if ((await fsp.stat(real)).isDirectory()) { cwd = v; return reply(250, 'OK'); } return reply(550, 'Not a directory'); }
      if (cmd === 'CDUP') { cwd = path.posix.dirname(cwd); return reply(250, 'OK'); }
      if (cmd === 'TYPE' || cmd === 'MODE' || cmd === 'STRU') return reply(200, 'OK');
      if (cmd === 'REST') { restAt = +arg || 0; return reply(350, 'OK'); }
      if (cmd === 'PASV' || cmd === 'EPSV') {
        closePasv();
        const srvP = net.createServer(s => { srvP.close(); pasv = null; const w = pasvWait.shift(); if (w) w(s); else pasvSock = s; });
        let p0 = pasvRange[0]; await new Promise((ok, no) => { const tryP = () => { srvP.once('error', e => { if (e.code === 'EADDRINUSE' && p0 < pasvRange[1]) { p0++; tryP(); } else no(e); }); srvP.listen(p0, '0.0.0.0', ok); }; tryP(); });
        pasv = srvP; const pp = srvP.address().port;
        if (cmd === 'EPSV') return reply(229, `Entering Extended Passive Mode (|||${pp}|)`);
        const ip = (sock.localAddress || '127.0.0.1').replace(/^::ffff:/, '').split('.');
        return reply(227, `Entering Passive Mode (${ip.join(',')},${pp >> 8},${pp & 255})`);
      }
      if (cmd === 'LIST' || cmd === 'NLST' || cmd === 'MLSD') {
        const a = arg.replace(/^-\w+\s*/, ''); const { real } = abs(a || '.');
        const names = (await fsp.readdir(real)).filter(n => !n.startsWith('.'));
        const lines = [];
        for (const n of names) { try { const s = await fsp.stat(path.join(real, n)); lines.push(cmd === 'NLST' ? n : cmd === 'MLSD' ? `type=${s.isDirectory() ? 'dir' : 'file'};size=${s.size};modify=${s.mtime.toISOString().replace(/[-:T]/g, '').slice(0, 14)}; ${n}` : lsLine(n, s)); } catch {} }
        reply(150, 'Opening data connection'); const d = await dataConn(); d.end(lines.join('\r\n') + (lines.length ? '\r\n' : ''), 'utf8'); d.on('close', () => reply(226, 'Transfer complete')); return;
      }
      if (cmd === 'SIZE') { const { real } = abs(arg); return reply(213, String((await fsp.stat(real)).size)); }
      if (cmd === 'MDTM') { const { real } = abs(arg); return reply(213, (await fsp.stat(real)).mtime.toISOString().replace(/[-:T]/g, '').slice(0, 14)); }
      if (cmd === 'RETR') { const { real } = abs(arg); await fsp.access(real); reply(150, 'Opening data connection'); const d = await dataConn(); const r = fs.createReadStream(real, { start: restAt }); restAt = 0; r.pipe(d); d.on('close', () => reply(226, 'Transfer complete')); r.on('error', () => { d.destroy(); }); return; }
      if (readonly && ['STOR', 'APPE', 'DELE', 'MKD', 'XMKD', 'RMD', 'XRMD', 'RNFR', 'RNTO'].includes(cmd)) return reply(550, 'Read-only share');
      if (cmd === 'STOR' || cmd === 'APPE') { const { real } = abs(arg); reply(150, 'Ready'); const d = await dataConn(); const w = fs.createWriteStream(real, { flags: cmd === 'APPE' ? 'a' : 'w' }); d.pipe(w); w.on('finish', () => reply(226, 'Transfer complete')); w.on('error', e => reply(550, friendly(e))); return; }
      if (cmd === 'DELE') { const { real } = abs(arg); await fsp.unlink(real); return reply(250, 'Deleted'); }
      if (cmd === 'MKD' || cmd === 'XMKD') { const { v, real } = abs(arg); await fsp.mkdir(real); return reply(257, `"${v}" created`); }
      if (cmd === 'RMD' || cmd === 'XRMD') { const { real } = abs(arg); await fsp.rm(real, { recursive: true }); return reply(250, 'Removed'); }
      if (cmd === 'RNFR') { rnfr = abs(arg).real; await fsp.access(rnfr); return reply(350, 'Ready'); }
      if (cmd === 'RNTO') { if (!rnfr) return reply(503, 'RNFR first'); const { real } = abs(arg); await fsp.rename(rnfr, real); rnfr = null; return reply(250, 'Renamed'); }
      return reply(502, 'Command not implemented');
    }
  });
  return new Promise((ok, no) => { srv.once('error', no); srv.listen(port, '0.0.0.0', () => { srv._sessions = sessions; ok(srv); }); });
}

/* ================= 對外介面 ================= */
module.exports = function createNative(opts = {}) {
  const { trashItem = p => fsp.rm(p, { recursive: true }), openPath = async () => '', showItem = () => {}, pickFolder = async () => null, getPath = n => ({ home: os.homedir(), desktop: path.join(os.homedir(), 'Desktop'), documents: path.join(os.homedir(), 'Documents'), downloads: path.join(os.homedir(), 'Downloads'), pictures: path.join(os.homedir(), 'Pictures'), music: path.join(os.homedir(), 'Music'), videos: path.join(os.homedir(), isMac ? 'Movies' : 'Videos') }[n]), encrypt = s => Buffer.from(s, 'utf8').toString('base64'), decrypt = s => Buffer.from(s, 'base64').toString('utf8'), dataDir = path.join(os.tmpdir(), 'cloud-explorer-data') } = opts;
  fs.mkdirSync(dataDir, { recursive: true });
  const connFile = path.join(dataDir, 'connections.json');
  let conns = {};
  try { conns = JSON.parse(fs.readFileSync(connFile, 'utf8')); } catch {}
  const saveConns = () => fs.writeFileSync(connFile, JSON.stringify(conns, null, 1));
  const backends = new Map();
  const servers = {};
  const local = fsBackend();
  const mountDir = path.join(dataDir, 'smb');

  function cfgOf(id) { const c = conns[id]; if (!c) throw err('找不到這個網路位置，請重新新增'); return { ...c.cfg, pass: c.secret ? decrypt(c.secret) : '' }; }
  async function backend(conn) {
    if (!conn || conn === 'local') return local;
    if (backends.has(conn)) return backends.get(conn);
    const cfg = cfgOf(conn); let b;
    if (cfg.type === 'ftp' || cfg.type === 'ftps') b = ftpBackend(cfg);
    else if (cfg.type === 'sftp') b = sftpBackend(cfg);
    else if (cfg.type === 'webdav' || cfg.type === 'nextcloud') b = davBackend(cfg);
    else if (cfg.type === 'smb') { const root = await smbRoot(cfg, mountDir); b = { ...fsBackend(), root }; }
    else throw err('不支援的連線類型');
    backends.set(conn, b); return b;
  }
  const rootOf = (conn, b) => (!conn || conn === 'local') ? '::pc' : b && b.root ? b.root : (conns[conn] && conns[conn].cfg.path) || '/';
  const labelOf = cfg => ({ ftp: 'FTP', ftps: 'FTPS', sftp: 'SFTP', smb: 'SMB', webdav: 'WebDAV', nextcloud: 'Nextcloud' }[cfg.type] || cfg.type) + '・' + (cfg.type === 'webdav' || cfg.type === 'nextcloud' ? String(cfg.url || '').replace(/^https?:\/\//, '').replace(/\/remote\.php.*$/, '').replace(/\/$/, '') : (cfg.user ? cfg.user + '@' : '') + cfg.host + (cfg.share ? '/' + cfg.share : ''));

  async function drives() {
    const out = [];
    if (isWin) {
      let list = [];
      try { const j = JSON.parse(await run('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress'])); list = Array.isArray(j) ? j : [j]; } catch { for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(l + ':\\')) list.push({ DeviceID: l + ':', DriveType: 3 }); }
      for (const d of list) { const p = d.DeviceID + '\\'; const kind = d.DriveType === 2 ? 'usb' : d.DriveType === 4 ? 'net' : d.DriveType === 5 ? 'cd' : 'disk'; if (kind === 'cd' && !d.Size) continue; out.push({ path: p, label: `${d.VolumeName || ({ usb: '卸除式磁碟', net: '網路磁碟機', cd: '光碟機', disk: '本機磁碟' })[kind]} (${d.DeviceID})`, kind, total: +d.Size || null, free: +d.FreeSpace || null }); }
    } else {
      const add = async (p, label, kind) => { try { const s = await fsp.statfs(p); out.push({ path: p, label, kind, total: s.blocks * s.bsize, free: s.bavail * s.bsize }); } catch {} };
      await add('/', isMac ? 'Macintosh HD' : '系統磁碟 (/)', 'disk');
      const vols = isMac ? '/Volumes' : fs.existsSync(`/media/${os.userInfo().username}`) ? `/media/${os.userInfo().username}` : '/media';
      try { for (const n of await fsp.readdir(vols)) { const p = path.join(vols, n); try { const real = await fsp.realpath(p); if (real === '/') continue; } catch {} await add(p, n, 'usb'); } } catch {}
    }
    return out;
  }
  const driveItems = ds => ds.map(d => ({ id: d.path, name: d.label, mimeType: FOLDER, parents: ['::pc'], _drive: d.kind, _total: d.total, _free: d.free, size: undefined }));

  async function search(b, start, q, max = 500) {
    q = String(q || '').toLowerCase(); const out = []; const queue = [start]; let n = 0;
    while (queue.length && out.length < max && n < 3000) { const dir = queue.shift(); n++; let items = []; try { items = await b.list(dir); } catch { continue; } for (const it of items) { if (it.name.toLowerCase().includes(q)) out.push(it); if (it.mimeType === FOLDER && !it.name.startsWith('.') && !/^(node_modules|\$RECYCLE\.BIN|System Volume Information|AppData|Library)$/i.test(it.name)) queue.push(it.id); } }
    return out;
  }
  async function scan(b, start, max = 6000) { const out = []; const queue = [start]; let n = 0; while (queue.length && out.length < max && n < 800) { const dir = queue.shift(); n++; let items = []; try { items = await b.list(dir); } catch { continue; } for (const it of items) { out.push(it); if (it.mimeType === FOLDER && !it.name.startsWith('.') && !/^(node_modules|\$RECYCLE\.BIN|System Volume Information)$/i.test(it.name)) queue.push(it.id); } } return out; }
  async function copyAcross(b, src, to, name, isDir) {
    if (b.copy) return b.copy(src, to, name);
    if (isDir) { const d = await b.mkdir(to, name || path.posix.basename(src)); for (const k of await b.list(src)) await copyAcross(b, k.id, d.id, null, k.mimeType === FOLDER); return d; }
    return b.write(to, name || path.posix.basename(src), await b.read(src));
  }
  async function tempScan() {
    const root = os.tmpdir(), cutoff = Date.now() - 864e5, files = []; let bytes = 0;
    const walk = async (d, depth) => { if (depth > 4 || files.length > 20000) return; let ents = []; try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; } for (const e of ents) { const p = path.join(d, e.name); if (p.startsWith(dataDir)) continue; try { const s = await fsp.lstat(p); if (e.isDirectory()) await walk(p, depth + 1); else if (s.mtimeMs < cutoff) { files.push(p); bytes += s.size; } } catch {} } };
    await walk(root, 0); return { root, files, bytes };
  }

  const ops = {
    async info() { return { platform: process.platform, version: opts.version || '1.0.0', paths: { home: getPath('home'), desktop: getPath('desktop'), documents: getPath('documents'), downloads: getPath('downloads'), pictures: getPath('pictures'), music: getPath('music'), videos: getPath('videos') }, conns: Object.entries(conns).map(([id, c]) => ({ id, label: c.label, name: c.name, type: c.cfg.type, root: c.cfg.path || '/' })) }; },
    async drives() { return drives(); },
    async list({ conn, path: p }) { const b = await backend(conn); if ((!conn || conn === 'local') && p === '::pc') return driveItems(await drives()); return b.list(p === '::root' ? rootOf(conn, b) : p); },
    async root({ conn }) { const b = await backend(conn); return rootOf(conn, b); },
    async mkdir({ conn, path: p, name }) { return (await backend(conn)).mkdir(p, name); },
    async rename({ conn, path: p, name }) { return (await backend(conn)).rename(p, name); },
    async move({ conn, path: p, to }) { return (await backend(conn)).move(p, to); },
    async copy({ conn, path: p, to, name, isDir }) { return copyAcross(await backend(conn), p, to, name, isDir); },
    async trash({ conn, path: p, isDir }) { const b = await backend(conn); if (!conn || conn === 'local' || b.root) { await trashItem(p); return true; } await b.remove(p, isDir); return true; },
    async read({ conn, path: p }) { return (await backend(conn)).read(p); },
    async write({ conn, dir, name, data, overwrite }) { return (await backend(conn)).write(dir, name, data, overwrite || null); },
    async search({ conn, path: p, q }) { const b = await backend(conn); const start = (!conn || conn === 'local') && (!p || p === '::pc') ? getPath('home') : p; return search(b, start, q); },
    async scan({ conn, path: p, max }) { const b = await backend(conn); const start = (!conn || conn === 'local') && (!p || p === '::pc') ? getPath('home') : p || rootOf(conn, b); return scan(b, start, max); },
    async quota({ conn, path: p }) { const b = await backend(conn); return b.quota((!conn || conn === 'local') ? (p && p !== '::pc' ? p : getPath('home')) : (b.root || '/')); },
    async open({ path: p }) { const e = await openPath(p); if (e) throw err(e); return true; },
    async reveal({ path: p }) { showItem(p); return true; },
    async pickFolder() { return pickFolder(); },
    async addConn(cfg) {
      cfg = { ...cfg }; const pass = cfg.pass || ''; delete cfg.pass;
      if (!cfg.type) throw err('請選擇連線類型');
      if (cfg.type === 'webdav' || cfg.type === 'nextcloud') { if (!cfg.url) throw err('請填入網址'); } else if (!cfg.host) throw err('請填入主機位址');
      if (cfg.type === 'smb' && !cfg.share) throw err('請填入共用資料夾名稱');
      const id = 'n' + crypto.randomBytes(5).toString('hex');
      conns[id] = { cfg, secret: pass ? encrypt(pass) : '', label: labelOf(cfg), name: cfg.name || '' };
      try { const b = await backend(id); await b.list(rootOf(id, b)); } catch (e) { const b = backends.get(id); if (b && b.close) b.close(); backends.delete(id); delete conns[id]; throw err('無法連線：' + friendly(e)); }
      saveConns(); return { id, label: conns[id].label, name: conns[id].name, type: cfg.type, root: rootOf(id, backends.get(id)) };
    },
    async removeConn({ id }) { const b = backends.get(id); if (b && b.close) b.close(); backends.delete(id); delete conns[id]; saveConns(); return true; },
    async serverStart({ type, root, port, user, pass, readonly }) {
      if (!root || !fs.existsSync(root)) throw err('請先選擇要分享的資料夾');
      if (!user || !pass || pass.length < 4) throw err('請設定帳號與至少 4 個字元的密碼');
      if (servers[type]) await ops.serverStop({ type });
      port = +port || (type === 'ftp' ? 2121 : 8080);
      const srv = type === 'ftp' ? await startFtp({ root, port, user, pass, readonly }) : await startHttp({ root, port, user, pass, readonly });
      servers[type] = { srv, root, port, user, readonly, urls: lanUrls(port, type === 'ftp' ? 'ftp' : 'http') };
      return ops.serverStatus();
    },
    async serverStop({ type }) { const s = servers[type]; if (!s) return ops.serverStatus(); delete servers[type]; if (s.srv._sessions) for (const x of s.srv._sessions) x.destroy(); s.srv.closeAllConnections && s.srv.closeAllConnections(); await new Promise(r => s.srv.close(() => r())); return ops.serverStatus(); },
    async serverStatus() { const o = {}; for (const [k, s] of Object.entries(servers)) o[k] = { root: s.root, port: s.port, user: s.user, readonly: s.readonly, urls: s.urls }; return o; },
    async cleanScan() { const r = await tempScan(); return { root: r.root, count: r.files.length, bytes: r.bytes }; },
    async cleanRun() { const r = await tempScan(); let n = 0, b = 0; for (const f of r.files) { try { const s = await fsp.stat(f); await fsp.unlink(f); n++; b += s.size; } catch {} } return { count: n, bytes: b }; },
  };
  return {
    async call(op, args) { const f = ops[op]; if (!f) throw err('未知的操作'); try { return await f(args || {}); } catch (e) { throw err(friendly(e)); } },
    ops, stopAll: async () => { for (const t of Object.keys(servers)) await ops.serverStop({ type: t }); for (const b of backends.values()) b.close && b.close(); },
  };
};
module.exports._internals = { startFtp, startHttp, davBackend, ftpBackend, fsBackend };
