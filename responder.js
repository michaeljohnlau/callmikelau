// ⚡ Instant replies for AI assistants.
//
// The MCP connection lets Grok act in Kaizen HQ, but Grok only acts when something asks it to.
// This module asks it the moment a teammate needs it: an @mention, a direct message, or a reply
// in a thread the assistant is part of. Two ways to deliver that:
//
//   1. xAI (Grok) API: Kaizen HQ calls Grok through xAI's Responses API with this app's MCP
//      server attached as a tool, so Grok reads the context, does the work with the app's own
//      tools (tasks, checklists, channels...) and replies in the conversation.
//   2. Webhook: for assistants hosted elsewhere, the event is POSTed to a URL you choose,
//      signed with HMAC-SHA256 (header X-KaizenHQ-Signature).

const crypto = require('crypto');

const XAI_API = process.env.XAI_API_URL || 'https://api.x.ai/v1'; // override only for testing
const DEFAULT_MODEL = 'grok-4.7';
const TIMEOUT_MS = 150 * 1000;

function mountResponder(core) {
  const { db } = core;
  const ai = () => (db.settings.ai = db.settings.ai || {});
  const running = new Map(); // `${botId}:${thread}` → promise chain, so one conversation is handled in order

  // A private key the assistant uses to call back into this app while it works (never shown to anyone).
  function relayKey(bot) {
    if (bot.relayKey && Object.values(db.botTokens).some((r) => r.userId === bot.id && r.relay)) return bot.relayKey;
    const key = 'khq_' + crypto.randomBytes(24).toString('base64url');
    db.botTokens[crypto.createHash('sha256').update(key).digest('hex')] = { userId: bot.id, createdAt: Date.now(), relay: true, hint: 'instant replies' };
    bot.relayKey = key;
    core.save();
    return key;
  }

  const nameOf = (id) => db.users[id]?.name || 'Someone';
  const where = (c) => (c.isDM ? `a direct message with ${c.members.filter((id) => db.users[id] && !db.users[id].isBot).map(nameOf).join(', ')}` : `#${core.displayName(c)}`);

  // Which assistants should react to this message?
  function targets(c, m, sender) {
    if (!sender || sender.isBot) return []; // assistants never wake each other (no loops)
    const out = [];
    for (const bot of Object.values(db.users)) {
      if (!bot.isBot || bot.integration || bot.disabled) continue;
      const r = bot.responder || {};
      if (!r.on && !r.webhook) continue;
      if (!core.canSee(bot, c)) continue;
      let why = null;
      if (c.isDM && c.members.includes(bot.id)) why = 'dm';
      else if ((m.mentions || []).includes(bot.id)) why = 'mention';
      else if (m.parentId) {
        const root = db.messages.find((x) => x.id === m.parentId);
        const inThread = root && (root.userId === bot.id || (root.mentions || []).includes(bot.id) || db.messages.some((x) => x.parentId === root.id && x.userId === bot.id));
        if (inThread) why = 'thread';
      }
      if (why) out.push({ bot, why });
    }
    return out;
  }

  function context(c, m) {
    const pool = m.parentId
      ? db.messages.filter((x) => (x.id === m.parentId || x.parentId === m.parentId) && !x.deleted)
      : db.messages.filter((x) => x.channelId === c.id && !x.parentId && !x.deleted);
    return pool.slice(-12).map((x) => `[${x.id}] ${nameOf(x.userId)} (${new Date(x.ts).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'short', timeStyle: 'short' })}): ${x.text}`).join('\n');
  }

  function replyTarget(c, m) {
    if (c.isDM) return { thread_id: m.parentId || null };
    return { thread_id: m.parentId || m.id }; // in channels, answer in the thread of the message
  }

  function eventPayload(bot, why, c, m) {
    return {
      event: why === 'dm' ? 'direct_message' : why === 'mention' ? 'mention' : 'thread_reply',
      assistant: { id: bot.id, name: bot.name },
      channel: { id: c.id, name: c.isDM ? null : core.displayName(c), is_direct_message: !!c.isDM },
      message: { id: m.id, text: m.text, author: nameOf(m.userId), author_id: m.userId, thread_id: m.parentId || null, at: new Date(m.ts).toISOString() },
      reply_to: replyTarget(c, m),
      recent_messages: context(c, m),
      workspace: core.workspace(),
    };
  }

  async function sendWebhook(bot, payload) {
    const body = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', relayKey(bot)).update(body).digest('hex');
    const res = await fetch(bot.responder.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-KaizenHQ-Signature': `sha256=${sig}`, 'X-KaizenHQ-Event': payload.event }, body, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Webhook answered HTTP ${res.status}`);
  }

  function outputText(data) {
    if (typeof data?.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
    const parts = [];
    for (const item of data?.output || []) {
      if (item.type === 'message') for (const p of item.content || []) if ((p.type === 'output_text' || p.type === 'text') && p.text) parts.push(p.text);
    }
    if (!parts.length && data?.choices?.[0]?.message?.content) parts.push(data.choices[0].message.content);
    return parts.join('\n').trim();
  }

  async function askGrok(bot, why, c, m) {
    const s = ai();
    if (!s.xaiKey) throw new Error('No xAI API key saved (Settings → AI & API).');
    if (!/^https:\/\//.test(s.publicUrl || '') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(s.publicUrl || '')) throw new Error('Kaizen HQ needs a public https:// address for Grok to reach it. Open Settings → AI & API from your live address and press Save.');
    const p = eventPayload(bot, why, c, m);
    const reply = p.reply_to.thread_id
      ? `Reply in the thread: call send_message with channel "${c.id}" and thread_id "${p.reply_to.thread_id}".`
      : `Reply with send_direct_message to ${nameOf(m.userId)} (or send_message with channel "${c.id}").`;
    const system = [
      `You are ${bot.name}, an AI teammate inside ${core.workspace()}, the private team workspace of Kaizen Real Estate Team (Markham, Ontario).`,
      'A teammate just needs you. Use the kaizen_hq tools to actually do what they ask (create or update tasks and checklists, channels, links, stages, messages, look things up).',
      reply,
      'Always post a short reply in the conversation saying what you did (or asking one clear question if something is missing). Be warm, concise and professional.',
      'Never invent listing or client facts; Follow Up Boss is the client record. Ask before deleting anything.',
    ].join(' ');
    const user = `${p.event === 'direct_message' ? 'Direct message' : p.event === 'mention' ? 'You were @mentioned' : 'New reply in your thread'} in ${where(c)} (channel id ${c.id}).\n`
      + `From ${p.message.author} [message ${m.id}]: ${m.text}\n\nRecent conversation:\n${p.recent_messages}`;
    const res = await fetch(`${XAI_API}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.xaiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: s.model || DEFAULT_MODEL,
        input: [{ role: 'system', content: system }, { role: 'user', content: user }],
        // The assistant's own key is in the link, so it acts as itself with its own access level.
        tools: [{ type: 'mcp', server_url: `${s.publicUrl.replace(/\/+$/, '')}/mcp/${relayKey(bot)}`, server_label: 'kaizen_hq' }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(`xAI said: ${data?.error?.message || data?.error || text.slice(0, 200) || res.statusText} (HTTP ${res.status})`);
    return outputText(data);
  }

  async function handle(bot, why, c, m) {
    const started = Date.now();
    const r = (bot.responder = bot.responder || {});
    const typing = () => core.emitToChannel(c, 'typing', { channelId: c.id, parentId: m.parentId || null, userId: bot.id });
    typing();
    const beat = setInterval(typing, 3000);
    try {
      if (r.webhook) await sendWebhook(bot, eventPayload(bot, why, c, m));
      if (r.on) {
        const answer = await askGrok(bot, why, c, m);
        // If Grok worked but didn't post a reply itself, post its answer for it.
        const posted = db.messages.some((x) => x.userId === bot.id && x.channelId === c.id && x.ts >= started);
        if (!posted && answer) core.postMessage(bot, c.id, answer.slice(0, 4000), replyTarget(c, m).thread_id);
      }
      r.lastRunAt = Date.now();
      r.lastError = null;
      r.lastMs = Date.now() - started;
      r.runs = (r.runs || 0) + 1;
    } catch (e) {
      r.lastError = e.message;
      r.lastErrorAt = Date.now();
      console.error(`Instant reply failed for ${bot.name}:`, e.message);
      try { core.postMessage(bot, c.id, `⚠️ I couldn't respond just now. An admin can check Settings → AI & API. (${e.message.slice(0, 160)})`, replyTarget(c, m).thread_id, { silent: true }); } catch {}
    } finally {
      clearInterval(beat);
      core.save();
    }
  }

  // Called for every new message.
  function onMessage(c, m, sender) {
    for (const { bot, why } of targets(c, m, sender)) {
      const key = `${bot.id}:${m.parentId || (c.isDM ? c.id : m.id)}`;
      const prev = running.get(key) || Promise.resolve();
      const next = prev.then(() => handle(bot, why, c, m));
      running.set(key, next);
      next.finally(() => { if (running.get(key) === next) running.delete(key); });
    }
  }

  // ----- Settings -----
  function settingsView() {
    const s = ai();
    return {
      hasKey: !!s.xaiKey, keyHint: s.xaiKey ? '••••' + s.xaiKey.slice(-4) : '', model: s.model || DEFAULT_MODEL, publicUrl: s.publicUrl || '',
      bots: Object.values(db.users).filter((u) => u.isBot && !u.integration && !u.disabled).map((u) => ({
        id: u.id, name: u.name, on: !!u.responder?.on, webhook: u.responder?.webhook || '', lastRunAt: u.responder?.lastRunAt || null,
        lastMs: u.responder?.lastMs || null, lastError: u.responder?.lastError || null, runs: u.responder?.runs || 0,
      })),
    };
  }
  function saveSettings({ xaiKey, model, publicUrl }) {
    const s = ai();
    if (xaiKey !== undefined && xaiKey !== null && String(xaiKey).trim()) s.xaiKey = String(xaiKey).trim();
    if (xaiKey === '') delete s.xaiKey;
    if (model) s.model = String(model).trim().slice(0, 60);
    if (publicUrl) {
      const u = String(publicUrl).trim().replace(/\/+$/, '');
      if (!/^https?:\/\//.test(u)) throw new Error('The app address must start with https://');
      s.publicUrl = u;
    }
    core.save();
    return settingsView();
  }
  function saveBot({ botId, on, webhook }) {
    const bot = db.users[botId];
    if (!bot?.isBot || bot.integration) throw new Error('Assistant not found.');
    bot.responder = bot.responder || {};
    if (on !== undefined) {
      if (on && !ai().xaiKey) throw new Error('Save an xAI API key first.');
      bot.responder.on = !!on;
    }
    if (webhook !== undefined) {
      const w = String(webhook || '').trim();
      if (w && !/^https:\/\//.test(w)) throw new Error('The webhook must start with https://');
      bot.responder.webhook = w || '';
    }
    if (bot.responder.on || bot.responder.webhook) relayKey(bot);
    core.save();
    return settingsView();
  }

  return { onMessage, settingsView, saveSettings, saveBot, _targets: targets };
}

module.exports = { mountResponder, DEFAULT_MODEL };
