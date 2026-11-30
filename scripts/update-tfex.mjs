import { chromium } from 'playwright';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const BASE = 'https://www.tfex.co.th/th/market-data/daily-market-quotation';
const BLOCK_URL = `${BASE}/block-trade`;
const quotationUrl = instrumentType => `${BASE}/trading-quotation-by-series?instrumentType=${instrumentType}&instrumentClass=all&contractMonth=all&series=all&tradeDateType=C`;
const OUTPUT = resolve('public');
const MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

function stamp(text) {
  const match = text.match(/(\d{1,2})\s+(ม\.ค\.|ก\.พ\.|มี\.ค\.|เม\.ย\.|พ\.ค\.|มิ\.ย\.|ก\.ค\.|ส\.ค\.|ก\.ย\.|ต\.ค\.|พ\.ย\.|ธ\.ค\.)\s+(\d{4})[\s\S]{0,80}?ข้อมูล\s*ณ\s*เวลา\s*(\d{2}:\d{2}:\d{2})/);
  if (!match) throw new Error('Cannot find the page data date and time');
  const [, day, month, year, time] = match;
  const iso = `${Number(year) - 543}-${String(MONTHS.indexOf(month) + 1).padStart(2, '0')}-${day.padStart(2, '0')}T${time}+07:00`;
  if (!Number.isFinite(Date.parse(iso))) throw new Error(`Invalid TFEX timestamp: ${iso}`);
  return { asOf: `${Number(day)} ${month} ${year}`, time, iso };
}

function number(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d[\d,]*$/.test(raw)) return null;
  return Number(raw.replaceAll(',', ''));
}

async function open(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('table').first().waitFor({ timeout: 45000 });
  await page.waitForTimeout(1200);
  const expand = page.getByRole('button', { name: /Expand All/i });
  if (await expand.count()) await expand.first().click();
  return stamp(await page.locator('body').innerText());
}

async function blockTrade(page) {
  const date = await open(page, BLOCK_URL);
  const data = await page.locator('table').first().evaluate(table => {
    const groups = [];
    for (const body of table.querySelectorAll('tbody.row-group')) {
      const title = body.querySelector('.group-title')?.textContent?.trim();
      if (!title) continue;
      const total = body.querySelector('.sum-amount')?.textContent?.trim();
      const rows = Array.from(body.querySelectorAll('tr.show'), row =>
        Array.from(row.cells, cell => cell.textContent.trim()));
      groups.push({ title, total, rows });
    }
    return groups;
  });
  const stock = data.find(group => group.title === 'Single Stock Futures');
  if (!stock || !stock.rows.length) throw new Error('Missing Single Stock Futures block trade rows');
  const rows = [];
  for (const [label, raw] of stock.rows) {
    const symbol = label?.replace(/\s+Futures$/, '').trim();
    const value = number(raw);
    if (!/^[A-Z0-9]+$/.test(symbol) || value === null) throw new Error(`Invalid block trade row: ${label}, ${raw}`);
    rows.push([symbol, value]);
  }
  const singleStockVolume = number(stock.total);
  if (singleStockVolume === null || rows.reduce((sum, [, value]) => sum + value, 0) !== singleStockVolume)
    throw new Error('Single Stock Futures block total does not match rows');
  if (new Set(rows.map(([symbol]) => symbol)).size !== rows.length) throw new Error('Duplicate block trade symbols');

  const currency = data.find(group => group.title === 'Currency Futures');
  let currencyVolume = 0;
  if (currency) {
    currencyVolume = number(currency.total);
    if (currencyVolume === null) throw new Error('Invalid Currency Futures block total');
    let sum = 0;
    for (const [label, raw] of currency.rows) {
      const value = number(raw);
      if (value === null || !label?.endsWith(' Futures')) throw new Error(`Invalid currency block row: ${label}`);
      rows.push([label.replace(/\s+Futures$/, ''), value]);
      sum += value;
    }
    if (sum !== currencyVolume) throw new Error('Currency block total does not match rows');
  }
  return { date, json: { asOf: date.asOf, time: date.time, delayedMinutes: 15,
    source: BLOCK_URL, summary: { singleStockVolume, currencyVolume }, rows } };
}

