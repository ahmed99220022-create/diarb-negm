// Staging-only preload (node --require): samples RSS/heap/external,
// event-loop delay (perf_hooks), active handles/requests, CPU.
// Writes JSON lines to $PERF_MONITOR_LOG every 5s. Not app code.
const fs = require('fs');
const { monitorEventLoopDelay } = require('perf_hooks');
const out = process.env.PERF_MONITOR_LOG;
if (out) {
  const eld = monitorEventLoopDelay({ resolution: 20 });
  eld.enable();
  let lastCpu = process.cpuUsage();
  let lastT = Date.now();
  const tick = () => {
    const m = process.memoryUsage();
    const cpu = process.cpuUsage(lastCpu);
    const now = Date.now();
    const wallUs = (now - lastT) * 1000;
    lastCpu = process.cpuUsage();
    lastT = now;
    const rec = {
      t: new Date(now).toISOString(),
      pid: process.pid,
      rssMb: +(m.rss / 1048576).toFixed(1),
      heapUsedMb: +(m.heapUsed / 1048576).toFixed(1),
      heapTotalMb: +(m.heapTotal / 1048576).toFixed(1),
      externalMb: +(m.external / 1048576).toFixed(1),
      arrayBuffersMb: +((m.arrayBuffers || 0) / 1048576).toFixed(1),
      eldMeanMs: +(eld.mean / 1e6).toFixed(2),
      eldP95Ms: +(eld.percentile(95) / 1e6).toFixed(2),
      eldMaxMs: +(eld.max / 1e6).toFixed(2),
      cpuPctOneCore: +((100 * (cpu.user + cpu.system)) / wallUs).toFixed(1),
      handles: process._getActiveHandles().length,
      requests: process._getActiveRequests().length,
    };
    eld.reset();
    try {
      // Rotation (coverage-infra P2-10): cap the log at ~10MB,
      // keeping one previous generation.
      try {
        if (fs.statSync(out).size > 10 * 1024 * 1024)
          fs.renameSync(out, out + '.1');
      } catch {
        /* first write */
      }
      fs.appendFileSync(out, JSON.stringify(rec) + '\n');
    } catch {
      /* ignore */
    }
  };
  const iv = setInterval(tick, 5000);
  iv.unref();
  tick();
  // Diagnostic only (needs --expose-gc): SIGWINCH forces GC (SIGUSR2 terminated the Nest app in staging despite the handler; do not use it) so idle
  // heap-after-GC separates live retention (leak) from uncollected
  // garbage / V8 working set.
  process.on('SIGWINCH', () => {
    // GC forcing is opt-in (coverage-infra P2-10): a stray SIGWINCH
    // (terminal resize) must not stall a process that loaded this.
    if (process.env.PERF_MONITOR_GC === '1' && global.gc) {
      global.gc();
      global.gc();
    }
    tick();
  });
}
