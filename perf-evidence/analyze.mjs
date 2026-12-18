#!/usr/bin/env node
// Summarise monitor JSONL by soak phase: RSS/heap start/end/max,
// least-squares slope MB/hour, ELD p95 max, CPU mean, handles range.
import fs from 'node:fs';
const mon = fs
  .readFileSync(process.argv[2], 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));
const phases = fs
  .readFileSync(process.argv[3], 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l));
const slope = (pts, key) => {
  if (pts.length < 3) return null;
  const t0 = Date.parse(pts[0].t);
  const xs = pts.map((p) => (Date.parse(p.t) - t0) / 3600000);
  const ys = pts.map((p) => p[key]);
  const mx = xs.reduce((a, b) => a + b) / xs.length,
    my = ys.reduce((a, b) => a + b) / ys.length;
  let num = 0,
    den = 0;
  xs.forEach((x, i) => {
    num += (x - mx) * (ys[i] - my);
    den += (x - mx) ** 2;
  });
  return den ? +(num / den).toFixed(1) : null;
};
const out = [];
for (let i = 0; i < phases.length; i++) {
  const start = Date.parse(phases[i].t);
  const end = i + 1 < phases.length ? Date.parse(phases[i + 1].t) : Infinity;
  const pts = mon.filter(
    (p) => Date.parse(p.t) >= start && Date.parse(p.t) < end,
  );
  if (!pts.length) continue;
  const f = pts[0],
    l = pts[pts.length - 1];
  out.push({
    phase: phases[i].phase,
    minutes: +((Math.min(end, Date.parse(l.t)) - start) / 60000).toFixed(1),
    samples: pts.length,
    rssStart: f.rssMb,
    rssEnd: l.rssMb,
    rssMax: Math.max(...pts.map((p) => p.rssMb)),
    rssSlopeMbPerHour: slope(pts, 'rssMb'),
    heapStart: f.heapUsedMb,
    heapEnd: l.heapUsedMb,
    heapMax: Math.max(...pts.map((p) => p.heapUsedMb)),
    heapSlopeMbPerHour: slope(pts, 'heapUsedMb'),
    heapTotalEnd: l.heapTotalMb,
    externalEnd: l.externalMb,
    eldP95MaxMs: Math.max(...pts.map((p) => p.eldP95Ms || 0)),
    cpuMeanPct: +(
      pts.reduce((a, p) => a + p.cpuPctOneCore, 0) / pts.length
    ).toFixed(1),
    handlesMin: Math.min(...pts.map((p) => p.handles)),
    handlesMax: Math.max(...pts.map((p) => p.handles)),
  });
}
console.log(JSON.stringify(out, null, 1));
