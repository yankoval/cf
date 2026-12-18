const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const S3 = require('@aws-sdk/client-s3');

const MESSAGE = /^outbox\/([a-f0-9]{64})\.json$/;
const WEEK = 7 * 24 * 3600 * 1000;
const PAGE = 20;
const MAX_BYTES = 2 * 1024 * 1024;
function deny(status = 403) {
  throw Object.assign(new Error('Message unavailable'), { status });
}

// Do not sign paths which browsers or S3 proxies can normalize differently.
function reserved(key) {
  return typeof key !== 'string' || /(?:^|\/)outbox(?:\/|$)/.test(key) ||
    /(^|\/)\.{1,2}(\/|$)|\\|%2f|%5c|%2e|[\x00-\x1f]/i.test(key);
}

async function readMessage(client, target, env, chats, attachment) {
  const match = MESSAGE.exec(target.Key);
  if (!match) return null;
  let response, tags;
  try {
    const result = await client.send(new S3.GetObjectTaggingCommand(target));
    tags = Object.fromEntries(result.TagSet.map(t => [t.Key, t.Value]));
    if (!chats.has(tags.max_chat)) return null;
    response = await client.send(new S3.GetObjectCommand(target));
  } catch (error) {
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
  if (!(response.ContentLength > 0 && response.ContentLength <= MAX_BYTES)) {
    response.Body.destroy?.();
    return null;
  }
  const raw = await response.Body.transformToString('utf-8');
  let doc;
  try { doc = JSON.parse(raw); } catch { return null; }
  if (!doc || !/^[0-9a-f]{64}$/.test(doc.signature)) return null;
  const mac = Buffer.from(doc.signature, 'hex');
  delete doc.signature;
  // xTrek writes sorted compact JSON with UTF-8 strings and integer fields.
  const expected = createHmac('sha256', env.XTREK_CHAT_HMAC_KEY).update(JSON.stringify(doc)).digest();
  const age = Date.now() - Date.parse(doc.created_at);
  if (!timingSafeEqual(mac, expected) || doc.id !== match[1] ||
      doc.schema !== 'xtrek.chat-message.v1' || doc.kind !== 'document_rejected' ||
      !(age >= 0 && age < WEEK) || typeof doc.text !== 'string' ||
      doc.chat_id !== tags.max_chat || !chats.has(doc.chat_id)) return null;

  const file = doc.attachment;
  if (attachment) {
    if (!file || !/^xtrek-boxes-[a-f0-9]{16}-[a-f0-9]{16}\.txt$/.test(file.filename) ||
        typeof file.text !== 'string' || Buffer.byteLength(file.text) !== file.size ||
        createHash('sha256').update(file.text).digest('hex') !== file.sha256) return null;
    return { filename: file.filename, text: file.text };
  }
  const status = ['pending', 'post_started'].includes(tags.max_status) && !tags.max_mid
    ? tags.max_status : tags.max_status === 'confirmed' && /^mid\.[a-zA-Z0-9_.-]{1,252}$/.test(tags.max_mid)
      ? 'confirmed' : 'unknown';
  return { id: doc.id, text: doc.text, createdAt: doc.created_at, type: doc.document_type,
    status, hasAttachment: !!file, ...(status === 'confirmed' ? { mid: tags.max_mid } : {}) };
}

async function messages(client, action, params, env) {
  const Bucket = params.Bucket;
  const chats = new Set((env.XTREK_CHAT_ALLOWED_CHATS || '').split(',').map(s => s.trim()).filter(Boolean));
  if (!env.XTREK_CHAT_BUCKET || Bucket !== env.XTREK_CHAT_BUCKET ||
      !(env.XTREK_CHAT_HMAC_KEY?.length >= 32) || !chats.size || [...chats].some(s => !/^-\d+$/.test(s))) deny();
  if (action === 'message-attachment') {
    if (typeof params.id !== 'string' || !/^[a-f0-9]{64}$/.test(params.id)) deny(400);
    return await readMessage(client, { Bucket, Key: 'outbox/' + params.id + '.json' }, env, chats, true) || deny(404);
  }
  // Hashed file names do not sort by date. List metadata only within outbox/,
  // retain the newest page after this cursor, then fetch those messages only.
  const cursor = params.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^\d{13}:[0-9a-f]{64}$/.test(cursor))) deny(400);
  let token;
  const rows = [];
  do {
    const page = await client.send(new S3.ListObjectsV2Command({
      Bucket, Prefix: 'outbox/', Delimiter: '/', MaxKeys: 1000, ContinuationToken: token
    }));
    for (const item of page.Contents || []) {
      const match = MESSAGE.exec(item.Key);
      const modified = new Date(item.LastModified).getTime();
      if (!match || !(Date.now() - modified < WEEK) || !(item.Size > 0 && item.Size <= MAX_BYTES)) continue;
      // A page may end on an inaccessible chat. Never expose its event ID.
      const sort = modified + ':' + createHmac('sha256', env.XTREK_CHAT_HMAC_KEY).update(match[1]).digest('hex');
      if (!cursor || sort < cursor) rows.push({ sort, Key: item.Key });
    }
    rows.sort((a, b) => b.sort.localeCompare(a.sort));
    rows.splice(PAGE + 1);
    token = page.NextContinuationToken;
  } while (token);
  const items = [];
  for (let i = 0; i < Math.min(PAGE, rows.length); i += 5) {
    const batch = await Promise.all(rows.slice(i, i + 5).map(({ Key }) =>
      readMessage(client, { Bucket, Key }, env, chats, false)));
    items.push(...batch.filter(Boolean));
  }
  return { items, cursor: rows.length > PAGE ? rows[PAGE - 1].sort : null };
}
module.exports = { messages, reserved };
