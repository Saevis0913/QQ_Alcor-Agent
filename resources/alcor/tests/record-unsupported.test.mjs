import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareRecord } from '../native-core/record-upload.mjs';

// 0x02 + '#!SILK_V3' + 一帧（长度 10），满足 inspectRecord 的帧校验。
const SILK = Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3'), Buffer.from([0x0a, 0x00]), Buffer.alloc(10, 0x11)]);
const INPUT = 'base64://' + SILK.toString('base64');
const TARGET = { isGroup: false, recipient: 2790528295, expectedAccount: '2790528295' };

function backendWith(request) {
  return {
    account: '2790528295', receiveGeneration: 1, recordUnsupported: false,
    controller: { snapshot: () => ({ connected: true }), request },
    directory: { friends: async () => [{ user_id: 2790528295, uid: 'u_abcd1234' }] }
  };
}

test('host EPIPE becomes NATIVE_RECORD_UNSUPPORTED and is remembered', async () => {
  let calls = 0;
  const backend = backendWith(async () => { calls += 1; throw new Error('read EPIPE'); });
  await assert.rejects(
    () => prepareRecord(backend, INPUT, TARGET),
    (error) => error.code === 'NATIVE_RECORD_UNSUPPORTED'
  );
  assert.equal(backend.recordUnsupported, true);
  await assert.rejects(
    () => prepareRecord(backend, INPUT, TARGET),
    (error) => error.code === 'NATIVE_RECORD_UNSUPPORTED'
  );
  assert.equal(calls, 1, '认出宿主不支持之后不再反复打断管道');
});

test('other host errors are not swallowed', async () => {
  const backend = backendWith(async () => { throw new Error('HOST_TIMEOUT'); });
  await assert.rejects(() => prepareRecord(backend, INPUT, TARGET), (error) => error.code !== 'NATIVE_RECORD_UNSUPPORTED');
  assert.equal(backend.recordUnsupported, false);
});
