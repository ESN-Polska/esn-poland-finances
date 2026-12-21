import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const TARGET_DIRS = ['src'];

// Audited components where DomSanitizer is explicitly required (SVG chart export, PDF iframe URL, sandboxed email preview)
const ALLOWED_BYPASS_SECURITY_TRUST_FILES = new Set([
  'src/app/tabs/finances/components/budget-charts/budget-charts.component.ts',
  'src/app/tabs/finances/components/document-attachment-preview/document-attachment-preview.component.ts',
  'src/app/tabs/configurations/emailTemplate/emailTemplate.component.ts'
]);

function collectTsFiles(dirPath) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'www' || entry.name === 'out-tsc') continue;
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
    if (/\.(?:innerHTML|outerHTML)\s*=/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden direct innerHTML/outerHTML assignment`);
    }
    if (/\bdocument\.write\s*\(/.test(line) || /\.insertAdjacentHTML\s*\(/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden document.write / insertAdjacentHTML call`);
    }
    if (/\bbypassSecurityTrust(?:Script|Style|Url)\s*\(/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden DomSanitizer bypassSecurityTrust* call`);
    }
    if (
      /\bbypassSecurityTrust(?:Html|ResourceUrl)\s*\(/.test(line) &&
      !ALLOWED_BYPASS_SECURITY_TRUST_FILES.has(relPath)
    ) {
      errors.push(`${relPath}:${lineNum}: Unapproved DomSanitizer bypassSecurityTrust* call`);
    }
    if (/(?:^|[;\s{}])debugger\s*;?\s*$/.test(line)) {
      errors.push(`${relPath}:${lineNum}: Forbidden debugger statement`);
    }
  }

  return errors;
}

const files = TARGET_DIRS.flatMap(dir => collectTsFiles(path.join(ROOT_DIR, dir)));
const allErrors = files.flatMap(lintFile);

if (allErrors.length > 0) {
  console.error(`Front-end lint failed with ${allErrors.length} error(s):`);
  for (const err of allErrors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`Front-end static lint passed (${files.length} files checked).`);
