const stateCopy = {
  idle: { label: '' },
  thinking: { label: '让我想想…' },
  running: { label: '正在干活' },
  waiting: { label: '等你一下' },
  success: { label: '搞定！' },
  error: { label: '哎呀…' }
};

const bubbleText = document.querySelector('#bubbleText');
const pet = document.querySelector('.pet');
let successTimer = null;

function post(action, payload = {}) {
  try {
    window.webkit?.messageHandlers?.pet?.postMessage({ action, ...payload });
  } catch {
  }
}

window.setPetState = function setPetState(state) {
  const next = stateCopy[state] ? state : 'idle';
  if (successTimer) {
    clearTimeout(successTimer);
    successTimer = null;
  }

  document.body.dataset.state = next;
  bubbleText.textContent = stateCopy[next].label;

  if (next === 'success') {
    successTimer = setTimeout(() => {
      document.body.dataset.state = 'idle';
      bubbleText.textContent = stateCopy.idle.label;
      successTimer = null;
    }, 2400);
  }
};

window.setPetSkin = function setPetSkin(skin) {
  document.body.dataset.skin = skin || 'default';
};

window.setPetConnection = function setPetConnection() {
};

let dragging = false;
let lastX = 0;
let lastY = 0;

pet.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  dragging = true;
  lastX = event.screenX;
  lastY = event.screenY;
  try {
    pet.setPointerCapture(event.pointerId);
  } catch {
  }
  event.preventDefault();
});

window.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  const dx = event.screenX - lastX;
  const dy = event.screenY - lastY;
  if (dx === 0 && dy === 0) return;
  lastX = event.screenX;
  lastY = event.screenY;
  post('drag', { dx, dy });
});

window.addEventListener('pointerup', () => {
  dragging = false;
});

window.addEventListener('pointercancel', () => {
  dragging = false;
});

document.addEventListener('contextmenu', (event) => {
  event.preventDefault();
});
