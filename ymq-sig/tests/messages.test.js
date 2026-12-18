const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const S3 = require('@aws-sdk/client-s3');
const { createStorageAPI } = require('../storage-api');

const env = { DEFAULT_BUCKET: 'test', XTREK_CHAT_BUCKET: 'test',
  XTREK_CHAT_ALLOWED_CHATS: '-1', XTREK_CHAT_HMAC_KEY: 'offline-only'.repeat(4) };
const id = n => n.toString(16).padStart(64, '0');
function record(n, chat = '-1', age = 0) {
  const text = 'Короб 1\n';
  const sha256 = createHash('sha256').update(text).digest('hex');
  const attachment = { filename: 'xtrek-boxes-' + id(n).slice(0,16) + '-' + sha256.slice(0,16) + '.txt',
    text, size: Buffer.byteLength(text), sha256 };
  const doc = { attachment, chat_id: chat, created_at: new Date(Date.now() - age).toISOString(),
    document_type: 'production_task', id: id(n), kind: 'document_rejected',
    schema: 'xtrek.chat-message.v1', text: 'Ошибка ' + n };
  doc.signature = createHmac('sha256', env.XTREK_CHAT_HMAC_KEY).update(JSON.stringify(doc)).digest('hex');
  return { doc, tags: { max_chat: chat, max_status: 'confirmed', max_mid: 'mid.demo' } };
}

function mock(data = [], options = {}) {
  const calls = [];
  const now = Date.now() - 60000;
  const objects = new Map(data.map(row => ['outbox/' + row.doc.id + '.json', row]));
  const client = { send: async c => {
    calls.push(c);
    if (c instanceof S3.ListObjectsV2Command) {
      return { CommonPrefixes: [{ Prefix: 'outbox/' }], Contents: [...objects.keys()].map((Key, i) =>
        ({ Key, Size: 1234, LastModified: new Date(now + i) })) };
    }
    const row = objects.get(c.input.Key);
    if (c instanceof S3.GetObjectTaggingCommand) return { TagSet:
      Object.entries(row?.tags || { outbox: 'created:old' }).map(([Key,Value]) => ({ Key, Value })) };
    if (c instanceof S3.GetObjectCommand) return { ContentLength: 1234, Body: {
      transformToString: async () => JSON.stringify(row.doc)
    } };
    assert.fail('Unexpected write');
  } };
  const api = createStorageAPI({ env: { ...env, ...options }, client, sign: async () => assert.fail('URL') });
  return { api, calls };
}

test('messages require server scope, filter routes, signature, expiration, and reauthorize TXT', async () => {
  const fake = record(3);
  fake.doc.text = 'forged';
  const wrong = record(4, '-2');
  wrong.tags.max_chat = '-1';
  const {api, calls} = mock([record(1), record(2, '-2'), fake, wrong, record(5, '-1', 8 * 86400000)]);
  const {items} = await api('list-messages', {chat_id: '-2'});
  assert.equal(items.length, 1);
  assert.equal(items[0].mid, 'mid.demo');
  assert.equal(items[0].text, 'Ошибка 1');
  assert.ok(!JSON.stringify(items).includes('signature'));
  assert.equal((await api('message-attachment', { id: id(1) })).text, 'Короб 1\n');
  await assert.rejects(api('message-attachment', { id: id(2) }), {status:404});
  await assert.rejects(api('list-messages', {Bucket:'other'}), {status:403});
  await assert.rejects(mock([], {XTREK_CHAT_ALLOWED_CHATS:'*'}).api('list-messages', {}), {status:403});
  assert.equal(calls[0].input.Prefix, 'outbox/');
});

test('newest first, stable cursor and no tags or downloads through generic operations', async () => {
  const {api} = mock(Array.from({length:21}, (_,i) => record(i)));
  const first = await api('list-messages', {});
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].id, id(20));
  const next = await api('list-messages', {cursor:first.cursor});
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].id, id(0));
  assert.equal(next.cursor, null);
  const hidden = await api('ls', {Delimiter:''});
  assert.deepEqual(hidden.Contents, []);
  assert.deepEqual(hidden.CommonPrefixes, []);
  await assert.rejects(api('ls', {Prefix:'outbox/'}), {status:403});
  for (const action of ['get-upload-url','get-preview-url','get-download-url','set-object-tag',
                        'get-object-tagging','put-object-tagging','remove-object-tag','delete-object-tagging']) {
    for (const Key of ['outbox/a.json','a/../outbox/a.json','outbox/_claims/lock','outbox%2Fa']) {
      await assert.rejects(api(action, {Key}), {status:403});
    }
  }
  await assert.rejects(api('set-object-tag', {Key:'Задания/a.json',TagKey:'outbox',TagValue:'fake'}), {status:403});
  await assert.rejects(api('delete-object-tagging', {Key:'Задания/a.json'}), {status:403});
});
