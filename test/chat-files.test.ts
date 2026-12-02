import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readChatFiles } from '../src/cloud/chat-files.js';
import { splitChatMaterials } from '../src/cloud/chat-materials.js';

// Workbook order differs from ZIP entry order, and sparse rows use real Excel coordinates.
const sparseXlsx = 'UEsDBBQAAAAIAOsEfF23wqOsVgAAAHkAAAAPAAAAeGwvd29ya2Jvb2sueG1ssynPL8pOys/PVqjIzckrtiqyVSotyrMqSs0pVrKzKc5ITS0phtIKeYm5qbZKz2fufrp3qpJCkVVmiq1SkZGSPqr80w37Xi7cCpc3BMnrwwzSh1lnBwBQSwMEFAAAAAgA6wR8XcomvgJJAAAAiAAAABoAAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc7MJSs1JLMnMzyvOyCwotrNB5ip4ptgqFRkqKYQkFqWnltgqlecXZRdnpKaWFOuXJGbm6FXk5ijpY9NjhFVPTn56Zh5Mkz6qxQBQSwMEFAAAAAgA6wR8XZskb/pVAAAAcQAAABYAAAB4bC93b3Jrc2hlZXRzL3RhaWwueG1ssynPL8ouzkhNLbGzAVMuiSWJdjZF+eUKRbZK5kp2NskghqO5kkKJrVJmXk5mXmpwSRFQPLPYzqbE7uXMlmebV9joA7Xrg0T0k4EYqBtIIhmnj7AFAFBLAwQUAAAACADrBHxdzMPxMMAAAACiAQAAFwAAAHhsL3dvcmtzaGVldHMvbG9naW4ueG1ssynPL8ouzkhNLbGzAVMuiSWJdjZF+eUKRbZKxkp2NskghqOxkkKJrVJmXk5mXmpwSRFQPLPYzqbE7vmUFU/2dT+d0Pt8+QYbfaAh+iBx/WSoPmdc+l4uank2Z/7z3ZOfzZuDqk8faDfcASZK+nC2KdwxpjgMfdbZ/WzOrqf927G4xMkUZBTEUQT1v9g3+Wnr0mcL2572r3+xvBGPAy1hjnK2xGHo032tzxeue7FuybMp65/snoHby/pI4a+PiBYAUEsBAhQDFAAAAAgA6wR8XbfCo6xWAAAAeQAAAA8AAAAAAAAAAAAAAIABAAAAAHhsL3dvcmtib29rLnhtbFBLAQIUAxQAAAAIAOsEfF3KJr4CSQAAAIgAAAAaAAAAAAAAAAAAAACAAYMAAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc1BLAQIUAxQAAAAIAOsEfF2bJG/6VQAAAHEAAAAWAAAAAAAAAAAAAACAAQQBAAB4bC93b3Jrc2hlZXRzL3RhaWwueG1sUEsBAhQDFAAAAAgA6wR8XczD8TDAAAAAogEAABcAAAAAAAAAAAAAAIABjQEAAHhsL3dvcmtzaGVldHMvbG9naW4ueG1sUEsFBgAAAAAEAAQADgEAAIICAAAAAA==';

const docx = 'UEsDBBQAAAAIAJSwel3b2eOYkgAAAMsAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK1GoyM3JK7Yqt1XKKCkpsNLXL07OSM1NLNbLL0jNA8ql5RflJpYAuUXp+uX5RSkFRfnJqcXFmXnpuTn6RgYGZvq5iZl5SnY25VZJ+SmVILoARBSBiBK7Z4sbns1f+nLZtJcLt9rog0RAZBGYLEBX/Hzhuhfrljyfufvp3qlYFOvDrNBHON8OAFBLAQIUAxQAAAAIAJSwel3b2eOYkgAAAMsAAAARAAAAAAAAAAAAAACAAQAAAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAQABAD8AAADBAAAAAAA=';
const xlsx = 'UEsDBBQAAAAIAJSwel2ONhk8jAAAAJwAAAAPAAAAeGwvd29ya2Jvb2sueG1ssynPL8pOys/PVqjIzckrtiqyVcooKSmw0tcvTs5IzU0s1ssvSM0DyqXlF+UmlgC5Ren6+WlpmcmpLvnJpbmpeSX6RgYGZvpFqTmJJZn5ecUZmQXFSnY2xRmpqSXFUFohLzE31Vbp6ex5T/dOej5lxZN93UoKRVaZKbZKRZ4phkr6djb6MA36MBfZAQBQSwMEFAAAAAgAlLB6XT4j/sxEAAAAWAAAABoAAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc7MJSs1JLMnMzyvOyCwotrNB5ip4ptgqFXmmGCophCQWpaeW2CqV5xdlF2ekppYU66dWJOYW5KTqVeTmKOnb2eijGgQAUEsDBBQAAAAIAJSwel31cCzTLgAAADwAAAAUAAAAeGwvc2hhcmVkU3RyaW5ncy54bWyzKS4usbMpzrSzKbKzKbF7PnP3071TbfSBYvpFULFnHROeds2Hi+mDFOuDtAEAUEsDBBQAAAAIAJSwel3Cr5DwdgAAAJ8AAAAZAAAAeGwvd29ya3NoZWV0cy9leGFtcGxlLnhtbLMpzy/KLs5ITS2xswFTLokliXY2RfnldjbJCiW2SsVKdjZldgY2+mV2NvrJUMHMvJzMvNTgkiKgZGaxnU2J3bPFDc/mL325bNrLhVtt9IGG6YPEwRrsbNLs/PzjfTz9vDU0bfTTQOYZGsEN1AfbpY9kuT7CTQBQSwECFAMUAAAACACUsHpdjjYZPIwAAACcAAAADwAAAAAAAAAAAAAAgAEAAAAAeGwvd29ya2Jvb2sueG1sUEsBAhQDFAAAAAgAlLB6XT4j/sxEAAAAWAAAABoAAAAAAAAAAAAAAIABuQAAAHhsL19yZWxzL3dvcmtib29rLnhtbC5yZWxzUEsBAhQDFAAAAAgAlLB6XfVwLNMuAAAAPAAAABQAAAAAAAAAAAAAAIABNQEAAHhsL3NoYXJlZFN0cmluZ3MueG1sUEsBAhQDFAAAAAgAlLB6XcKvkPB2AAAAnwAAABkAAAAAAAAAAAAAAIABlQEAAHhsL3dvcmtzaGVldHMvZXhhbXBsZS54bWxQSwUGAAAAAAQABAAOAQAAQgIAAAAA';

