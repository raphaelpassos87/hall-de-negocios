/* Hall de Negócios · backend próprio (Supabase) com a mesma interface que a página usa no Claude:
   claude.use("db") → coleções/documentos; claude.use("user") → id e admin; claude.use("assets") → upload de vídeo.
   Configure window.HN_CFG = { url, anonKey } antes deste arquivo. */
(function () {
  const cfg = window.HN_CFG || {};
  if (!window.supabase || !cfg.url || !cfg.anonKey) { console.warn("Hall: Supabase não configurado"); return; }
  const sb = window.supabase.createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
  window.HN_SB = sb;
  let session = null, admin = false;
  const ready = (async () => {
    try { const r = await sb.auth.getSession(); session = r.data.session; } catch (e) {}
    if (session) { try { const { data } = await sb.rpc("is_admin"); admin = !!data; } catch (e) {} }
  })();
  sb.auth.onAuthStateChange((ev, s) => { const before = session && session.user.id, after = s && s.user.id; session = s; if (before !== after && ev !== "INITIAL_SESSION" && ev !== "TOKEN_REFRESHED") location.reload(); });

  const uid = () => (session ? session.user.id : null);
  const snapDoc = (id, data) => ({ id, exists: data != null, data: () => (data == null ? undefined : JSON.parse(JSON.stringify(data))) });
  const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  // ---------- consultas ----------
  function Query(col, opts) { this.col = col; this.o = opts || { where: [], order: null, lim: null }; }
  Query.prototype.where = function (f, op, v) { if (op !== "==") throw new Error("only =="); return new Query(this.col, { ...this.o, where: [...this.o.where, [f, v]] }); };
  Query.prototype.orderBy = function (f, dir) { return new Query(this.col, { ...this.o, order: [f, dir === "desc"] }); };
  Query.prototype.limit = function (n) { return new Query(this.col, { ...this.o, lim: n }); };
  Query.prototype._fetch = async function () {
    let q = sb.from("docs").select("id,data").eq("col", this.col);
    for (const [f, v] of this.o.where) q = q.eq("data->>" + f, String(v));
    if (this.o.order) q = q.order("data->" + this.o.order[0], { ascending: !this.o.order[1], nullsFirst: false });
    q = q.limit(this.o.lim || 1000);
    const { data, error } = await q; if (error) throw error;
    const docs = (data || []).map(r => snapDoc(r.id, r.data));
    return { docs, size: docs.length, empty: !docs.length, forEach: fn => docs.forEach(fn) };
  };
  Query.prototype.get = function () { return this._fetch(); };
  Query.prototype.onSnapshot = function (next, err) { return live(this.col, () => this._fetch(), next, err); };
  Query.prototype.doc = function (id) { return new Doc(this.col, id || genId()); };
  Query.prototype.add = async function (data) { const d = new Doc(this.col, genId()); await d.set(data); return d; };

  // ---------- documentos ----------
  function Doc(col, id) { this.col = col; this.id = id; this.path = col + "/" + id; }
  Doc.prototype.get = async function () { const { data, error } = await sb.from("docs").select("data").eq("col", this.col).eq("id", this.id).maybeSingle(); if (error) throw error; return snapDoc(this.id, data ? data.data : null); };
  Doc.prototype.set = async function (data) { await ready; const row = { col: this.col, id: this.id, data }; const { error } = await sb.from("docs").upsert(row, { onConflict: "col,id" }); if (error) throw error; bump(this.col); };
  Doc.prototype.update = async function (patch) { const cur = await this.get(); if (!cur.exists) throw new Error("not_found"); const data = { ...cur.data(), ...patch }; const { error } = await sb.from("docs").update({ data }).eq("col", this.col).eq("id", this.id); if (error) throw error; bump(this.col); };
  Doc.prototype.delete = async function () { const { error } = await sb.from("docs").delete().eq("col", this.col).eq("id", this.id); if (error) throw error; bump(this.col); };
  Doc.prototype.onSnapshot = function (next, err) { return live(this.col, () => this.get(), next, err); };

  // ---------- tempo real: Supabase Realtime + recarga da consulta ----------
  const subs = {};
  function bump(col) { (subs[col] || []).forEach(f => f()); }
  let chan = null;
  function ensureChannel() {
    if (chan) return; chan = sb.channel("hn-docs").on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => { const c = (p.new && p.new.col) || (p.old && p.old.col); if (c) bump(c); else Object.keys(subs).forEach(bump); }).subscribe();
  }
  function live(col, fetch, next, err) {
    let alive = true, t = null;
    const run = () => { clearTimeout(t); t = setTimeout(async () => { if (!alive) return; try { next(await fetch()); } catch (e) { err && err(e); } }, 120); };
    (subs[col] = subs[col] || []).push(run); ensureChannel(); run();
    const poll = setInterval(run, 60000);
    return () => { alive = false; clearInterval(poll); subs[col] = (subs[col] || []).filter(f => f !== run); };
  }

  const db = { collection: c => new Query(c), doc: p => { const [c, id] = String(p).split("/"); return new Doc(c, id); } };
  const user = { id: async () => { await ready; return uid(); }, canEdit: async () => { await ready; return admin; } };
  const assets = {
    upload: async blob => { await ready; if (!admin) throw new Error("not_granted"); const ext = (blob.type.split("/")[1] || "bin").replace(/[^a-z0-9]/g, ""); const name = genId() + "." + ext; const { error } = await sb.storage.from("assets").upload(name, blob, { contentType: blob.type, upsert: false }); if (error) throw error; const url = sb.storage.from("assets").getPublicUrl(name).data.publicUrl; return { id: url, url, sizeBytes: blob.size, contentType: blob.type }; }
  };
  window.claude = { use: async name => { await ready; return name === "db" ? db : name === "user" ? user : name === "assets" ? (admin ? assets : null) : null; } };

  // ---------- login por código no e-mail ----------
  window.HN_AUTH = {
    get signedIn() { return !!session; },
    email: () => (session && session.user.email) || "",
    sendCode: async email => { const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: location.origin + location.pathname } }); if (error) throw error; },
    verify: async (email, token) => { const { error } = await sb.auth.verifyOtp({ email, token, type: "email" }); if (error) throw error; },
    signOut: async () => { await sb.auth.signOut(); }
  };
})();
