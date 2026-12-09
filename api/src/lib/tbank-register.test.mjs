import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const built = await build({
  entryPoints: ['api/src/lib/tbank-register.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { decodeCsvBytes, parseTbankRegisterCsv, parseTbankEmailSummary } = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

function encodeWin1251(str) {
  const bytes = [];
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code >= 0x0410 && code <= 0x044f) {
      bytes.push(code - 0x0410 + 0xc0);
    } else if (code === 0x0401) {
      bytes.push(0xa8);
    } else if (code === 0x0451) {
      bytes.push(0xb8);
    } else if (code === 0x00b7) {
      bytes.push(0xb7);
    } else {
      bytes.push(0x3f);
    }
  }
  return new Uint8Array(bytes);
}

const SAMPLE_CSV = [
  '30731fee-fc48-48e0-a1eb-869d9a2658ea;07.12.2026;05:34:05;ООО "ДАС ЭКСПЕРТЕН ЕВРАЗИЯ";9704117379',
  'Порядковый номер;Номер карты;ПС;Номер заказа;Дата операции;Время операции;Временная зона;Код авторизации;Код терминала;Дата обработки операции;Дата перечисления;Сумма операции (руб.);Комиссия Банка (руб.);Комиссия за фискализацию/услуги Агента ТСП (руб.);К перечислению (руб.);Тип операции;RRN;Payment ID;Название терминала;Тип карты;DATA;Описание',
  '1;220028******5766;Mir;DE261206-0891;06.12.2026;10:23:49;MSK;648430;200019831;06.12.2026;07.12.2026;399.00;15.53;5.99;377.48;Debit;634007623445;9771701139;1787089631220;DOM;Email=buyer1@example.ru|Phone=+79850000001;Заказ DE261206-0891',
  '2;SberPay_account;SberPay;DE261206-1568;06.12.2026;22:44:01;MSK;664507;200019831;06.12.2026;07.12.2026;299.00;9.54;4.49;284.97;Debit;634046641977;9774925175;1787089631220;DOM;Email=buyer2@example.ru|Phone=+79580000002;Заказ DE261206-1568',
  '3;553691******7620;MC;DE261206-4310;06.12.2026;23:17:39;MSK;378146;200019831;06.12.2026;07.12.2026;299.00;11.64;4.49;282.87;Debit;634020429414;9775000000;1787089631220;DOM;Email=buyer3@example.ru|Phone=+79000000003;Заказ DE261206-4310',
].join('\r\n');

test('decodes Windows-1251 CSV bytes and parses live 00012120261206.csv totals', () => {
  const win1251Bytes = encodeWin1251(SAMPLE_CSV);
  const decoded = decodeCsvBytes(win1251Bytes);
  assert.ok(decoded.includes('Номер заказа'));
  assert.ok(decoded.includes('Сумма операции (руб.)'));

  const parsed = parseTbankRegisterCsv(decoded, '00012120261206.csv');
  assert.equal(parsed.reportDate, '2026-12-06');
  assert.equal(parsed.transferDate, '2026-12-07');
  assert.equal(parsed.monthKey, '2026-12');
  assert.equal(parsed.orderCount, 3);
  assert.equal(parsed.refundCount, 0);
  assert.equal(parsed.grossAmount, 997);
  assert.equal(parsed.bankCommission, 36.71);
  assert.equal(parsed.fiscalCommission, 14.97);
  assert.equal(parsed.totalCommission, 51.68);
  assert.equal(parsed.netPayout, 945.32);
  assert.equal(parsed.rows.length, 3);
});

test('decodes UTF-8 CSV bytes cleanly', () => {
  const utf8Bytes = new TextEncoder().encode(SAMPLE_CSV);
  const decoded = decodeCsvBytes(utf8Bytes);
  const parsed = parseTbankRegisterCsv(decoded, '00012120261206.csv');
  assert.equal(parsed.orderCount, 3);
  assert.equal(parsed.netPayout, 945.32);
});

test('strips customer PII (DATA emails/phones) and card numbers from parsed rows', () => {
  const parsed = parseTbankRegisterCsv(SAMPLE_CSV, '00012120261206.csv');
  const serialized = JSON.stringify(parsed.rows);
  assert.equal(serialized.includes('buyer1@example.ru'), false);
  assert.equal(serialized.includes('+79850000001'), false);
  assert.equal(serialized.includes('220028******5766'), false);
  assert.equal(parsed.rows[0].orderNumber, 'DE261206-0891');
  assert.equal(parsed.rows[0].paymentId, '9771701139');
});

test('counts refund rows in refundCount', () => {
  const withRefund = SAMPLE_CSV + '\r\n4;220028******5766;Mir;DE261206-9999;06.12.2026;23:50:00;MSK;111111;200019831;06.12.2026;07.12.2026;-100.00;0.00;0.00;-100.00;Refund;634020429999;9775000999;1787089631220;DOM;Email=x@y.ru;Возврат';
  const parsed = parseTbankRegisterCsv(withRefund, '00012120261206.csv');
  assert.equal(parsed.orderCount, 3);
  assert.equal(parsed.refundCount, 1);
  assert.equal(parsed.grossAmount, 897);
  assert.equal(parsed.netPayout, 845.32);
});

test('returns empty rows for header-only or empty CSV', () => {
  const headerOnly = SAMPLE_CSV.split('\r\n').slice(0, 2).join('\r\n');
  const parsed = parseTbankRegisterCsv(headerOnly, '00012120261206.csv');
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.orderCount, 0);
  assert.equal(parseTbankRegisterCsv('', 'empty.csv').rows.length, 0);
});

test('parses oplata@tbank.ru email summary body accurately', () => {
  const s1 = parseTbankEmailSummary(
    'Реестр платежей за 06.12.2026',
    'Добрый день.\n\nМагазин: ООО "ДАС ЭКСПЕРТЕН ЕВРАЗИЯ".\n\nСумма всех операций: 997.00 руб.\n\nКомиссия банка: 51.68 руб.\n\nУдержания (возвраты, чарджбэки и др.): 0 руб.',
  );
  assert.ok(s1);
  assert.equal(s1.reportDate, '2026-12-06');
  assert.equal(s1.monthKey, '2026-12');
  assert.equal(s1.grossAmount, 997);
  assert.equal(s1.totalCommission, 51.68);
  assert.equal(s1.netPayout, 945.32);

  const s2 = parseTbankEmailSummary(
    'Реестр платежей за 05.12.2026',
    'Сумма всех операций: 17.40 руб.\nКомиссия банка: 4.52 руб.\nУдержания (возвраты, чарджбэки и др.): 0 руб.',
  );
  assert.ok(s2);
  assert.equal(s2.netPayout, 12.88);

  const s3 = parseTbankEmailSummary(
    'Реестр платежей за 04.12.2026',
    'Сумма всех операций: 1 000.00 руб.\nКомиссия банка: 30.00 руб.\nУдержания (возвраты, чарджбэки и др.): 200.00 руб.',
  );
  assert.ok(s3);
  assert.equal(s3.netPayout, 770);
  assert.equal(s3.refundCount, 1);
});
