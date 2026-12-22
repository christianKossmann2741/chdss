// Pictures for the latency benchmark. Frame n always looks the same, so the viewer can draw the
// original again and compare. The top left corner carries the time of capture and the frame number.
(() => {
  const CELL = 16;
  const WORDS = 'const await peer stream track sender receiver return function export import frame buffer window screen source audio video codec encode decode bitrate latency capture network relay viewer studio'.split(' ');
  const random = seed => () => { seed = Math.imul(seed ^ (seed >>> 15), 2246822519) + 0x9e3779b9 >>> 0; return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296; };
  const cache = new Map();
  function once(key, width, height, draw) {
    if (!cache.has(key)) { const canvas = new OffscreenCanvas(width, height); draw(canvas.getContext('2d')); cache.set(key, canvas); }
    return cache.get(key);
  }
  const page = (width, height, number) => once(`page ${width} ${number}`, width, height * 2, context => {
    const next = random(number * 7919 + 13), dark = number % 2;
    const colors = dark ? ['#cdd6f4', '#f38ba8', '#a6e3a1', '#89b4fa'] : ['#222', '#a31515', '#0b5394', '#137333'];
    context.fillStyle = dark ? '#1e1e2e' : '#fbfbf8'; context.fillRect(0, 0, width, height * 2);
    context.font = `${Math.round(height / 72)}px monospace`;
    const line = Math.round(height / 50);
    for (let y = line * 2; y < height * 2; y += line) {
      let x = width * (0.02 + Math.floor(next() * 5) * 0.02);
      for (let n = 3 + Math.floor(next() * 12); n > 0 && x < width * 0.95; n--) {
        const word = WORDS[Math.floor(next() * WORDS.length)];
        context.fillStyle = colors[Math.floor(next() * colors.length)];
        context.fillText(word, x, y); x += context.measureText(`${word} `).width;
      }
    }
  });
  const texture = () => once('texture', 2600, 2600, context => {
    const next = random(42);
    context.fillStyle = '#304050'; context.fillRect(0, 0, 2600, 2600);
    for (let i = 0; i < 9000; i++) {
      context.fillStyle = `hsl(${Math.floor(next() * 360)} ${30 + next() * 50}% ${15 + next() * 65}% / .55)`;
      const size = 6 + next() * 90; context.beginPath();
      if (next() > 0.5) context.arc(next() * 2600, next() * 2600, size, 0, 7); else context.rect(next() * 2600, next() * 2600, size * 1.6, size);
      context.fill();
    }
  });
  globalThis.BenchScene = {
    CELL,
    /** `text`: pages that scroll. `cuts`: a new page every second. `motion`: a moving, zooming picture. */
    draw(context, n, width, height, kind, stamp, fps) {
      const t = n / fps;
      if (kind === 'text') context.drawImage(page(width, height, Math.floor(t / 6)), 0, -Math.round(Math.max(0, Math.min(1, (t % 6 - 1.5) / 2)) * height * 0.9));
      else if (kind === 'cuts') context.drawImage(page(width, height, Math.floor(t)), 0, 0);
      else { const size = 1500 + Math.sin(t * 0.25) * 250; context.drawImage(texture(), 340 + Math.sin(t * 0.35) * 330, 700 + Math.cos(t * 0.45) * 380, size, size * height / width, 0, 0, width, height); }
      for (const [row, value] of [stamp >>> 0, n >>> 0].entries()) for (let bit = 0; bit < 32; bit++) {
        context.fillStyle = (value >>> bit) & 1 ? '#fff' : '#000'; context.fillRect(bit * CELL, row * CELL, CELL, CELL);
      }
    }
  };
})();
