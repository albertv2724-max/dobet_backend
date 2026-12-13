// Revisa que la app no use funciones que el navegador viejo de las POS (Android 7) no tiene.
// Corre en GitHub antes de armar la APK: si encuentra algo, la APK no se publica.
import compat from 'eslint-plugin-compat';

export default [
  {
    files: ['src/**/*.js'],
    plugins: { compat },
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { window: 'readonly', document: 'readonly', navigator: 'readonly', __APP_VERSION__: 'readonly' } },
    settings: {
      targets: ['chrome 55'],
      // estas sí existen porque src/polyfills.js las agrega
      polyfills: [
        'String.padStart', 'String.padEnd', 'Object.values', 'Object.entries', 'Object.fromEntries',
        'structuredClone', 'Array.flat', 'Array.flatMap', 'Array.at', 'String.replaceAll',
        'String.trimEnd', 'String.trimStart', 'Promise.allSettled', 'Object.hasOwn', 'crypto.randomUUID', 'globalThis',
      ],
    },
    rules: {
      'compat/compat': 'error',
      'no-restricted-properties': ['error', { property: 'formatToParts', message: 'No existe en Chrome 55 (POS Android 7).' }],
    },
  },
];
