import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexChatId } from '../src/codex-chat-id.mjs';

const chat = '00000000-0000-7000-8000-000000000001';
const flash = '00000000-0000-7000-8000-000000000002';
const pro = '00000000-0000-7000-8000-000000000003';
const otherChat = '00000000-0000-7000-8000-00000000000f';

test('Codex roles resolve independently to their root chat', () => {
  const turn = (thread) => ({ session_id: chat, parent_thread_id: chat, thread_id: thread });
  assert.equal(codexChatId(undefined, {
    threadId: flash, 'x-codex-turn-metadata': turn(flash),
  }), chat);
  assert.equal(codexChatId(undefined, {
    threadId: pro, 'x-codex-turn-metadata': JSON.stringify(turn(pro)),
  }), chat);
});

test('explicit, older metadata, and unscoped clients', () => {
  assert.equal(codexChatId(otherChat.toUpperCase(), { threadId: flash }), otherChat);
  assert.equal(codexChatId(undefined, {
    threadId: flash, 'x-codex-turn-metadata': { parent_thread_id: chat },
  }), chat);
  assert.equal(codexChatId(undefined, { threadId: otherChat }), otherChat);
  assert.equal(codexChatId(undefined, { 'x-codex-turn-metadata': '{' }), undefined);
  assert.equal(codexChatId(undefined, { threadId: '../path' }), undefined);
});
