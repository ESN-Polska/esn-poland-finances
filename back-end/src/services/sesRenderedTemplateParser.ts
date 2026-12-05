export interface ParsedSesRenderedTemplate {
  html: string;
  subject: string;
}

interface ParsedMimeSection {
  headers: Record<string, string>;
  body: string;
}

function decodeBuffer(buffer: Buffer, charset: string): string {
  const normalized = (charset || 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(normalized).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

/**
 * Decodes a Quoted-Printable (RFC 2045) string into text using the given charset.
 */
export function decodeQuotedPrintable(input: string, charset = 'utf-8'): string {
  if (!input) return '';

  // Remove Quoted-Printable soft line breaks (= followed by optional spaces/tabs and CRLF/LF)
  const unfolded = input.replace(/=[ \t]*\r?\n/g, '');
  const chunks: Buffer[] = [];
  const hexRegex = /=([0-9A-Fa-f]{2})/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = hexRegex.exec(unfolded)) !== null) {
    if (match.index > lastIndex) {
      chunks.push(Buffer.from(unfolded.slice(lastIndex, match.index), 'utf8'));
    }
    chunks.push(Buffer.from([parseInt(match[1], 16)]));
    lastIndex = hexRegex.lastIndex;
  }

  if (lastIndex < unfolded.length) {
    chunks.push(Buffer.from(unfolded.slice(lastIndex), 'utf8'));
  }

  return decodeBuffer(Buffer.concat(chunks), charset);
}

/**
 * Unfolds RFC 2822 header lines and decodes RFC 2047 encoded-words (=?charset?Q|B?...?=).
 */
export function decodeMimeHeaderValue(rawValue: string): string {
  if (!rawValue) return '';

  const unfolded = rawValue.replace(/\r?\n[ \t]+/g, ' ').trim();
  // RFC 2047 §6.2: whitespace between adjacent encoded-words is ignored
  const collapsed = unfolded.replace(
    /(=\?[^?]+\?[QBqb]\?[^?]*\?=)[ \t]+(?==\?[^?]+\?[QBqb]\?[^?]*\?=)/g,
    '$1'
  );

  return collapsed.replace(
    /=\?([^?]+)\?([QBqb])\?([^?]*)\?=/g,
    (_full, charset: string, encoding: string, encodedText: string) => {
      if (encoding.toUpperCase() === 'B') {
        return decodeBuffer(Buffer.from(encodedText, 'base64'), charset);
      }
      const qNormalized = encodedText.replace(/_/g, ' ');
      return decodeQuotedPrintable(qNormalized, charset);
    }
  );
}

function splitMimeSection(raw: string): ParsedMimeSection | null {
  const match = raw.match(/\r?\n\r?\n/);
  if (!match || match.index === undefined) {
    return null;
  }

  const rawHeaderBlock = raw.slice(0, match.index);
  const body = raw.slice(match.index + match[0].length);
  const unfoldedLines = rawHeaderBlock.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);

  const headers: Record<string, string> = {};
  for (const line of unfoldedLines) {
    if (!line.trim()) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      return null;
    }
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/i.test(name)) {
      return null;
    }
    const value = line.slice(colonIdx + 1).trim();
    headers[name] = value;
  }

  if (Object.keys(headers).length === 0) {
    return null;
  }

  return { headers, body };
}

function extractCharset(contentType: string): string {
  const match = contentType.match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return match ? match[1] : 'utf-8';
}

function extractBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function decodeBodyByEncoding(body: string, transferEncoding: string, charset: string): string {
  const encoding = (transferEncoding || '').trim().toLowerCase();
  if (encoding === 'quoted-printable') {
    return decodeQuotedPrintable(body, charset);
  }
  if (encoding === 'base64') {
    return decodeBuffer(Buffer.from(body.replace(/\s+/g, ''), 'base64'), charset);
  }
  return body;
}

function splitMultipartParts(body: string, boundary: string): string[] {
  const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const delimiterRegex = new RegExp(`(?:^|\\r?\\n)--${escapedBoundary}(--)?[ \\t]*(?:\\r?\\n|$)`, 'g');

  const markers: Array<{ index: number; length: number; isClosing: boolean }> = [];
  let match: RegExpExecArray | null;
  while ((match = delimiterRegex.exec(body)) !== null) {
    markers.push({
      index: match.index,
      length: match[0].length,
      isClosing: Boolean(match[1])
    });
  }

  const parts: string[] = [];
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].isClosing) break;
    const contentStart = markers[i].index + markers[i].length;
    const contentEnd = i + 1 < markers.length ? markers[i + 1].index : body.length;
    if (contentEnd >= contentStart) {
      parts.push(body.slice(contentStart, contentEnd));
    }
  }
  return parts;
}

function extractHtmlFromSection(section: ParsedMimeSection): { html: string | null; textFallback: string | null } {
  const contentType = (section.headers['content-type'] || 'text/html').toLowerCase();
  const transferEncoding = section.headers['content-transfer-encoding'] || '';
  const charset = extractCharset(contentType);

  if (contentType.startsWith('multipart/')) {
    const boundary = extractBoundary(section.headers['content-type'] || '');
    if (boundary) {
      const parts = splitMultipartParts(section.body, boundary);
      let textFallback: string | null = null;
      for (const rawPart of parts) {
        const parsedPart = splitMimeSection(rawPart);
        if (!parsedPart) continue;
        const result = extractHtmlFromSection(parsedPart);
        if (result.html !== null) {
          return result;
        }
        if (textFallback === null && result.textFallback !== null) {
          textFallback = result.textFallback;
        }
      }
      return { html: null, textFallback };
    }
  }

  const decoded = decodeBodyByEncoding(section.body, transferEncoding, charset);
  if (contentType.includes('text/html') || !section.headers['content-type']) {
    return { html: decoded, textFallback: null };
  }
  if (contentType.includes('text/plain')) {
    return { html: null, textFallback: decoded };
  }
  return { html: null, textFallback: null };
}

/**
 * Extracts and decodes the HTML body and Subject header from the raw MIME output
 * returned by AWS SES TestRenderEmailTemplateCommand.
 */
export function parseSesRenderedTemplate(rawRendered: string): ParsedSesRenderedTemplate {
  if (!rawRendered) {
    return { html: '', subject: '' };
  }

  const topSection = splitMimeSection(rawRendered);
  if (!topSection) {
    const htmlStartIndex = rawRendered.search(/<!DOCTYPE|<html/i);
    return {
      html: htmlStartIndex > 0 ? rawRendered.slice(htmlStartIndex) : rawRendered,
      subject: ''
    };
  }

  const subject = topSection.headers['subject']
    ? decodeMimeHeaderValue(topSection.headers['subject'])
    : '';

  const extracted = extractHtmlFromSection(topSection);
  const rawHtml = extracted.html ?? extracted.textFallback ?? '';

  return {
    html: rawHtml.trim(),
    subject
  };
}
