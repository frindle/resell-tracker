// Splits a Server-Sent-Events text buffer into the JSON payloads of its `data:`
// events. Events end at a blank line; a trailing partial event is returned as
// `rest` to be put in front of the next chunk. Comments (": ping") are dropped.
export function parseSse(buffer: string): { events: unknown[]; rest: string } {
  const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');
  const rest = parts.pop() ?? '';
  const events: unknown[] = [];
  for (const part of parts) {
    const data = part.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    if (data) events.push(JSON.parse(data));
  }
  return { events, rest };
}
