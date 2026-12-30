'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

// A rollout can contain large tool results and embedded images. Read up to the
// size observed at open and discard oversized lines without retaining them.
function* lines(fd, size) {
  const buf = Buffer.alloc(64 * 1024);
  const maxLength = 4 * 1024 * 1024;
  const decoder = new StringDecoder('utf8');
  let prefix = '';
  for (let offset = 0; offset < size;) {
    const count = fs.readSync(fd, buf, 0, Math.min(size - offset, buf.length), offset);
    if (!count) break;
    offset += count;
    const parts = decoder.write(buf.subarray(0, count)).split('\n');
    const tail = parts.pop();
    for (const part of parts) {
      if (prefix !== null) yield prefix + part;
      prefix = '';
    }
    if (prefix !== null) {
      prefix += tail;
      if (prefix.length > maxLength) {
        // Keep the record header so an oversized compaction still invalidates
        // evidence from the history it replaced.
        yield prefix.slice(0, 512);
        prefix = null;
      }
    }
  }
  if (prefix) yield prefix + decoder.end();
}

// UserPromptSubmit has a single additionalContext string. Keep the complete
// primer first and separate the existing reminder from it unambiguously.
const reminderBoundary = '\n\n[zensu-workflow-reminder]\n';

function hasPrimer(file, sessionId, primers) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || typeof sessionId !== 'string' || !sessionId) return;
  const isPrimer = message => message?.type === 'message' && message.role === 'developer'
    && Array.isArray(message.content) && message.content.some(part =>
      part?.type === 'input_text' && typeof part.text === 'string'
      && primers.has(part.text.split(reminderBoundary, 1)[0]));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    let verified = false;
    let present = false;
    for (const line of lines(fd, stat.size)) {
      if (!line.includes('"session_meta"') && !line.includes('"compacted"')
          && (present || !line.includes('"developer"'))) continue;
      let item;
      try { item = JSON.parse(line); } catch {
        if (/"type"\s*:\s*"compacted"/.test(line)) present = false;
        continue;
      }
      if (item?.type === 'session_meta') {
        if (item.payload?.id !== sessionId) return;
        verified = true;
      } else if (verified && item?.type === 'compacted') {
        // Codex resumes from the replacement history plus subsequent items.
        const history = item.payload?.replacement_history;
        present = Array.isArray(history) && history.some(isPrimer);
      } else if (verified && item?.type === 'response_item' && isPrimer(item.payload)) {
        present = true;
      }
    }
    if (verified) return present;
  } finally {
    fs.closeSync(fd);
  }
}

function primerPresent(event, primer) {
  try {
    return hasPrimer(event.transcript_path, event.session_id, new Set([primer(false), primer(true)]));
  } catch {
    return undefined;
  }
}

function shouldPrime(input, primer) {
  let event;
  try { event = JSON.parse(input); } catch { return false; }
  if (event?.source === 'compact') return false;
  // On resume, prefer supplying the instructions if history is unavailable.
  return event?.source !== 'resume' || !primerPresent(event, primer);
}

function withMissingPrimer(event, primer, strict, reminder) {
  // Unlike resume this runs on every prompt. Require confirmed absence, so
  // an unreadable or unrelated rollout cannot cause repeated delivery.
  if (primerPresent(event, primer) !== false) return reminder;
  return reminder ? primer(strict) + reminderBoundary + reminder : primer(strict);
}

module.exports = { shouldPrime, withMissingPrimer };
