import test from 'node:test';
import * as assert from 'node:assert';
import {
  decodeMimeHeaderValue,
  decodeQuotedPrintable,
  parseSesRenderedTemplate
} from '../src/services/sesRenderedTemplateParser';

test('decodeQuotedPrintable decodes soft line breaks, =3D attributes, =20 spaces, and UTF-8 Polish characters', () => {
  const qp = [
    '<div class=3D"brand-header" style=3D"background-color: #f8fafc;">',
    '  <img src=3D"https://finances.esn-poland.link/assets/logo.png" class=3D"bran=',
    'd-logo" />',
    '  <p>Your financial request <b>1/2026</b> has bee=',
    'n verified and approved for payout!</p>',
    '  <div>=C5=9Arodki zostan=C4=85 wyp=C5=82acone dzie=C5=84 po NA (co mie=',
    '=C5=9Bci si=C4=99 w 14 dniach po zatwierdzeniu zgodnie z zasadami)=20</div>',
    '  <a href=3D"https://finances.esn-poland.link/t/requests/view/1/2026" class=',
    '=3D"btn">View Request</a>',
    '</div>'
  ].join('\r\n');

  const decoded = decodeQuotedPrintable(qp);
  assert.ok(decoded.includes('<div class="brand-header" style="background-color: #f8fafc;">'));
  assert.ok(decoded.includes('<img src="https://finances.esn-poland.link/assets/logo.png" class="brand-logo" />'));
  assert.ok(decoded.includes('has been verified and approved for payout!'));
  assert.ok(decoded.includes('Środki zostaną wypłacone dzień po NA (co mieści się w 14 dniach po zatwierdzeniu zgodnie z zasadami) '));
  assert.ok(decoded.includes('<a href="https://finances.esn-poland.link/t/requests/view/1/2026" class="btn">View Request</a>'));
  assert.ok(!decoded.includes('=3D'));
  assert.ok(!decoded.includes('=C5=9A'));
});

test('decodeMimeHeaderValue decodes RFC 2047 Q and B encoded subjects including folded headers', () => {
  const qHeader = '=?UTF-8?Q?Wyp=C5=82ata_=C5=9Brodk=C3=B3w_dla_wniosku?=\r\n =?UTF-8?Q?_1/2026?=';
  assert.strictEqual(decodeMimeHeaderValue(qHeader), 'Wypłata środków dla wniosku 1/2026');

  const bText = Buffer.from('Wniosek finansowy 1/2026 został zatwierdzony', 'utf8').toString('base64');
  const bHeader = `=?UTF-8?B?${bText}?=`;
  assert.strictEqual(decodeMimeHeaderValue(bHeader), 'Wniosek finansowy 1/2026 został zatwierdzony');
});

test('parseSesRenderedTemplate extracts and decodes single-part quoted-printable HTML and Subject', () => {
  const rawSesMime = [
    'Date: Sat, 5 Dec 2026 12:34:00 +0000',
    'Subject: =?UTF-8?Q?Wniosek_finansowy_1/2026_zosta=C5=82_zatwierdzony?=',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<!DOCTYPE html>',
    '<html>',
    '<body>',
    '<div class=3D"callout-box">=C5=9Arodki zostan=C4=85 wyp=C5=82acone</div>',
    '</body>',
    '</html>'
  ].join('\r\n');

  const parsed = parseSesRenderedTemplate(rawSesMime);
  assert.strictEqual(parsed.subject, 'Wniosek finansowy 1/2026 został zatwierdzony');
  assert.strictEqual(
    parsed.html,
    '<!DOCTYPE html>\r\n<html>\r\n<body>\r\n<div class="callout-box">Środki zostaną wypłacone</div>\r\n</body>\r\n</html>'
  );
});

test('parseSesRenderedTemplate extracts text/html from multipart/alternative and strips boundaries', () => {
  const boundary = '----=_Part_12345_67890.1796474878';
  const rawSesMultipart = [
    'Subject: Payment processed for financial request 1/2026',
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative;`,
    `\tboundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Wyp=C5=82ata zrealizowana',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<!DOCTYPE html><html><body><p class=3D"msg">Wyp=C5=82ata zrealizowana</p></body></html>',
    `--${boundary}--`,
    ''
  ].join('\r\n');

  const parsed = parseSesRenderedTemplate(rawSesMultipart);
  assert.strictEqual(parsed.subject, 'Payment processed for financial request 1/2026');
  assert.strictEqual(
    parsed.html,
    '<!DOCTYPE html><html><body><p class="msg">Wypłata zrealizowana</p></body></html>'
  );
  assert.ok(!parsed.html.includes(boundary));
});

test('parseSesRenderedTemplate supports base64 text/html parts and plain HTML fallback', () => {
  const htmlContent = '<!DOCTYPE html><html><body><p>Zażółć gęślą jaźń</p></body></html>';
  const rawBase64 = [
    'Subject: Test Base64',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(htmlContent, 'utf8').toString('base64')
  ].join('\r\n');

  const parsedBase64 = parseSesRenderedTemplate(rawBase64);
  assert.strictEqual(parsedBase64.subject, 'Test Base64');
  assert.strictEqual(parsedBase64.html, htmlContent);

  const parsedPlain = parseSesRenderedTemplate(htmlContent);
  assert.strictEqual(parsedPlain.subject, '');
  assert.strictEqual(parsedPlain.html, htmlContent);
});
