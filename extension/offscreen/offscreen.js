const AUDIO_CONTEXT = typeof window.AudioContext === 'function'
  ? new window.AudioContext()
  : new window.webkitAudioContext();

function playTone(context, start, frequency, duration, volume, type = 'sine') {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, start);

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, volume * 0.18), start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(start);
  oscillator.stop(start + duration + 0.02);
}

async function playSound(state, volume) {
  await AUDIO_CONTEXT.resume();
  const now = AUDIO_CONTEXT.currentTime + 0.02;
  const level = Math.min(1, Math.max(0, Number(volume) || 0.6));

  if (state === 'success') {
    playTone(AUDIO_CONTEXT, now, 523.25, 0.13, level, 'sine');
    playTone(AUDIO_CONTEXT, now + 0.14, 659.25, 0.14, level, 'sine');
    playTone(AUDIO_CONTEXT, now + 0.29, 783.99, 0.24, level, 'sine');
    return;
  }

  if (state === 'error') {
    playTone(AUDIO_CONTEXT, now, 220, 0.2, level, 'sawtooth');
    playTone(AUDIO_CONTEXT, now + 0.22, 164.81, 0.3, level, 'sawtooth');
    return;
  }

  if (state === 'waiting') {
    playTone(AUDIO_CONTEXT, now, 880, 0.1, level, 'triangle');
    playTone(AUDIO_CONTEXT, now + 0.13, 660, 0.1, level, 'triangle');
    playTone(AUDIO_CONTEXT, now + 0.28, 880, 0.16, level, 'triangle');
    return;
  }

  return;
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'PLAY_SOUND') return;
  playSound(message.state, message.volume).catch(() => {});
});

setInterval(() => {
  try {
    chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT' })?.catch?.(() => {});
  } catch {
  }
}, 15000);
