// Arma www/app.js. La versión sale del número que pone GitHub al armar la APK (VERSION_NAME).
import { build } from 'esbuild';

const version = process.env.VERSION_NAME || 'dev';
await build({
  entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'iife', target: 'chrome55',
  outfile: 'www/app.js', define: { __APP_VERSION__: JSON.stringify(version) }, logLevel: 'info',
});
