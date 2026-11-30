import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildToolDefs } from '../src/tools.js';
import { getTool } from '../src/tool-registry.js';
import { decodeBase64Silk, MAX_VOICE_CHARS } from '../src/voice.js';
import { pickCandidate } from '../src/qq-diagnosis.js';

buildToolDefs();

const SILK = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3'), Buffer.from([0x10, 0x00]), Buffer.alloc(16, 0x11)]);

function fakeCtx(sent = []) {
  return {
    chatKey: 'private:2790528295', selfId: '2790528295', signal: undefined,
    session: { id: 's1', sent }, emit() {},
    sender: { calls: [], async sendMedia(chatKey, segments, options) { this.calls.push({ chatKey, segments, options }); return { message_id: 424242 }; } }
  };
}

test('send_voice is registered with a text/audio schema', () => {
  const tool = getTool('send_voice');
  assert.ok(tool, 'send_voice 必须注册');
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['audio', 'preview', 'rate', 'text', 'voice']);
});

test('decodeBase64Silk accepts real SILK framing and rejects anything else', () => {
  const decoded = decodeBase64Silk('base64://' + SILK.toString('base64'));
  assert.equal(decoded.length, SILK.length);
  assert.throws(() => decodeBase64Silk('http://example.com/a.silk'), /VOICE_AUDIO_INVALID/);
  assert.throws(() => decodeBase64Silk('base64://' + Buffer.from('not-silk').toString('base64')), /VOICE_AUDIO_INVALID/);
});

test('preview synthesizes nothing and sends nothing', async () => {
  const ctx = fakeCtx();
  const out = await getTool('send_voice').execute(ctx, { audio: 'base64://' + SILK.toString('base64'), preview: true });
  assert.equal(ctx.sender.calls.length, 0);
  const payload = JSON.parse(out.content);
  assert.equal(payload.preview, true);
  assert.ok(payload.bytes >= SILK.length, '预览要报出字节数');
});

test('sending a prepared SILK goes through sender.sendMedia as one record segment', async () => {
  const ctx = fakeCtx();
  const out = await getTool('send_voice').execute(ctx, { audio: 'base64://' + SILK.toString('base64') });
  assert.equal(out.isError, undefined);
  assert.equal(ctx.sender.calls.length, 1);
  const call = ctx.sender.calls[0];
  assert.equal(call.chatKey, 'private:2790528295');
  assert.equal(call.segments.length, 1);
  assert.equal(call.segments[0].type, 'record');
  assert.ok(String(call.segments[0].data.file).startsWith('base64://'));
  assert.equal(ctx.session.sent.length, 1);
  assert.equal(ctx.session.sent[0].type, 'record');
});

test('a native record negotiation failure is explained in Chinese', async () => {
  const ctx = fakeCtx();
  ctx.sender.sendMedia = async () => { const error = new Error('RECORD_NEGOTIATION_UNCONFIRMED'); error.code = 'RECORD_NEGOTIATION_UNCONFIRMED'; throw error; };
  const out = await getTool('send_voice').execute(ctx, { audio: 'base64://' + SILK.toString('base64') });
  assert.equal(out.isError, true);
  assert.match(out.content, /OneBot/);
  assert.match(out.content, /文字和图片不受影响/);
  assert.doesNotMatch(out.content, /RECORD_NEGOTIATION_UNCONFIRMED/);
});

test('invalid audio is explained in Chinese instead of a raw code', async () => {
  const ctx = fakeCtx();
  const out = await getTool('send_voice').execute(ctx, { audio: 'base64://' + Buffer.from('not-silk').toString('base64') });
  assert.equal(out.isError, true);
  assert.match(out.content, /SILK|base64/);
});

test('bad input is rejected before any send', async () => {
  const ctx = fakeCtx();
  const both = await getTool('send_voice').execute(ctx, { text: 'hi', audio: 'base64://' + SILK.toString('base64') });
  assert.equal(both.isError, true);
  const none = await getTool('send_voice').execute(ctx, {});
  assert.equal(none.isError, true);
  const long = await getTool('send_voice').execute(ctx, { text: 'x'.repeat(MAX_VOICE_CHARS + 1) });
  assert.equal(long.isError, true);
  assert.equal(ctx.sender.calls.length, 0);
});

test('candidate picking prefers the QQ process that owns the main window', () => {
  const rows = [
    { pid: 32320, supported: true, startedAt: '2026-11-28T14:00:00.000Z', mainWindow: '' },
    { pid: 9740, supported: true, startedAt: '2026-11-28T13:50:00.000Z', mainWindow: 'QQ' }
  ];
  assert.equal(pickCandidate(rows).pid, 9740);
  const noWindow = [{ pid: 1, supported: true, startedAt: '2026-11-28T13:00:00.000Z' }, { pid: 2, supported: true, startedAt: '2026-11-28T14:00:00.000Z' }];
  assert.equal(pickCandidate(noWindow).pid, 2, '没有窗口信息时退回按启动时间取最新');
});
