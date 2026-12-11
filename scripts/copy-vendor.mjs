import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const vendorDir = path.join(rootDir, 'media', 'vendor');

const assets = [
  {
    src: path.join(rootDir, 'node_modules', 'cytoscape', 'dist', 'cytoscape.min.js'),
    dest: path.join(vendorDir, 'cytoscape.min.js'),
  },
  {
    src: path.join(rootDir, 'node_modules', 'dagre', 'dist', 'dagre.min.js'),
    dest: path.join(vendorDir, 'dagre.min.js'),
  },
  {
    src: path.join(rootDir, 'node_modules', 'cytoscape-dagre', 'cytoscape-dagre.js'),
    dest: path.join(vendorDir, 'cytoscape-dagre.js'),
  },
];

fs.mkdirSync(vendorDir, { recursive: true });

for (const asset of assets) {
  if (!fs.existsSync(asset.src)) {
    throw new Error(`Missing vendor source asset: ${asset.src}. Run "npm install" first.`);
  }
  fs.copyFileSync(asset.src, asset.dest);
  const bytes = fs.statSync(asset.dest).size;
  console.log(`Copied ${path.relative(rootDir, asset.src)} -> ${path.relative(rootDir, asset.dest)} (${bytes} bytes)`);
}
