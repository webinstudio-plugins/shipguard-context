import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function buildSurface(name) {
  const srcDir = path.join(__dirname, 'static', name, 'src');
  const distDir = path.join(__dirname, 'static', name, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(srcDir, 'main.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    outfile: path.join(distDir, 'app.js'),
  });

  fs.copyFileSync(path.join(srcDir, 'styles.css'), path.join(distDir, 'styles.css'));
  fs.copyFileSync(path.join(srcDir, 'index.html'), path.join(distDir, 'index.html'));
  console.log(`Built Forge Custom UI: static/${name}/dist`);
}

await buildSurface('panel');
await buildSurface('console');