async function quotation(page, instrumentType) {
  const url = quotationUrl(instrumentType);
  const date = await open(page, url);
  const groups = await page.locator('table').first().evaluate(table => {
    let title = null, values = [], groups = [];
    for (const row of table.querySelectorAll('tbody tr')) {
      const heading = row.querySelector('.group-title');
      if (heading) { title = heading.textContent.trim(); values = []; continue; }
      if (row.classList.contains('show') && title) {
        values.push(row.cells[10]?.textContent?.trim() ?? null);
      } else if (row.classList.contains('end-group-render') && title) {
        groups.push({ title, values, total: row.cells[5]?.textContent?.trim() ?? null });
        title = null;
      }
    }
    return groups;
  });
  if (!groups.length) throw new Error(`No quotation groups for ${instrumentType}`);
  const rows = {};
  for (const group of groups) {
    const symbol = group.title.replace(/\s+Futures$/, '').trim();
    if (!symbol || symbol in rows || !group.values.length) throw new Error(`Invalid quotation group ${group.title}`);
    const sum = group.values.reduce((total, raw) => {
      if (raw === '-' || raw === '–') return total;
      const value = number(raw);
      if (value === null) throw new Error(`Invalid OI ${symbol}: ${raw}`);
      return total + value;
    }, 0);
    const reported = group.total === '-' ? 0 : number(group.total);
    if (reported === null || reported !== sum) throw new Error(`OI subtotal mismatch for ${symbol}: ${sum} versus ${group.total}`);
    rows[symbol] = sum;
  }
  return { date, url, rows };
}

async function priorTimestamp() {
  try {
    const old = JSON.parse(await readFile(resolve(OUTPUT, 'tfex-feed-status.json'), 'utf8'));
    return Date.parse(old.blockTradeDataAt ?? '') || 0;
  } catch { return 0; }
}

const browser = await chromium.launch({ headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
try {
  const context = await browser.newContext({ locale: 'th-TH', timezoneId: 'Asia/Bangkok' });
  const page = await context.newPage();
  const block = await blockTrade(page);
  const stock = await quotation(page, 'TXS_F');
  const currency = await quotation(page, 'TXC_F');
  if (block.date.asOf !== stock.date.asOf || block.date.asOf !== currency.date.asOf)
    throw new Error('Block Trade and Open Interest show different trading dates');
  for (const [symbol] of block.json.rows) {
    if (!(symbol in (symbol === 'USD/THB' ? currency.rows : stock.rows)))
      throw new Error(`Missing Open Interest for active block symbol ${symbol}`);
  }
  const current = Date.parse(block.date.iso);
  if (current <= await priorTimestamp()) {
    console.log(`No newer Block Trade snapshot (${block.date.iso}); retained existing data.`);
    process.exitCode = 0;
  } else {
    const oi = { asOf: stock.date.asOf, singleStockTime: stock.date.time,
      currencyTime: currency.date.time, sourceSingleStock: stock.url,
      sourceCurrency: currency.url,
      totalSingleStock: Object.values(stock.rows).reduce((sum, value) => sum + value, 0),
      rows: { ...stock.rows, ...currency.rows } };
    const status = { blockTradeDataAt: block.date.iso, openInterestStockDataAt: stock.date.iso,
      openInterestCurrencyDataAt: currency.date.iso, fetchedAt: new Date().toISOString(),
      stockSymbols: block.json.rows.filter(([symbol]) => symbol !== 'USD/THB').length,
      singleStockVolume: block.json.summary.singleStockVolume,
      totalSingleStockOpenInterest: oi.totalSingleStock };
    await mkdir(OUTPUT, { recursive: true });
    await Promise.all([
      writeFile(resolve(OUTPUT, 'tfex-block-trade-latest.json'), JSON.stringify(block.json, null, 2) + '\n'),
      writeFile(resolve(OUTPUT, 'tfex-open-interest-latest.json'), JSON.stringify(oi, null, 2) + '\n'),
      writeFile(resolve(OUTPUT, 'tfex-feed-status.json'), JSON.stringify(status, null, 2) + '\n')
    ]);
    console.log(`Validated ${status.stockSymbols} stocks, ${status.singleStockVolume} block contracts; ${block.date.iso}`);
  }
} finally {
  await browser.close();
}
