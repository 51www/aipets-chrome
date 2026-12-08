export function createNativeMessaging({ onMessage, onDisconnect } = {}) {
  let buffer = Buffer.alloc(0);

  function send(message) {
    const payload = Buffer.from(JSON.stringify(message), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    process.stdout.write(Buffer.concat([header, payload]));
  }

  function handleChunk(chunk) {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const messageLength = buffer.readUInt32LE(0);
      if (messageLength <= 0 || messageLength > 10 * 1024 * 1024) {
        buffer = Buffer.alloc(0);
        return;
      }

      if (buffer.length < 4 + messageLength) {
        return;
      }

      const raw = buffer.subarray(4, 4 + messageLength).toString('utf8');
      buffer = buffer.subarray(4 + messageLength);

      try {
        onMessage?.(JSON.parse(raw));
      } catch {
      }
    }
  }

  process.stdin.on('data', handleChunk);
  process.stdin.on('end', () => onDisconnect?.());

  return {
    send
  };
}
