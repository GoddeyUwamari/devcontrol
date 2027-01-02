import Papa from 'papaparse';

/**
 * A cell a spreadsheet would run as a formula when the file is opened. Papa
 * puts a "'" before it, in the file only: the screen and the PDF show the text
 * as typed. Papa's own pattern (escapeFormulae: true) misses a cell containing
 * a line break, which a description can.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

/** `rows` as CSV text: every cell quoted, and none that a spreadsheet would run. */
export function toCsv(rows: unknown[][]): string {
  return Papa.unparse(rows, {
    quotes: true, // Always quote fields to handle special characters
    quoteChar: '"',
    escapeChar: '"',
    delimiter: ',',
    header: false,
    newline: '\r\n',
    escapeFormulae: FORMULA_START,
  });
}
