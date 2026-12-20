import { formatCurrency } from '../../../shared/format-utils.js';
const NS = 'http://www.w3.org/2000/svg';
function svgElement(tag, attributes = {}, text) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text != null) node.textContent = text;
  return node;
}
export function renderFinancialTrendChart({ container, points, series, title, description = '' }) {
  container.replaceChildren();
  container.className = 'grid-container projection-chart-host financial-trend-host';
  const heading = document.createElement('div'); heading.className = 'projection-chart-heading'; heading.textContent = title;
  container.append(heading);
  if (description) { const note = document.createElement('p'); note.className = 'text-secondary'; note.textContent = description; container.append(note); }
  if (!points.length) {
    const empty = document.createElement('p'); empty.className = 'empty-message'; empty.textContent = 'No data matches the selected period and filters.'; container.append(empty); return;
  }
  const width = 960, height = 340, left = 112, right = width - 24, top = 22, bottom = height - 48;
  let minimum = 0, maximum = 0;
  for (const point of points) for (const line of series) {
    minimum = Math.min(minimum, Number(point[line.key] || 0)); maximum = Math.max(maximum, Number(point[line.key] || 0));
  }
  if (minimum === maximum) { minimum -= 1; maximum += 1; }
  const first = Date.parse(points[0].date), last = Date.parse(points.at(-1).date);
  const x = point => left + (right - left) * (Date.parse(point.date) - first) / Math.max(86400000, last - first);
  const y = value => bottom - (bottom - top) * (value - minimum) / (maximum - minimum);
  const svg = svgElement('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': title, class: 'projection-chart financial-trend-chart' });
  svg.append(svgElement('title', {}, title), svgElement('desc', {}, description));
  for (let tick = 0; tick <= 4; tick++) {
    const value = minimum + (maximum - minimum) * tick / 4;
    svg.append(svgElement('line', { x1: left, x2: right, y1: y(value), y2: y(value), class: 'projection-chart-gridline' }));
    svg.append(svgElement('text', { x: left - 8, y: y(value) + 4, 'text-anchor': 'end', class: 'projection-chart-axis-label' }, formatCurrency(value)));
  }
  svg.append(svgElement('line', { x1: left, x2: right, y1: y(0), y2: y(0), class: 'projection-chart-zero-line' }));
  for (const line of series) {
    const path = svgElement('polyline', { points: points.map(point => `${x(point)},${y(point[line.key] || 0)}`).join(' '),
      class: `projection-chart-line trend-series-${line.key}`, stroke: line.color, 'data-series': line.key });
    path.style.stroke = line.color;
    if (line.dashed) path.setAttribute('stroke-dasharray', '8 5');
    svg.append(path);
    for (const point of points) {
      const circle = svgElement('circle', { cx: x(point), cy: y(point[line.key] || 0), r: 3, tabindex: '0', class: 'financial-trend-point', 'data-date': point.date, 'data-value': point[line.key] || 0, 'data-series': line.key });
      circle.style.stroke = line.color;
      circle.append(svgElement('title', {}, `${point.date} · ${line.label}: ${formatCurrency(point[line.key] || 0)}`)); svg.append(circle);
    }
  }
  const step = Math.max(1, Math.ceil(points.length / 6));
  points.forEach((point, index) => { if (index % step === 0 || index === points.length - 1) svg.append(svgElement('text', { x: x(point), y: height - 18, 'text-anchor': 'middle', class: 'projection-chart-axis-label' }, point.date)); });
  const frame = document.createElement('div'); frame.className = 'projection-chart-frame'; frame.append(svg); container.append(frame);
  const legend = document.createElement('div'); legend.className = 'projection-chart-legend';
  for (const line of series) { const label = document.createElement('span'); const key = document.createElement('i'); key.className = 'projection-chart-key'; key.style.background = line.color; label.append(key, line.label); legend.append(label); }
  container.append(legend);
}
