import JSZip from 'jszip';

// Small books in every format, made on the spot so no binary files live in the repository.

export const CHAPTERS = ['The Harbour', 'The Storm', 'The Lighthouse'];

const paragraphs = (chapter: number) =>
  Array.from({ length: 14 }, (_, i) =>
    i === 9 && chapter === 2
      ? 'High on the rocks the keeper’s café glowed, and a zebra looked out of the window.'
      : `Paragraph ${i + 1} of chapter ${chapter + 1}. The sea was calm and the boats lay still while the town slept under the moon.`,
  );

export interface TestBook {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

const book = (name: string, data: string | Uint8Array): TestBook => ({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(data) });

export const text = () => book('Sea Story.txt', CHAPTERS.map((title, i) => [`Chapter ${i + 1}: ${title}`, ...paragraphs(i), ...paragraphs(9)].join('\n\n')).join('\n\n'));

export async function epub() {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  );
  const ids = CHAPTERS.map((_, i) => `c${i + 1}`);
  zip.file(
    'OEBPS/book.opf',
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">sea-story</dc:identifier><dc:title>Sea Story</dc:title><dc:creator>Ada Writer</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${ids.map((id) => `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${ids.map((id) => `<itemref idref="${id}"/>`).join('')}</spine></package>`,
  );
  const page = (title: string, body: string) =>
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;
  zip.file(
    'OEBPS/nav.xhtml',
    page('Contents', `<nav epub:type="toc"><ol>${CHAPTERS.map((title, i) => `<li><a href="${ids[i]}.xhtml">${title}</a></li>`).join('')}</ol></nav>`),
  );
  CHAPTERS.forEach((title, i) =>
    zip.file(`OEBPS/${ids[i]}.xhtml`, page(title, `<h1>${title}</h1>${paragraphs(i).map((p) => `<p>${p}</p>`).join('')}`)),
  );
  return book('Sea Story.epub', await zip.generateAsync({ type: 'uint8array' }));
}

/** One page per chapter, with text a reader can select. */
export function pdf() {
  const objects: string[] = [];
  const kids = CHAPTERS.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${CHAPTERS.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  CHAPTERS.forEach((title, i) => {
    const lines = [title, ...Array.from({ length: 30 }, (_, n) => (i === 2 && n === 26 ? 'a zebra looked out of the window' : `Line ${n + 1} about the calm sea`))];
    const stream = `BT /F1 14 Tf 60 740 Td 22 TL ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return book('Sea Story.pdf', out);
}

/** A classic (version 6) uncompressed MOBI file, the way old Kindles store books. */
export function mobi() {
  const html = Buffer.from(
    `<html><head><guide></guide></head><body>${CHAPTERS.map((title, i) => `<h1>${title}</h1>${paragraphs(i).map((p) => `<p>${p}</p>`).join('')}`).join('<mbp:pagebreak/>')}</body></html>`,
  );
  const texts: Buffer[] = [];
  for (let i = 0; i < html.length; i += 4096) texts.push(html.subarray(i, i + 4096));

  const title = Buffer.from('Sea Story');
  const author = Buffer.from('Ada Writer');
  const headerLength = 232;
  const exth = Buffer.alloc(12 + 8 + author.length);
  exth.write('EXTH', 0);
  exth.writeUInt32BE(exth.length, 4);
  exth.writeUInt32BE(1, 8);
  exth.writeUInt32BE(100, 12); // author
  exth.writeUInt32BE(8 + author.length, 16);
  author.copy(exth, 20);

  const titleAt = 16 + headerLength + exth.length;
  const record0 = Buffer.alloc(titleAt + title.length + 4);
  record0.writeUInt16BE(1, 0); // no compression
  record0.writeUInt32BE(html.length, 4);
  record0.writeUInt16BE(texts.length, 8);
  record0.writeUInt16BE(4096, 10);
  record0.write('MOBI', 16);
  record0.writeUInt32BE(headerLength, 20);
  record0.writeUInt32BE(2, 24);
  record0.writeUInt32BE(65001, 28); // UTF-8
  record0.writeUInt32BE(1, 32);
  record0.writeUInt32BE(6, 36); // file version
  record0.writeUInt32BE(titleAt, 84);
  record0.writeUInt32BE(title.length, 88);
  record0.writeUInt32BE(9, 92); // English
  record0.writeUInt32BE(1 + texts.length, 108); // first picture record
  record0.writeUInt32BE(0x40, 128); // has EXTH
  record0.writeUInt32BE(0xffffffff, 244); // no index
  exth.copy(record0, 16 + headerLength);
  title.copy(record0, titleAt);

  const records = [record0, ...texts, Buffer.from([0xe9, 0x8e, 0x0d, 0x0a])];
  const header = Buffer.alloc(78 + records.length * 8 + 2);
  header.write('Sea_Story', 0);
  header.write('BOOKMOBI', 60);
  header.writeUInt16BE(records.length, 76);
  let at = header.length;
  records.forEach((record, i) => {
    header.writeUInt32BE(at, 78 + i * 8);
    header.writeUInt32BE(i * 2, 82 + i * 8);
    at += record.length;
  });
  return book('Sea Story.mobi', Buffer.concat([header, ...records]));
}
