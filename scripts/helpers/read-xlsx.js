// Reads back the .xlsx the page writes (xlsxFile): an uncompressed zip with shared strings.
// Returns { sheet name: rows }, numbers as numbers, empty cells as ''. Checks every entry's CRC on the way.
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

function unzipStored(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  assert.ok(end > 0, 'the file has no zip directory');
  const files = {};
  let at = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(buffer.readUInt32LE(local), 0x04034b50, name);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    assert.equal(zlib.crc32(data), buffer.readUInt32LE(at + 16), `CRC of ${name}`);
    files[name] = data.toString('utf8');
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}
const plain = xml => xml.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
const columnIndex = letters => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;

function readXlsx(base64) {
  const files = unzipStored(Buffer.from(base64, 'base64'));
  const strings = [...files['xl/sharedStrings.xml'].matchAll(/<si><t[^>]*>([\s\S]*?)<\/t><\/si>/g)].map(match => plain(match[1]));
  return Object.fromEntries([...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]*)" sheetId="(\d+)"/g)].map(([, name, id]) => {
    const rows = [...files[`xl/worksheets/sheet${id}.xml`].matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)].map(([, cells]) => {
      const row = [];
      for (const [, letters, attributes, value] of cells.matchAll(/<c r="([A-Z]+)\d+"([^>]*)><v>([^<]*)<\/v><\/c>/g)) {
        row[columnIndex(letters)] = attributes.includes('t="s"') ? strings[Number(value)] : Number(value);
      }
      return row;
    });
    const width = rows[0].length;
    return [plain(name), rows.map(row => Array.from({ length:width }, (_, index) => row[index] ?? ''))];
  }));
}
module.exports = { readXlsx };