const upload = (name: string, content: string, mimeType = 'application/octet-stream') => ({ name, mimeType, content });
const base64 = (text: string) => Buffer.from(text).toString('base64');

test('accepts plain QA text with Windows Unicode and detects PNG independently of declared MIME', async () => {
  const windows = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('测试,预期首页打开', 'utf16le')]).toString('base64');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBFcAAAAASUVORK5CYII=';
  const [text, image, unsupported] = await readChatFiles([upload('cases.csv', windows), upload('screen.png', png), upload('program.exe', base64('binary program'))]);
  assert.equal(text.text, '测试,预期首页打开');
  assert.equal(text.status, 'read');
  assert.deepEqual(image.image, { mimeType: 'image/png', data: png });
  assert.equal(unsupported.status, 'warning');
  assert.equal(unsupported.text, undefined);
});

test('extracts Word paragraphs and Excel cells without evaluating embedded formulas', async () => {
  const [word, sheet] = await readChatFiles([upload('用例.docx', docx), upload('回归.xlsx', xlsx)]);
  assert.equal(word.text, '检查首页\n确认登录');
  assert.equal(sheet.text, '工作表：回归用例\n登录成功 | 检查首页 | 12');
});

test('retains workbook order, row and column coordinates, and explicit and implicit blanks', async () => {
  const [sheet] = await readChatFiles([upload('回归.xlsx', sparseXlsx)]);
  assert.equal(sheet.status, 'read');
  assert.deepEqual(sheet.worksheets?.map(({ name }) => name), ['登录', '尾页']);
  assert.deepEqual(sheet.worksheets?.[0].rows.map(({ number }) => number), [3, 4, 5, 9]);
  assert.deepEqual(sheet.worksheets?.[0].rows[2].cells.map(({ ref, column, value }) => [ref, column, value]), [
    ['A5', 1, '手机号'], ['B5', 2, ''], ['C5', 3, '手机号输入框可见'],
  ]);
  assert.match(sheet.text || '', /用例名称 \|  \| 预期结果/);
  assert.match(sheet.text || '', / \|  \| 待确认支付结果/);
  const materials = splitChatMaterials('执行附件用例', [sheet])!;
  assert.deepEqual(materials.map(({ sourceName }) => sourceName), ['回归.xlsx · 登录!5', '回归.xlsx · 登录!9', '回归.xlsx · 尾页']);
  assert.match(materials[1].text, /预期结果：待确认支付结果/);
});

test('fails closed on an oversized archive and malformed file input', async () => {
  const archive = Buffer.from(docx, 'base64');
  const directory = archive.indexOf(Buffer.from('504b0102', 'hex'));
  archive.writeUInt32LE(7 * 1024 * 1024, directory + 24);
  const files = await readChatFiles([upload('oversized.docx', archive.toString('base64')), upload('broken.txt', '!!!!')]);
  assert(files.every((file) => file.status === 'warning' && file.text === undefined));
});

function testPdf() {
  const instructions = 'BT /F1 12 Tf 72 700 Td (Check Home) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${instructions.length} >>\nstream\n${instructions}\nendstream`,
  ];
  let source = '%PDF-1.4\n';
  const crossReferences = ['0000000000 65535 f \n'];
  objects.forEach((object, index) => {
    crossReferences.push(`${String(source.length).padStart(10, '0')} 00000 n \n`);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  return base64(source + `xref\n0 6\n${crossReferences.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${source.length}\n%%EOF\n`);
}

test('extracts selectable PDF text and reports broken PDF input', async () => {
  const [pdf, broken] = await readChatFiles([upload('check.pdf', testPdf()), upload('broken.pdf', base64('not a PDF'))]);
  assert.equal(pdf.text, 'Check Home');
  assert.equal(broken.status, 'warning');
  assert.match(broken.message || '', /PDF/);
});
