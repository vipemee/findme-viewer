// Benchmark of the trace drawing on a SYNTHETIC trace (no real data), in a hidden Electron window.
// Run: node_modules\electron\dist\electron.exe scripts\bench-trace.cjs   (NOT with ELECTRON_RUN_AS_NODE)
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hopmap-bench-'));
  await esbuild.build({ entryPoints: [path.join(__dirname, 'bench-trace.entry.mjs')], bundle: true, format: 'iife', outfile: path.join(tmp, 'bench.js') });
  const url = (p) => 'file:///' + p.replace(/\\/g, '/');
  fs.writeFileSync(path.join(tmp, 'bench.html'), `<!doctype html><html><head><link rel="stylesheet" href="${url(path.join(root, 'public/vendor/leaflet.css'))}">
<style>#map{width:1200px;height:800px}</style></head><body><div id="map"></div>
<script src="${url(path.join(root, 'public/vendor/leaflet.js'))}"></script><script src="${url(path.join(tmp, 'bench.js'))}"></script></body></html>`);
  const win = new BrowserWindow({ show: false, width: 1300, height: 900, webPreferences: { backgroundThrottling: false } });
  await win.loadFile(path.join(tmp, 'bench.html'));
  const results = [];
  for (const [label, days] of [['3 days', 3], ['30 days', 30]]) {
    results.push(await win.webContents.executeJavaScript(`window.runBench(${JSON.stringify(label)}, ${days})`));
  }
  console.log(JSON.stringify(results, null, 1));
  fs.rmSync(tmp, { recursive: true, force: true });
  app.quit();
}).catch((e) => { console.error(e); app.exit(1); });
