'use strict';

const { readFile } = require('node:fs/promises');
const { inflateRawSync } = require('node:zlib');
const { posix } = require('node:path');

const ENTRY_LIMIT = 32 * 1024 * 1024;

function openZip(data) {
  let end = data.length - 22;
  const oldest = Math.max(0, end - 65_535);
  while (end >= oldest && (data.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--;
  if (end < oldest) throw new Error('人员表必须是 Excel .xlsx 文件，请先另存当前 .xls');
  const count = data.readUInt16LE(end + 10);
  if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6) || count === 0xffff) {
    throw new Error('人员表使用了不支持的多卷 ZIP 或 ZIP64');
  }
  const entries = new Map();
  let offset = data.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('XLSX ZIP 目录损坏');
    }
    const nameLength = data.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
    if (next > end) throw new Error('XLSX ZIP 目录截断');
    const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
    entries.set(name, {
      flags: data.readUInt16LE(offset + 8),
      method: data.readUInt16LE(offset + 10),
      size: data.readUInt32LE(offset + 24),
      compressed: data.readUInt32LE(offset + 20),
      local: data.readUInt32LE(offset + 42),
    });
    offset = next;
  }
  return function xml(name) {
    const entry = entries.get(name);
    if (!entry) throw new Error(`XLSX 缺少部件 ${name}`);
    const { flags, method, size, compressed, local } = entry;
    if (flags & 1 || size > ENTRY_LIMIT || local + 30 > end || data.readUInt32LE(local) !== 0x04034b50) {
      throw new Error(`XLSX 部件无效、已加密或过大 ${name}`);
    }
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + compressed > end || ![0, 8].includes(method)) {
      throw new Error(`XLSX 部件压缩格式无效 ${name}`);
    }
    const bytes = data.subarray(start, start + compressed);
    const content = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: ENTRY_LIMIT });
    if (size !== content.length) throw new Error(`XLSX 部件大小不符 ${name}`);
    const bom = content.readUInt8(0);
    const encoding = bom === 0xff ? 'utf-16le' : bom === 0xfe ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding, { fatal: true }).decode(content);
  };
}

function xmlText(value) {
  const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
  return value.replace(/&(amp|lt|gt|apos|quot|#\d+|#x[\da-fA-F]+);/g, (_, key) => {
    if (key[0] !== '#') return entities[key];
    return String.fromCodePoint(key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1)));
  });
}

function excelText(value) {
  return value.replace(/_x([\da-fA-F]{4})_/g, (_, unit) => String.fromCharCode(parseInt(unit, 16)));
}

// XLSX 使用 XML 元素、属性及实体。工作簿里出现的 DTD 一律拒绝。
function* elements(xml, element) {
  if (/<\s*!DOCTYPE/i.test(xml)) throw new Error('XLSX XML 不支持 DTD');
  const prefix = '(?:[\\w.-]+:)?';
  const pattern = new RegExp(`<${prefix}${element}(?=[\\s/>])((?:"[^"]*"|'[^']*'|[^"'<>])*?)(?:\\/\\s*>|>([\\s\\S]*?)<\\/${prefix}${element}\\s*>)`, 'g');
  for (const match of xml.matchAll(pattern)) {
    const attrs = Object.create(null);
    for (const [, name, double, single] of match[1].matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[name] = xmlText(double ?? single);
    }
    yield { attrs, body: match[2] ?? '' };
  }
}

function richText(xml) {
  const visible = xml.replace(/<(?:[\w.-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?rPh\s*>/g, '');
  return [...elements(visible, 't')].map(({ body }) => excelText(xmlText(body))).join('');
}

function relationshipPath(source, target) {
  if (!target || /[\\?#]/.test(target)) throw new Error('无效的 XLSX 内部部件路径');
  const decoded = decodeURIComponent(target);
  const resolved = decoded.startsWith('/') ? posix.normalize(decoded).slice(1)
    : posix.normalize(posix.join(posix.dirname(source), decoded));
  if (resolved.startsWith('../')) throw new Error('无效的 XLSX 内部部件路径');
  return resolved;
}

async function readWorkbook(file) {
  const xml = openZip(await readFile(file));
  const root = [...elements(xml('_rels/.rels'), 'Relationship')]
    .find(({ attrs }) => attrs.Type?.endsWith('/officeDocument') && attrs.TargetMode !== 'External');
  if (!root) throw new Error('XLSX 缺少工作簿关系');
  const workbook = relationshipPath('', root.attrs.Target);
  const relPath = posix.join(posix.dirname(workbook), '_rels', posix.basename(workbook) + '.rels');
  const relations = [...elements(xml(relPath), 'Relationship')]
    .map(({ attrs }) => attrs).filter((attrs) => attrs.TargetMode !== 'External');
  const sheets = [...elements(xml(workbook), 'sheet')].map(({ attrs }) => ({
    name: attrs.name,
    id: Object.entries(attrs).find(([key]) => key.endsWith(':id'))?.[1],
  }));
  const stringsPart = relations.find((relation) => relation.Type?.endsWith('/sharedStrings'));
  const strings = stringsPart ? [...elements(xml(relationshipPath(workbook, stringsPart.Target)), 'si')]
    .map(({ body }) => richText(body)) : [];

  return {
    sheets: sheets.map(({ name }) => name),
    readColumns(index, count) {
      const relation = relations.find(({ Id, Type }) => Id === sheets[index]?.id && Type?.endsWith('/worksheet'));
      if (!relation) throw new Error(`找不到人员工作表 ${sheets[index]?.name ?? index + 1}`);
      const sheet = xml(relationshipPath(workbook, relation.Target));
      const rows = [];
      let previous = 0;
      for (const { attrs, body } of elements(sheet, 'row')) {
        const number = attrs.r === undefined ? previous + 1 : Number(attrs.r);
        if (!Number.isInteger(number) || number <= previous) throw new Error('XLSX 工作表行号无效');
        previous = number;
        const values = Array(count).fill('');
        let implicit = 0;
        for (const cell of elements(body, 'c')) {
          const column = /^([A-Z]+)\d+$/.exec(cell.attrs.r ?? '')?.[1];
          const position = column ? [...column].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0) : implicit + 1;
          implicit = position;
          if (position > count) continue;
          let value = [...elements(cell.body, 'v')][0]?.body ?? '';
          const type = cell.attrs.t;
          if (type === 's') {
            if (!/^\d+$/.test(value) || strings[Number(value)] === undefined) {
              throw new Error(`工作表第 ${number} 行的共享字符串索引无效`);
            }
            value = strings[Number(value)];
          } else if (type === 'inlineStr') {
            value = richText(cell.body);
          } else {
            value = excelText(xmlText(value));
          }
          if ((type === 'e' || (!value && !type && /<(?:[\w.-]+:)?f(?:\s|>)/.test(cell.body))) && number > 1) {
            throw new Error(`工作表第 ${number} 行包含错误单元格或未缓存的公式，请用 Excel 重新计算并保存`);
          }
          values[position - 1] = value;
        }
        rows.push({ number, values });
      }
      return rows;
    },
  };
}

module.exports = { readWorkbook };
