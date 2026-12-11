// Follow Up Boss → Kaizen HQ: every new lead in Follow Up Boss is posted to a chosen channel.
//
// How it works:
//  1. An admin pastes their Follow Up Boss API key in Settings → Integrations.
//  2. Kaizen HQ registers a "peopleCreated" webhook with Follow Up Boss that points to
//     /hooks/fub/<secret> on this server (the secret makes the URL unguessable).
//  3. When Follow Up Boss calls it, we look up the new person(s) with the API key and post a
//     summary to the channel as the "Follow Up Boss" bot, @mentioning the assigned agent.

const crypto = require('crypto');
const { tzEpoch } = require('./tasks');

const FUB_API = process.env.FUB_API_URL || 'https://api.followupboss.com/v1'; // override only for testing
const SYSTEM_NAME = 'KaizenHQ';

// What the team does first for each kind of lead. Editable in Settings → Integrations.
// {name}, {first} and {address} are filled in from the lead.
const DEFAULT_PLAYBOOKS = {
  seller: { pin: true, steps: ['Call {first} within 5 minutes', 'Prepare CMA for {address}', 'Book the listing appointment'] },
  buyer: { pin: false, steps: ['Call {first} within 5 minutes', 'Send matching listings'] },
  other: { pin: false, steps: ['Call {first} within 5 minutes'] },
};
const TYPE_LABEL = { seller: '🏡 New SELLER lead', buyer: '🔑 New BUYER lead', other: '🆕 New lead' };

