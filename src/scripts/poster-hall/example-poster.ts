import { extra, rows, paperTitle } from '../../data/example';
import { C, drawPaw, type PosterInfo } from './posters';

// An unreviewed worked example, separate from the simulated acceptances on other stands.
export const example: PosterInfo = {
  id: '#0001',
  title: paperTitle,
  topic: 'Agents',
  outstanding: false,
  scores: [],
  chart: 'bars',
  gain: '',
};

export function drawExample() {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = Math.round(canvas.width * 1.414);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(2, 2);
  const ink = C.ink;
  const mono = 'ui-monospace, Menlo, monospace';
  function text(value: string, x: number, y: number, font: string, color = ink) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y);
  }
  ctx.fillStyle = '#fcfbf6';
  ctx.fillRect(0, 0, 600, 850);
  ctx.fillStyle = C.accent;
  ctx.fillRect(0, 0, 600, 220);
  drawPaw(ctx, 36, 26, 25, ink);
  text('ROAR 2027', 72, 48, '900 27px Dinish');
  text('EXAMPLE PAPER 0001', 366, 44, '17px ' + mono);
  text('When Two Wrong Numbers', 34, 122, '900 55px Dinish');
  text('Agree in a Results Table', 34, 181, '900 55px Dinish');
  text('Can a reviewer trust two numbers that agree?', 36, 272, '900 32px Dinish');
  text(
    'We planted errors in ' + rows[2].errors + ' synthetic tables. Some changed',
    36,
    310,
    '23px Dinish',
  );
  text('both the printed count and its percentage.', 36, 339, '23px Dinish');
  ctx.fillStyle = ink;
  ctx.fillRect(0, 374, 600, 230);
  text('SHARE OF ERRORS DETECTED', 36, 416, '16px ' + mono, C.accent);
  rows.forEach((row, i) => {
    const y = 464 + 50 * i;
    text(row.label, 36, y, '900 27px Dinish', '#ffffff');
    ctx.fillStyle = '#294760';
    ctx.fillRect(155, y - 20, 296, 21);
    ctx.fillStyle = i === 2 ? C.accent : '#a3d8f6';
    ctx.fillRect(155, y - 20, 296 * row.rate, 21);
    ctx.textAlign = 'right';
    text(row.percent, 564, y, 'bold 23px ' + mono, '#ffffff');
    ctx.textAlign = 'left';
  });
  text(extra + ' more errors', 34, 686, '900 66px Dinish');
  text('Recounting the original observations caught errors', 36, 728, '23px Dinish');
  text('that the printed count and range checks missed.', 36, 756, '23px Dinish');
  ctx.fillStyle = ink;
  ctx.fillRect(36, 794, 528, 1);
  text('CLAIM C1    /    TABLE 1', 36, 825, '16px ' + mono);
  text('CPU  ·  OFFLINE', 414, 825, '16px ' + mono);
  return canvas;
}
