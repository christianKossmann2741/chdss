import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AudioChannel } from '../src/audio-channel.js';

class Port extends EventEmitter {
  sent = [];
  start() { this.started = true; }
  postMessage(value) { this.sent.push(value); }
  close() { this.closed = true; this.emit('close'); }
}

test('packets are forwarded while the audio thread keeps up, and dropped while it does not', () => {
  const port = new Port();
  const channel = new AudioChannel(port, { limit: 3 });
  assert.ok(port.started);
  for (let n = 0; n < 5; n++) channel.send(n);
  assert.deepEqual(port.sent, [0, 1, 2]);
  assert.equal(channel.dropped, 2);
  port.emit('message', { data: 1 });
  assert.equal(channel.send('later'), true);
  assert.equal(port.sent.at(-1), 'later');
});

test('a closed channel or a page that went away swallows audio silently', () => {
  const port = new Port();
  const channel = new AudioChannel(port);
  port.emit('close');
  assert.equal(channel.send('x'), false);
  channel.close();
  const other = new Port();
  const second = new AudioChannel(other);
  second.close();
  assert.ok(other.closed);
  assert.equal(second.send('x'), false);
  assert.deepEqual(other.sent, []);
});
