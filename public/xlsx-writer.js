(() => {
  "use strict";
    function xmlText(value) {
      return String(value == null ? "" : value)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
    }
    const zipCrcTable = (() => {
      const table = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
      }
      return table;
    })();
    function zipCrc32(bytes) {
      let crc = 0xFFFFFFFF;
      for (const byte of bytes) crc = zipCrcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
      return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    function makeStoredZip(files) {
      const encoder = new TextEncoder(), localParts = [], centralParts = [];
      let localOffset = 0;
      for (const file of files) {
        const name = encoder.encode(file.name), data = encoder.encode(file.content);
        const crc = zipCrc32(data);
        const local = new Uint8Array(30 + name.length + data.length), lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true); lv.setUint16(8, 0, true);
        lv.setUint16(10, 0, true); lv.setUint16(12, 33, true);
        lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true);
        lv.setUint32(22, data.length, true); lv.setUint16(26, name.length, true);
        lv.setUint16(28, 0, true); local.set(name, 30); local.set(data, 30 + name.length);
        localParts.push(local);
        const central = new Uint8Array(46 + name.length), cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, 0, true); cv.setUint16(12, 0, true); cv.setUint16(14, 33, true);
        cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true);
        cv.setUint32(24, data.length, true); cv.setUint16(28, name.length, true);
        cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true);
        cv.setUint16(36, 0, true); cv.setUint32(38, 0, true);
        cv.setUint32(42, localOffset, true); central.set(name, 46);
        centralParts.push(central); localOffset += local.length;
      }
      const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
      const end = new Uint8Array(22), ev = new DataView(end.buffer);
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true);
      ev.setUint16(6, 0, true); ev.setUint16(8, files.length, true);
      ev.setUint16(10, files.length, true); ev.setUint32(12, centralSize, true);
      ev.setUint32(16, localOffset, true); ev.setUint16(20, 0, true);
      return new Blob([...localParts, ...centralParts, end], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
    }
    function exportExcel(rows, columns, options = {}) {
      const reportRows = rows.length ? rows : [columns.map((_, index) => index === columns.length - 1 ? (options.emptyMessage || "No records were found.") : "")];
      const all = [columns, ...reportRows];
      const cellRef = (column, row) => {
        let n = column + 1, name = "";
        while (n) { const rem = (n - 1) % 26; name = String.fromCharCode(65 + rem) + name; n = Math.floor((n - 1) / 26); }
        return name + row;
      };
      const sheetRows = all.map((row, ri) =>
        '<row r="' + (ri + 1) + '">' + row.map((value, ci) =>
          '<c r="' + cellRef(ci, ri + 1) + '" t="inlineStr"><is><t xml:space="preserve">' +
          xmlText(value) + '</t></is></c>'
        ).join("") + '</row>'
      ).join("");
      const lastRow = all.length;
      const columnWidths = columns.map((column, index) => {
        const longest = Math.max(String(column).length, ...reportRows.slice(0, 250).map(row =>
          String(row[index] == null ? "" : row[index]).length));
        const width = Math.min(48, Math.max(12, Math.min(38, longest + 2)));
        return '<col min="' + (index + 1) + '" max="' + (index + 1) +
          '" width="' + width + '" customWidth="1"/>';
      }).join("");
      const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<dimension ref="A1:' + (columns.length > 26 ? 'AZ' : String.fromCharCode(64 + columns.length)) + lastRow + '"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<cols>' + columnWidths + '</cols><sheetFormatPr defaultRowHeight="18"/><sheetData>' + sheetRows + '</sheetData>' +
        '<autoFilter ref="A1:' + (columns.length > 26 ? 'AZ' : String.fromCharCode(64 + columns.length)) + lastRow + '"/></worksheet>';
      const files = [
        {name:"[Content_Types].xml",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>'},
        {name:"_rels/.rels",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>'},
        {name:"xl/workbook.xml",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="' + xmlText(options.sheetName || "Person Events") + '" sheetId="1" r:id="rId1"/></sheets></workbook>'},
        {name:"xl/_rels/workbook.xml.rels",content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>'},
        {name:"xl/worksheets/sheet1.xml",content:sheet}
      ];
      const blob = makeStoredZip(files);
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = options.filename || "defenx-person-events.xlsx";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    }
  window.DEFENX_XLSX_EXPORT = exportExcel;
})();