function mountIntegrations(app, core) {
  const cfg = () => (core.db.integrations = core.db.integrations || {}).fub || null;
  const setCfg = (v) => { core.db.integrations = core.db.integrations || {}; core.db.integrations.fub = v; core.save(); };

  async function fub(path, { method = 'GET', body, apiKey, systemKey } = {}) {
    const c = cfg() || {};
    const key = apiKey || c.apiKey;
    const sysKey = systemKey !== undefined ? systemKey : c.systemKey;
    const headers = {
      Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'),
      Accept: 'application/json',
      'X-System': SYSTEM_NAME,
    };
    if (sysKey) headers['X-System-Key'] = sysKey;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(FUB_API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.errorMessage || data?.message || data?.error || text || res.statusText;
      const err = new Error(`Follow Up Boss said: ${msg} (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // The bot user that posts lead alerts.
  function fubBot() {
    let bot = Object.values(core.db.users).find((u) => u.isBot && u.integration === 'fub' && !u.disabled);
    if (!bot) {
      const id = crypto.randomBytes(9).toString('base64url');
      bot = { id, name: 'Follow Up Boss', email: '', title: 'Lead alerts', color: '#1f1f1f', isBot: true, integration: 'fub', lastRead: {}, createdAt: Date.now() };
      core.db.users[id] = bot;
      core.save();
      core.io().emit('user:new', core.publicUser(bot));
    }
    return bot;
  }

  const clean = (s) => String(s || '').replace(/[*_`~]/g, '').trim();

  const playbooks = () => {
    const saved = cfg()?.playbooks || {};
    return Object.fromEntries(Object.entries(DEFAULT_PLAYBOOKS).map(([k, d]) => [k, { ...d, ...(saved[k] || {}) }]));
  };

  // Seller, buyer or other, based on the inquiry type, tags, source and stage in Follow Up Boss.
  function classify(p, events) {
    const hay = [...events.map((e) => `${e.type || ''} ${e.description || ''}`), ...(p.tags || []), p.source, p.stage, p.type]
      .filter(Boolean).join(' ').toLowerCase();
    if (/seller|selling|sell my|home ?value|valuation|cma|what'?s my home worth|listing appointment|list my/.test(hay)) return 'seller';
    if (/buyer|buying|property inquiry|viewed property|saved property|showing|pre-?approv|first.?time/.test(hay)) return 'buyer';
    return 'other';
  }

  function addressOf(a) {
    if (!a) return '';
    return [a.street, a.city, a.state || a.province].filter(Boolean).map(clean).join(', ');
  }

  function buildLead(p, events, { test = false } = {}) {
    const type = classify(p, events);
    const ev = events.find((e) => e.property || e.message) || events[0] || {};
    const name = clean(p.name || [p.firstName, p.lastName].filter(Boolean).join(' ')) || 'New contact';
    const first = clean(p.firstName) || name.split(' ')[0];
    const propertyAddr = addressOf(ev.property);
    const homeAddr = addressOf((p.addresses || [])[0]);
    // For sellers, the property they asked about is usually their own home.
    const address = type === 'seller' ? (propertyAddr || homeAddr) : homeAddr;
    const phone = (p.phones || []).map((x) => x.value).filter(Boolean)[0];
    const email = (p.emails || []).map((x) => x.value).filter(Boolean)[0];

    const lines = [];
    if (test) lines.push('🧪 _Test: this is your most recent Follow Up Boss contact._');
    lines.push(`**${TYPE_LABEL[type]}: ${name}**`);
    const contact = [phone && `📞 ${phone}`, email && `✉️ ${email}`].filter(Boolean).join('  ·  ');
    if (contact) lines.push(contact);
    if (type === 'seller') lines.push(address ? `🏠 Property: **${address}**` : '🏠 Property: _no address given. Ask on the first call_');
    else if (propertyAddr) lines.push(`🏠 Interested in: ${propertyAddr}${ev.property?.price ? ` ($${Number(ev.property.price).toLocaleString('en-CA')})` : ''}`);
    if (type !== 'seller' && homeAddr) lines.push(`📍 ${homeAddr}`);
    const meta = [ev.type && `Inquiry: ${clean(ev.type)}`, p.source && `Source: ${clean(p.source)}`, p.stage && `Stage: ${clean(p.stage)}`, p.price && `Price: $${Number(p.price).toLocaleString('en-CA')}`].filter(Boolean).join('  ·  ');
    if (meta) lines.push(meta);
    const msg = clean(ev.message || ev.description);
    if (msg) lines.push(`> ${msg.slice(0, 300).replace(/\n+/g, ' ')}`);
    if (p.tags?.length) lines.push(`🏷️ ${p.tags.slice(0, 8).map(clean).join(', ')}`);
    const assigned = clean(p.assignedTo);
    if (assigned) {
      const member = Object.values(core.db.users).find((u) => !u.isBot && !u.disabled && u.name.toLowerCase() === assigned.toLowerCase());
      lines.push(`👤 Assigned to ${member ? '@' + member.name : assigned}`);
    } else {
      lines.push('👤 Not assigned yet. Claim a step below to take it');
    }
    if (p.id) lines.push(`🔗 https://app.followupboss.com/2/people/view/${p.id}`);

    const pb = playbooks()[type];
    const fill = (t) => t.replace(/\{name\}/g, name).replace(/\{first\}/g, first)
      .replace(/\{address\}/g, address || '(address to confirm)');
    return {
      type, text: lines.join('\n'), tasks: (pb.steps || []).map(fill).filter(Boolean), pin: !!pb.pin,
      lead: { personId: p.id, name, url: p.id ? `https://app.followupboss.com/2/people/view/${p.id}` : '', type, address: address || propertyAddr || '' },
    };
  }

  // Backwards-compatible helper used by tests.
  const formatLead = (p) => buildLead(p, []).text;

  async function postLead(personId, { test = false } = {}) {
    const c = cfg();
    if (!c?.apiKey || !c.channelId) return;
    c.posted = c.posted || [];
    if (!test && c.posted.includes(personId)) return; // Follow Up Boss can retry; never post twice
    const p = await fub(`/people/${personId}?fields=allFields`);
    // The inquiry (type, message, property address) lives in the person's events.
    const events = await fub(`/events?personId=${personId}&limit=5&sort=-created`).then((r) => r?.events || []).catch(() => []);
    const lead = buildLead(p, events, { test });
    core.postMessage(fubBot(), c.channelId, lead.text, null, { tasks: lead.tasks, pin: lead.pin, leadType: lead.type, lead: lead.lead });
    if (!test) {
      c.posted.push(personId);
      if (c.posted.length > 2000) c.posted = c.posted.slice(-1000);
      c.lastLeadAt = Date.now();
    }
    core.save();
  }

  // ----- Webhook receiver -----
  app.post('/hooks/fub/:secret', (req, res) => {
    const c = cfg();
    const ok = c?.secret && req.params.secret.length === c.secret.length
      && crypto.timingSafeEqual(Buffer.from(req.params.secret), Buffer.from(c.secret));
    if (!ok) return res.status(404).end();
    res.status(200).json({ ok: true }); // answer right away; Follow Up Boss expects a fast reply
    const body = req.body || {};
    let ids = Array.isArray(body.resourceIds) ? body.resourceIds : [];
    if (!ids.length && typeof body.uri === 'string') {
      const m = body.uri.match(/[?&]id=([\d,]+)/) || body.uri.match(/\/people\/(\d+)/);
      if (m) ids = m[1].split(',');
    }
    // Wait a few seconds: some lead sources add the inquiry (address, message) just after the contact.
    const delay = Number(process.env.FUB_LEAD_DELAY_MS ?? 5000);
    setTimeout(() => {
      for (const id of ids.slice(0, 25)) {
        postLead(Number(id)).catch((e) => console.error('FUB lead post failed', id, e.message));
      }
    }, delay);
  });

  // ----- Admin controls (called from the Settings screen) -----
  function status() {
    const c = cfg();
    if (!c) return { connected: false, playbooks: playbooks() };
    return {
      connected: !!c.apiKey, channelId: c.channelId, keyHint: c.apiKey ? '••••' + c.apiKey.slice(-4) : '',
      account: c.account || '', webhook: !!c.webhookId, webhookNote: c.webhookNote || '', lastLeadAt: c.lastLeadAt || null,
      systemKeySet: !!c.systemKey, playbooks: playbooks(),
    };
  }

  async function connect({ apiKey, systemKey, channelId, baseUrl }) {
    apiKey = String(apiKey || cfg()?.apiKey || '').trim();
    systemKey = String(systemKey ?? cfg()?.systemKey ?? '').trim();
    if (!apiKey) throw new Error('Paste your Follow Up Boss API key.');
    const channel = core.db.channels[channelId];
    if (!channel || channel.isDM) throw new Error('Pick a channel for lead alerts.');
    // 1) Check the key works.
    const me = await fub('/identity', { apiKey, systemKey }).catch(async (e) => {
      if (e.status === 404) return fub('/me', { apiKey, systemKey });
      throw e;
    });
    const account = me?.account?.name || me?.name || [me?.firstName, me?.lastName].filter(Boolean).join(' ') || 'Connected';
    const old = cfg();
    const next = { apiKey, systemKey, channelId, account, secret: old?.secret || crypto.randomBytes(24).toString('hex'), posted: old?.posted || [], lastLeadAt: old?.lastLeadAt || null, webhookId: old?.webhookId || null };
    setCfg(next);
    // 2) Register the webhook (needs a public https address).
    const base = String(baseUrl || '').replace(/\/+$/, '');
    if (!/^https:\/\//.test(base)) {
      next.webhookNote = 'Saved. Lead alerts start once Kaizen HQ is running on a secure https:// address. Open Settings from that address and press Connect again.';
      core.save();
      return status();
    }
    const url = `${base}/hooks/fub/${next.secret}`;
    if (next.webhookId) await fub(`/webhooks/${next.webhookId}`, { method: 'DELETE' }).catch(() => {});
    try {
      const hook = await fub('/webhooks', { method: 'POST', body: { event: 'peopleCreated', url } });
      next.webhookId = hook?.id || null;
      next.webhookNote = '';
    } catch (e) {
      next.webhookId = null;
      next.webhookNote = e.status === 401 || e.status === 403
        ? `${e.message}. Follow Up Boss only lets the account owner create webhooks, and may require a registered system key. Register free at apps.followupboss.com/system-registration (system name: ${SYSTEM_NAME}), paste the key under "System key", and press Connect again.`
        : e.message;
    }
    core.save();
    return status();
  }

  async function disconnect() {
    const c = cfg();
    if (c?.webhookId) await fub(`/webhooks/${c.webhookId}`, { method: 'DELETE' }).catch(() => {});
    setCfg(null);
    return status();
  }

  async function test() {
    const c = cfg();
    if (!c?.apiKey) throw new Error('Connect Follow Up Boss first.');
    const list = await fub('/people?sort=-created&limit=1&fields=id');
    const p = list?.people?.[0];
    if (!p) throw new Error('Connected, but there are no contacts in Follow Up Boss yet.');
    await postLead(p.id, { test: true });
    return { ok: true };
  }

  // ----- Hot leads: anyone in Follow Up Boss whose stage or tags say "Hot" -----
  let hotCache = [];
  let hotTimer = null;
  async function refreshHot() {
    const c = cfg();
    if (!c?.apiKey) { hotCache = []; return; }
    const fields = 'id,name,firstName,lastName,stage,tags,source,addresses,assignedTo';
    const data = await fub(`/people?sort=-updated&limit=100&fields=${fields}`)
      .catch(() => fub(`/people?limit=100&fields=${fields}`));
    const people = data?.people || [];
    hotCache = people
      .filter((p) => /hot/i.test(p.stage || '') || (p.tags || []).some((t) => /^hot\b|\bhot$/i.test(String(t).trim())))
      .map((p) => {
        const name = clean(p.name || [p.firstName, p.lastName].filter(Boolean).join(' '));
        const addr = addressOf((p.addresses || [])[0]);
        return { personId: p.id, name, detail: [clean(p.stage), addr, p.assignedTo && `→ ${clean(p.assignedTo).split(' ')[0]}`].filter(Boolean).join(' · '), url: `https://app.followupboss.com/2/people/view/${p.id}`, source: 'fub' };
      });
    c.hotRefreshedAt = Date.now();
    core.dashboardChanged();
  }
  function scheduleHot() {
    clearInterval(hotTimer);
    if (!cfg()?.apiKey) { hotCache = []; return; }
    refreshHot().catch((e) => console.error('Hot lead refresh failed:', e.message));
    hotTimer = setInterval(() => refreshHot().catch((e) => console.error('Hot lead refresh failed:', e.message)), 5 * 60 * 1000);
    hotTimer.unref?.();
  }
  setTimeout(scheduleHot, 2000).unref?.();

  // Live contact details for a channel's linked Follow Up Boss contact (cached briefly, never stored).
  const personCache = new Map();
  async function getPerson(id) {
    if (!cfg()?.apiKey) return { notConnected: true };
    const hit = personCache.get(id);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
    const p = await fub(`/people/${id}?fields=allFields`);
    const data = {
      id: p.id, name: clean(p.name || [p.firstName, p.lastName].filter(Boolean).join(' ')),
      stage: clean(p.stage), source: clean(p.source), assignedTo: clean(p.assignedTo),
      phone: (p.phones || []).map((x) => x.value).filter(Boolean)[0] || '',
      email: (p.emails || []).map((x) => x.value).filter(Boolean)[0] || '',
      tags: (p.tags || []).slice(0, 8).map(clean),
      lastActivity: p.lastActivity || p.updated || null,
      url: `https://app.followupboss.com/2/people/view/${p.id}`,
    };
    personCache.set(id, { at: Date.now(), data });
    return data;
  }

  function savePlaybooks(input) {
    const c = cfg();
    if (!c) throw new Error('Connect Follow Up Boss first.');
    const next = {};
    for (const k of Object.keys(DEFAULT_PLAYBOOKS)) {
      const v = (input && input[k]) || {};
      const steps = Array.isArray(v.steps) ? v.steps : String(v.steps || '').split('\n');
      next[k] = { pin: !!v.pin, steps: steps.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 10) };
    }
    c.playbooks = next;
    core.save();
    return status();
  }

  // ---------- 🏆 Agent scorecard (built from Follow Up Boss activity) ----------
  // Follow Up Boss has no public leaderboard endpoint, so the scorecard is calculated from the
  // raw records: people (new leads), calls, appointments and deals, per Follow Up Boss user.
  const TZ = 'America/Toronto';
  function monthRange(offset = 0) {
    const now = new Date();
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).formatToParts(now).map((x) => [x.type, x.value]));
    let y = +p.year, m = +p.month + offset;
    while (m < 1) { m += 12; y--; }
    while (m > 12) { m -= 12; y++; }
    const start = tzEpoch(y, m, 1);
    const end = m === 12 ? tzEpoch(y + 1, 1, 1) : tzEpoch(y, m + 1, 1);
    const label = new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return { start, end, key: `${y}-${String(m).padStart(2, '0')}`, label, monthName: label.split(' ')[0] };
  }
  const ts = (...vals) => { for (const v of vals) { if (!v) continue; const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v); if (Number.isFinite(t)) return t; } return null; };
  const listOf = (data, key) => (Array.isArray(data?.[key]) ? data[key] : Object.values(data || {}).find(Array.isArray) || []);

  // Newest-first pages until we're past the start of the month (capped so a big account stays fast).
  async function fetchSince(collection, query, since, dateOf, maxPages = 15) {
    const out = [];
    let sorted = true;
    for (let page = 0; page < maxPages; page++) {
      const qs = `limit=100&offset=${page * 100}${sorted ? '&sort=-created' : ''}${query ? '&' + query : ''}`;
      let data;
      try { data = await fub(`/${collection}?${qs}`); }
      catch (e) { if (sorted && page === 0 && e.status === 400) { sorted = false; page = -1; continue; } throw e; }
      const rows = listOf(data, collection);
      out.push(...rows);
      if (rows.length < 100) break;
      if (sorted) { const last = dateOf(rows[rows.length - 1]); if (last && last < since) break; }
    }
    return out;
  }

  const scoreCache = new Map();
  async function scorecard({ offset = 0, refresh = false } = {}) {
    const c = cfg();
    if (!c?.apiKey) return { notConnected: true };
    const r = monthRange(offset);
    const hit = scoreCache.get(r.key);
    if (hit && !refresh && Date.now() - hit.at < 15 * 60 * 1000) return hit.data;
    const inMonth = (t) => t && t >= r.start && t < r.end;
    const notes = [];
    const safe = async (label, fn) => { try { return await fn(); } catch (e) { notes.push(`${label}: ${e.message}`); return []; } };

    const users = await safe('team members', async () => listOf(await fub('/users?limit=100'), 'users'));
    const agents = new Map();
    const agent = (id, name) => {
      if (id === undefined || id === null || id === '') return null;
      if (!agents.has(id)) {
        const u = users.find((x) => String(x.id) === String(id));
        agents.set(id, { fubUserId: id, name: clean(u?.name || [u?.firstName, u?.lastName].filter(Boolean).join(' ') || name || 'Unknown'), email: (u?.email || '').toLowerCase(), newLeads: 0, calls: 0, conversations: 0, talkMinutes: 0, appointments: 0, closed: 0, closedVolume: 0, pending: 0, pendingVolume: 0 });
      }
      return agents.get(id);
    };
    for (const u of users) if (u.role !== 'Lender' && !u.deleted) agent(u.id, u.name);

    const [people, calls, appts, deals] = await Promise.all([
      safe('leads', () => fetchSince('people', 'fields=id,created,assignedUserId,assignedTo', r.start, (p) => ts(p.created))),
      safe('calls', () => fetchSince('calls', '', r.start, (x) => ts(x.created, x.createdAt))),
      safe('appointments', () => fetchSince('appointments', '', r.start, (x) => ts(x.created, x.createdAt, x.start))),
      safe('deals', () => fetchSince('deals', '', 0, () => null, 10)),
    ]);
    for (const p of people) if (inMonth(ts(p.created))) { const a = agent(p.assignedUserId, p.assignedTo); if (a) a.newLeads++; }
    for (const x of calls) {
      if (!inMonth(ts(x.created, x.createdAt))) continue;
      const a = agent(x.userId ?? x.user?.id, x.userName || x.user?.name);
      if (!a) continue;
      const secs = Number(x.duration) || 0;
      if (!x.isIncoming) a.calls++;
      if (secs >= 120) a.conversations++;
      a.talkMinutes += Math.round(secs / 60);
    }
    for (const x of appts) {
      if (!inMonth(ts(x.created, x.createdAt, x.start))) continue;
      const who = x.createdById ?? x.userId ?? (x.invitees || []).find((i) => i.userId)?.userId;
      const a = agent(who, x.createdBy);
      if (a) a.appointments++;
    }
    // Team totals count each deal once, even when several agents share it.
    const teamDeals = { closed: new Set(), closedVolume: 0, pending: new Set() };
    for (const d of deals) {
      const stage = String(d.stageName || d.stage || d.status || '');
      const price = Number(d.price || d.dealValue || 0) || 0;
      const owners = (d.users || []).length ? d.users : [{ id: d.userId ?? d.assignedUserId, name: d.assignedTo }];
      const closedAt = ts(d.closeDate, d.closedDate, d.enteredStageAt, d.updated);
      const isClosed = /closed|sold|won|funded/i.test(stage) && inMonth(closedAt);
      const isPending = /pending|under contract|conditional|firm|accepted/i.test(stage);
      if (isClosed && !teamDeals.closed.has(d.id)) { teamDeals.closed.add(d.id); teamDeals.closedVolume += price; }
      else if (isPending) teamDeals.pending.add(d.id);
      for (const o of owners) {
        const a = agent(o?.id, o?.name);
        if (!a) continue;
        const share = price / owners.length;
        if (isClosed) { a.closed++; a.closedVolume += share; }
        else if (isPending) { a.pending++; a.pendingVolume += share; }
      }
    }
    // Match Follow Up Boss users to Kaizen HQ people (email first, then name) for photos and @mentions.
    const people2 = Object.values(core.db.users).filter((u) => !u.isBot && !u.disabled);
    const list = [...agents.values()].map((a) => {
      const u = people2.find((x) => a.email && x.email === a.email) || people2.find((x) => x.name.toLowerCase() === a.name.toLowerCase());
      const points = a.closed * 20 + a.appointments * 5 + a.conversations * 2 + Math.round(a.calls * 0.5) + a.newLeads;
      return { ...a, userId: u?.id || null, closedVolume: Math.round(a.closedVolume), pendingVolume: Math.round(a.pendingVolume), points };
    }).filter((a) => a.newLeads || a.calls || a.conversations || a.appointments || a.closed || a.pending || a.userId);
    list.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
    const top = (k, label, unit) => {
      const best = [...list].sort((a, b) => b[k] - a[k])[0];
      return best && best[k] > 0 ? { key: k, label, unit, name: best.name, userId: best.userId, value: best[k] } : null;
    };
    const leaders = [
      top('closed', 'Most closings', 'deals'), top('appointments', 'Most appointments', 'appointments'),
      top('conversations', 'Most conversations', 'conversations'), top('calls', 'Most calls', 'calls'), top('newLeads', 'Most new leads', 'leads'),
    ].filter(Boolean);
    const totals = list.reduce((t, a) => { for (const k of ['newLeads', 'calls', 'conversations', 'appointments']) t[k] = (t[k] || 0) + a[k]; return t; }, {});
    totals.closed = teamDeals.closed.size;
    totals.closedVolume = Math.round(teamDeals.closedVolume);
    totals.pending = teamDeals.pending.size;
    const data = {
      month: r.key, label: r.label, monthName: r.monthName, offset, refreshedAt: Date.now(),
      mvp: list[0] && list[0].points > 0 ? { name: list[0].name, userId: list[0].userId, points: list[0].points } : null,
      leaders, agents: list, totals,
      partial: [people, calls, appts].some((x) => x.length >= 1500), notes,
    };
    scoreCache.set(r.key, { at: Date.now(), data });
    return data;
  }

  const money = (n) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2).replace(/\.?0+$/, '')}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${n}`);
  function highlightText(d) {
    const mention = (a) => (a.userId && core.db.users[a.userId] ? '@' + core.db.users[a.userId].name : a.name);
    const lines = [`🏆 **${d.label} highlights**`];
    if (d.mvp) lines.push(`⭐ **MVP: ${mention(d.mvp)}** (${d.mvp.points} points)`);
    for (const l of d.leaders) lines.push(`• ${l.label}: **${mention(l)}** (${l.value} ${l.unit})`);
    const t = d.totals;
    lines.push(`\n📊 Team: ${t.closed || 0} closed${t.closedVolume ? ` (${money(t.closedVolume)})` : ''} · ${t.pending || 0} pending · ${t.appointments || 0} appointments · ${t.conversations || 0} conversations · ${t.newLeads || 0} new leads`);
    lines.push('_Points: closing 20 · appointment 5 · conversation (2+ min call) 2 · call ½ · new lead 1. Full scorecard: 🏆 Scorecard._');
    return lines.join('\n');
  }
  async function postHighlights({ offset = -1, channelId } = {}) {
    const d = await scorecard({ offset, refresh: true });
    if (d.notConnected) throw new Error('Connect Follow Up Boss first.');
    const c = cfg();
    const target = channelId || c.scorecardChannelId || Object.values(core.db.channels).find((x) => x.name === 'wins' && !x.parentId)?.id;
    if (!target || !core.db.channels[target]) throw new Error('Pick a channel for the highlights.');
    core.postMessage(fubBot(), target, highlightText(d));
    return { ok: true, month: d.label };
  }
  // On the 1st of each month (9am Toronto), post last month's highlights if switched on.
  const monthTimer = setInterval(() => {
    const c = cfg();
    if (!c?.apiKey || !c.scorecardAutoPost) return;
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, day: '2-digit', hour: '2-digit', hourCycle: 'h23', month: '2-digit', year: 'numeric' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    const key = `${p.year}-${p.month}`;
    if (+p.day === 1 && +p.hour >= 9 && c.scorecardPostedFor !== key) {
      c.scorecardPostedFor = key; core.save();
      postHighlights({ offset: -1 }).catch((e) => console.error('Scorecard post failed:', e.message));
    }
  }, 10 * 60 * 1000);
  monthTimer.unref?.();
  function scorecardSettings({ autoPost, channelId }) {
    const c = cfg();
    if (!c) throw new Error('Connect Follow Up Boss first.');
    if (autoPost !== undefined) c.scorecardAutoPost = !!autoPost;
    if (channelId !== undefined) c.scorecardChannelId = channelId || null;
    core.save();
    return { autoPost: !!c.scorecardAutoPost, channelId: c.scorecardChannelId || null };
  }

  return {
    scorecard, postHighlights, scorecardSettings, highlightText,
    scorecardConfig: () => ({ autoPost: !!cfg()?.scorecardAutoPost, channelId: cfg()?.scorecardChannelId || null }),
    status, test, savePlaybooks, _formatLead: formatLead, _buildLead: buildLead,
    connect: async (d) => { const r = await connect(d); scheduleHot(); return r; },
    disconnect: async () => { const r = await disconnect(); scheduleHot(); core.dashboardChanged(); return r; },
    hotLeads: () => hotCache,
    getPerson,
    refreshHot,
  };
}

module.exports = { mountIntegrations };
