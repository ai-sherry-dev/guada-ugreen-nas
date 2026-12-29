/**
 * 前端构建：入口 → 单文件 CJS → 包成 IIFE 注册到 window.__GuaDaModuleLoader__。
 * 产物名必须与 index.js 里 registerSlot({ component }) 一致：dist/UgreenNasSettings.js。
 *
 *   node build.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'

const PLUGIN_ID = 'ugreen-nas'
const here = path.dirname(fileURLToPath(import.meta.url))
const dist = path.join(here, 'dist')
const ENTRIES = [{ name: 'UgreenNasSettings', entry: 'src/entries/settings.ts' }]

function wrap(name, code) {
  return `/* ${PLUGIN_ID} ${name} — generated bundle, do not edit by hand */
(function () {
  "use strict";
  var module = { exports: {} };
  var exports = module.exports;
  var require = function (id) {
    if (id === "vue") return window.__GuaDaShared__.vue;
    throw new Error("${PLUGIN_ID}: unexpected external module: " + id);
  };
${code}
  var Component = module.exports && (module.exports.default || module.exports);
  if (!Component) throw new Error("${PLUGIN_ID}: ${name} component export missing");
  window.__GuaDaModuleLoader__.register("${PLUGIN_ID}:${name}", {
    default: Component,
  });
})();
`
}

const only = process.argv[2]
const targets = only ? ENTRIES.filter((e) => e.name === only) : ENTRIES
if (targets.length === 0) {
  console.error(`[${PLUGIN_ID}] unknown entry: ${only}`)
  process.exit(1)
}
if (!only) fs.rmSync(dist, { recursive: true, force: true })
fs.mkdirSync(dist, { recursive: true })

for (const { name, entry } of targets) {
  const cjsFile = path.join(dist, `${name}.cjs.js`)
  const outFile = path.join(dist, `${name}.js`)
  fs.rmSync(outFile, { force: true })
  await build({
    root: here,
    configFile: false,
    plugins: [vue()],
    logLevel: 'warn',
    build: {
      outDir: dist,
      emptyOutDir: false,
      lib: { entry: path.join(here, entry), formats: ['cjs'], fileName: () => `${name}.cjs.js`, cssFileName: name },
      rollupOptions: { external: ['vue'], output: { inlineDynamicImports: true } },
    },
  })
  if (!fs.existsSync(cjsFile)) throw new Error(`[${PLUGIN_ID}] missing build output: ${cjsFile}`)
  const code = fs.readFileSync(cjsFile, 'utf8')
  fs.writeFileSync(outFile, wrap(name, code))
  fs.rmSync(cjsFile, { force: true })
  fs.rmSync(`${cjsFile}.map`, { force: true })
  console.log(`[${PLUGIN_ID}] wrote ${path.relative(process.cwd(), outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(1)} kB)`)
}
