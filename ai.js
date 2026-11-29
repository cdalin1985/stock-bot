/**
 * Grok (xAI) client: chat completions with Composio tool calling, plus a key
 * check used before a pasted key is saved. The key is read through getKey()
 * on every call, so a newly pasted key works without a restart.
 */
const { systemPrompt } = require('./knowledge');

const DEMO = '[Demo mode] Add your xAI key in Settings → Keys to turn on Grok answers.';

/**
 * @param {object} o getKey: () => string, model, baseUrl (default xAI v1), fetchImpl
 */
function createAI({ getKey, model, baseUrl = 'https://api.x.ai/v1', fetchImpl = fetch }) {
  /** One chat-completions request; returns the raw completion JSON. */
  async function xai(messages, tools) {
    const r = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getKey()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, ...(tools?.length ? { tools } : {}) }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || j.error || `xAI HTTP ${r.status}`);
    return j;
  }

  /**
   * Answer a conversation, letting Grok use connector tools for up to 5 rounds.
   * @param connectors Composio connectors or null; xaiFn is injectable for tests.
   */
  async function grok(messages, settings, connectors, xaiFn = xai) {
    if (xaiFn === xai && !getKey()) return DEMO;
    const convo = [{ role: 'system', content: systemPrompt(settings) + (connectors
      ? `\nYou have connector tools (${connectors.toolkits.join(', ')}). Use them to look things up. `
        + (connectors.allowWrites ? 'Before any send/create/delete action, show the draft and get explicit confirmation in chat.' : 'You can only read; for sending, produce a draft for staff to send.')
      : '') }, ...messages];
    let tools = [];
    if (connectors) { try { tools = await connectors.tools(); } catch (e) { console.error('Composio tools:', e.message); } }
    for (let round = 0; round < 5; round++) {
      const completion = await xaiFn(convo, tools);
      const msg = completion.choices[0].message;
      if (!msg.tool_calls?.length || !connectors) return msg.content;
      convo.push(msg, ...(await connectors.handle(completion)));
    }
    return 'Stopped after 5 tool rounds without a final answer. Try a narrower question.';
  }

  /**
   * Ask xAI whether a key works. ok=false only when xAI explicitly rejects it
   * (401/403); anything else is "couldn't check" so a network blip can't block saving.
   */
  async function verifyKey(key) {
    try {
      const r = await fetchImpl(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${key}` } });
      if (r.ok) return { ok: true };
      if (r.status === 401 || r.status === 403) return { ok: false, reason: 'xAI rejected this key' };
      return { ok: null, reason: `xAI answered HTTP ${r.status}, so the key wasn't confirmed` };
    } catch (e) {
      return { ok: null, reason: `Couldn't reach xAI to check the key (${e.message})` };
    }
  }

  return { xai, grok, verifyKey };
}

module.exports = { createAI, DEMO };
