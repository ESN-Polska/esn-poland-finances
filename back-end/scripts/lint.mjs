import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const TARGET_DIRS = ['src', 'deploy', 'test'];

function collectTsFiles(dirPath) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'cdk.out') continue;
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isCommentOnlyLine(line) {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*')
  );
}

function lintFile(filePath) {
  const relPath = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const errors = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (/^(<{7}|={7}|>{7})(\s|$)/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Unresolved merge conflict marker`);
    }

    if (isCommentOnlyLine(line)) continue;

    if (/\beval\s*\(/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden use of eval()`);
    }
    if (/\bnew\s+Function\s*\(/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden use of new Function()`);
    }
    if (/(?:^|[;\s{}])debugger\s*;?\s*$/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden debugger statement`);
    }
    if (/rejectUnauthorized\s*:\s*false/.test(line) || /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden TLS verification bypass`);
    }
  }

  // Detect silent catch {} blocks wrapping ddb.get/put/update/delete in src/
  if (relPath.startsWith('src/')) {
    const silentDdbCatchRe = /\btry\s*\{[\s\S]{0,400}?\bddb\.(?:get|put|update|delete)\s*\([\s\S]{0,400}?\}\s*catch\s*(?:\(\s*[^)]*\s*\))?\s*\{\s*\}/g;
    let match;
    while ((match = silentDdbCatchRe.exec(content)) !== null) {
      const lineNum = content.slice(0, match.index).split(/\r?\n/).length;
      errors.push(
        `${relPath}:${lineNum}: Silent catch {} around ddb operation (fail closed or use getDdbRecordOrNull)`
      );
    }
  }

  return errors;
}

const files = TARGET_DIRS.flatMap(dir => collectTsFiles(path.join(ROOT_DIR, dir)));
const allErrors = files.flatMap(lintFile);

if (allErrors.length > 0) {
  console.error(`Back-end lint failed with ${allErrors.length} error(s):`);
  for (const err of allErrors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`Back-end static lint passed (${files.length} files checked).`);
