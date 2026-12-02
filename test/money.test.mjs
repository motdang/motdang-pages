// Gold payments, PromptPay codes, bookings and messages: gold.mjs, promptpay.mjs, book.mjs, msg.mjs (team ticket 47).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import * as gold from '../src/gold.mjs'
import { crc16, formatAmount, normalisePayee, parseSlipQr, parseTlv, promptPayPayload, verifyPayload } from '../src/promptpay.mjs'
import { ask, deposit, freeTimes, payFor, takenNights, tellMaker, tellReader, bookingIcs, MAX_NIGHTS } from '../src/book.mjs'
import { check, clean, confirmOf, copyOf, mail, mayMail } from '../src/msg.mjs'
import { normalize } from '../public/s/render.mjs'
import { addDays } from '../public/s/extras.mjs'

function d1() {
  const db = new DatabaseSync(':memory:')
  for (const f of readdirSync(new URL('../migrations/', import.meta.url)).sort()) db.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'))
  const st = (sql, args = []) => {
    const s = db.prepare(sql), a = args.map((x) => (x === undefined ? null : typeof x === 'boolean' ? Number(x) : x))
    return { bind: (...b) => st(sql, b), first: async (col) => { const r = s.get(...a); return r ? (col ? r[col] : { ...r }) : null }, all: async () => ({ results: s.all(...a).map((r) => ({ ...r })) }), run: async () => ({ meta: { changes: Number(s.run(...a).changes) } }) }
  }
  return { prepare: (sql) => st(sql) }
}
const at = new Date().toISOString()
async function site(DB, id, o = {}) {
  await DB.prepare('INSERT INTO site (id, name, edit_hash, status, kind, look, lang, d, created, updated, tier) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, id, 'h' + id, 'live', 'service', 'poster', 'th', '{}', at, at, o.tier || 'free').run()
  return DB.prepare('SELECT * FROM site WHERE id = ?').bind(id).first()
}
let k = 0
const rand = (n) => String(++k).padStart(n, 'p')
/** fetch swapped for a recorder; every call inside `fn` is answered by `answer`, nothing leaves the machine. */
async function offline(answer, fn) {
  const real = globalThis.fetch, calls = []
  globalThis.fetch = async (u, init) => { calls.push({ url: String(u), init }); return answer(u, init) }
  try { return { out: await fn(), calls } } finally { globalThis.fetch = real }
}

// ---- gold.mjs ----
test('gold: the plan asked for, the hotel month for a page with rooms, the Gold year for the rest, prices from the settings', () => {
  assert.equal(gold.planOf({}, null).baht, gold.GOLD_THB)
  assert.equal(gold.planOf({}, { rooms: [{}] }).baht, gold.HOTEL_THB)
  assert.equal(gold.planOf({}, { rooms: [{}] }, 'gold').months, 12)
  assert.equal(gold.planOf({}, null, 'hotelyear').baht, gold.HOTEL_YEAR_THB)
  assert.equal(gold.planOf({ GOLD_THB: '4000' }, null).baht, 4000)
})

test('gold: the amount has its own satang, stays the same on a second look, and the QR carries it', async () => {
  const env = { DB: d1(), PROMPTPAY: '0812345678' }
  await site(env.DB, 'g1'); await site(env.DB, 'g2')
  const a = await gold.start(env, 'g1', rand)
  assert.match(a.amount, /^3000\.\d\d$/); assert.notEqual(a.amount, '3000.00')
  assert.ok(verifyPayload(a.payload))
  assert.equal(parseTlv(a.payload).find((x) => x.id === '54').value, a.amount)
  assert.equal((await gold.start(env, 'g1', rand)).amount, a.amount)
  assert.equal((await env.DB.prepare('SELECT count(*) n FROM pay').first()).n, 1)
  const b = await gold.start(env, 'g2', rand)
  assert.notEqual(b.amount, a.amount)
})

test('gold: 99 pages paying at once have 99 different amounts', async () => {
  const env = { DB: d1() }, seen = new Set()
  for (let i = 0; i < 99; i++) { await site(env.DB, 'm' + i); seen.add((await gold.start(env, 'm' + i, rand)).amount) }
  assert.equal(seen.size, 99)
})

test('gold: a page that changes plan gets an amount of the new price', async () => {
  const env = { DB: d1() }
  await site(env.DB, 'c1')
  const P = gold.PLANS(env)
  assert.match((await gold.start(env, 'c1', rand, P.gold)).amount, /^3000\./)
  const h = await gold.start(env, 'c1', rand, P.hotel)
  assert.match(h.amount, /^555\./); assert.equal(h.months, 1); assert.equal(h.payload, '')
})

test('gold: a slip passes only when SlipOK says so, for enough money, with a reference', async () => {
  const on = { SLIPOK_KEY: 'k', SLIPOK_BRANCH: '1' }, file = new Blob(['x'])
  const reply = (data, extra = {}) => () => new Response(JSON.stringify({ success: true, data, ...extra }))
  const run = async (answer) => (await offline(answer, () => gold.checkSlip(on, file, 3000.12))).out
  assert.deepEqual(await gold.checkSlip({}, file, 3000), { ok: false, why: 'off' })
  assert.deepEqual(await run(reply({ success: true, transRef: 'R1', amount: 3000.12 })), { ok: true, ref: 'R1' })
  assert.equal((await run(reply({ success: true, transRef: 'R1', amount: 3000.11 }))).ok, false)
  assert.equal((await run(reply({ success: true, amount: 3000.12 }))).ok, false)
  assert.equal((await run(reply({ success: false, transRef: 'R1', amount: 3000.12 }))).ok, false)
  assert.deepEqual(await run(() => new Response(JSON.stringify({ success: false, code: 1012 }), { status: 400 })), { ok: false, why: '1012' })
  assert.deepEqual(await run(() => { throw new Error('down') }), { ok: false, why: 'service' })
})

test('gold: a payment turns the page Gold for a year, a second one adds a year to the end', async () => {
  const env = { DB: d1() }
  await site(env.DB, 'y1')
  const one = await gold.grant(env, 'y1'), two = await gold.grant(env, 'y1')
  const s = await env.DB.prepare('SELECT * FROM site WHERE id = ?').bind('y1').first()
  assert.ok(gold.isGold(s)); assert.equal(s.gold_until, two)
  assert.equal(Number(two.slice(0, 4)), Number(one.slice(0, 4)) + 1)
  assert.equal(gold.isGold({ tier: 'gold', gold_until: '2020-01-01' }), false)
  assert.equal(gold.isGold({ tier: 'free' }), false)
})

// ---- promptpay.mjs ----
test('promptpay: the CRC is CCITT-FALSE (its published check value)', () => assert.equal(crc16('123456789'), '29B1'))

test('promptpay: phone, tax ID and e-wallet each go under their own tag; anything else is refused', () => {
  for (const x of ['0812345678', '081-234-5678', '66812345678', '812345678']) assert.deepEqual(normalisePayee(x), { subTag: '01', value: '0066812345678', kind: 'mobile' }, x)
  assert.equal(normalisePayee('0105536000123').subTag, '02')
  assert.equal(normalisePayee('123456789012345').subTag, '03')
  assert.throws(() => normalisePayee('1234')); assert.throws(() => normalisePayee('1812345678'))
})

test('promptpay: the code reads back with payee, baht, country, amount and reference, and one changed digit fails it', () => {
  const p = promptPayPayload({ payeeId: '0812345678', satang: 300012, merchantName: 'มดแดง Mot Dang', ref: 'GOLD' })
  const f = Object.fromEntries(parseTlv(p).map((x) => [x.id, x.value]))
  assert.equal(f['01'], '12'); assert.equal(f['53'], '764'); assert.equal(f['54'], '3000.12'); assert.equal(f['58'], 'TH'); assert.equal(f['59'], 'Mot Dang')
  assert.equal(parseTlv(f['29']).find((x) => x.id === '01').value, '0066812345678')
  assert.equal(parseTlv(f['62'])[0].value, 'GOLD')
  assert.ok(verifyPayload(p)); assert.equal(verifyPayload(p.replace('3000.12', '3000.13')), false)
})

test('promptpay: an open amount has no amount field; a broken amount is refused', () => {
  assert.ok(!parseTlv(promptPayPayload({ payeeId: '0812345678', oneTime: false })).some((x) => x.id === '54'))
  for (const satang of [-1, 1.5, NaN]) assert.throws(() => promptPayPayload({ payeeId: '0812345678', satang }))
  assert.throws(() => promptPayPayload({ satang: 100 }))
  assert.deepEqual([formatAmount(5), formatAmount(100), formatAmount(55501)], ['0.05', '1.00', '555.01'])
})

test('promptpay: a slip code gives its reference; junk gives a reason and does not throw', () => {
  assert.deepEqual(parseSlipQr('0003000010300402100123456789'), { ok: true, ref: '0123456789', bank: '004', raw: '0003000010300402100123456789' })
  assert.equal(parseSlipQr('').reason, 'empty'); assert.equal(parseSlipQr('hi').reason, 'not_tlv'); assert.equal(parseSlipQr(null).ok, false)
})

// ---- book.mjs ----
const T0 = Date.parse('2030-05-01T02:00:00Z') // 09:00 in Chiang Mai
const D = normalize({ name: 'Spa', place: { cc: 'TH' }, contact: { phone: '053 123 456' },
  svc: [{ id: 'svc01', n: 'Massage', p: '400', mins: 60, cap: 2 }],
  rooms: [{ id: 'room01', n: 'Garden room', p: '900', guests: 2, units: 1, min: 2 }], book: { deposit: '100', pp: '0812345678' }, stay: { pay: 'pp', pp: '0812345678', dep: 'night1' } })
const day = '2030-05-03'
const who = { name: 'Ann', reach: '0899999999' }

test('book: a time fills up to its places, then is taken; a wrong service, day or time is refused', async () => {
  const env = { DB: d1() }, s = await site(env.DB, 'b1', { tier: 'gold' })
  const t = (await freeTimes(env, s, D, 'svc01', day, T0))[0].t
  const go = (o) => ask(env, s, D, { item: 'svc01', day, t, ...who, ...o }, 'x', T0)
  const a = await go({ people: 1 })
  assert.equal(a.ok, true); assert.match(a.ref, /^MD[A-Z0-9]{6}$/)
  assert.equal((await freeTimes(env, s, D, 'svc01', day, T0)).find((x) => x.t === t).left, 1)
  assert.deepEqual(await go({ people: 2 }), { error: 'taken' })
  assert.equal((await go({ people: 1 })).ok, true)
  assert.deepEqual(await go({ people: 1 }), { error: 'taken' })
  assert.deepEqual(await go({ item: 'nope' }), { error: 'bad' }); assert.deepEqual(await go({ t: '25:00' }), { error: 'bad' })
  assert.deepEqual(await freeTimes(env, s, D, 'svc01', '2030-04-30', T0), [])
  await env.DB.prepare("UPDATE booking SET status = 'no'").run()
  assert.equal((await freeTimes(env, s, D, 'svc01', day, T0)).find((x) => x.t === t).left, 2, 'declined bookings free the time')
})

test('book: a room is held for its nights, the check-out day is free, and the shortest stay counts', async () => {
  const env = { DB: d1() }, s = await site(env.DB, 'b2', { tier: 'gold' })
  const go = (a, b) => ask(env, s, D, { kind: 'room', item: 'room01', day: a, out: b, ...who }, 'x', T0)
  const a = await go('2030-05-03', '2030-05-05')
  assert.equal(a.ok, true); assert.equal(a.total, 1800); assert.equal(a.deposit.amount, 900); assert.match(a.deposit.qr, /<svg/)
  assert.deepEqual([...(await takenNights(env, s, D, 'room01', T0))].sort(), ['2030-05-03', '2030-05-04'])
  assert.deepEqual(await go('2030-05-04', '2030-05-06'), { error: 'taken' })
  assert.equal((await go('2030-05-05', '2030-05-07')).ok, true)
  assert.deepEqual(await go('2030-05-10', '2030-05-11'), { error: 'min', min: 2 })
  assert.deepEqual(await go('2030-05-10', '2030-05-10'), { error: 'bad' })
  assert.deepEqual(await go('2030-04-20', '2030-04-25'), { error: 'bad' })
  assert.deepEqual(await go('2030-06-01', addDays('2030-06-01', MAX_NIGHTS + 1)), { error: 'bad' })
})

test('book: no name or contact, and spam, save nothing', async () => {
  const env = { DB: d1() }, s = await site(env.DB, 'b3', { tier: 'gold' })
  const go = (o) => ask(env, s, D, { item: 'svc01', day, t: '10:00', ...who, ...o }, 'x', T0)
  assert.deepEqual(await go({ name: ' ' }), { error: 'empty' }); assert.deepEqual(await go({ reach: '' }), { error: 'empty' })
  assert.deepEqual(await go({ note: 'best CASINO' }), { error: 'held' }); assert.deepEqual(await go({ note: 'https://a.co https://b.co' }), { error: 'held' })
  assert.equal((await env.DB.prepare('SELECT count(*) n FROM booking').first()).n, 0)
})

test('book: what the guest pays now: first night, 30%, all, the hotel\'s own link, or nothing', () => {
  const bk = { id: 'a'.repeat(14), kind: 'room', item: 'room01', start: '2030-05-03', end: '2030-05-06', total: '2700', ref: 'MDX' }
  const due = (stay) => payFor({ ...D, stay: { ...D.stay, ...stay } }, { name: 's' }, bk)
  assert.equal(due({ dep: 'night1' }).due, 900); assert.equal(due({ dep: 'pct30' }).due, 810); assert.equal(due({ dep: 'full' }).due, 2700)
  assert.deepEqual(due({ pay: 'link', link: 'https://pay.example/x', dep: 'full' }), { link: 'https://pay.example/x', due: 2700 })
  assert.equal(due({ dep: 'none' }).deposit, undefined)
  assert.equal(deposit(D, { name: 's' }, bk.id).amount, 100)
  assert.equal(deposit({ ...D, book: { ...D.book, pp: '' } }, { name: 's' }, bk.id), null)
  assert.equal(deposit({ ...D, book: { ...D.book, pp: '12' } }, { name: 's' }, bk.id), null, 'a wrong number draws no QR')
})

test('book: mail goes to a confirmed owner and to a guest with an address, with the words escaped', async () => {
  const env = { DB: d1(), RESEND_KEY: 'k' }, s = await site(env.DB, 'b4', { tier: 'gold' })
  const bk = { id: 'c'.repeat(14), kind: 'svc', item: 'svc01', start: '2030-05-03T03:00:00.000Z', end: '2030-05-03T04:00:00.000Z', people: 1, name: '<b>Ann', reach: '08', email: 'ann@example.com', note: '<i>', status: 'new', ref: 'MDX' }
  const ok = () => new Response('{}')
  let r = await offline(ok, () => tellMaker(env, s, D, bk, 'https://o'))
  assert.equal(r.out, false); assert.equal(r.calls.length, 0)
  r = await offline(ok, () => tellMaker(env, { ...s, notify_ok: 1, notify_email: 'me@example.com' }, D, bk, 'https://o'))
  const m = JSON.parse(r.calls[0].init.body)
  assert.equal(r.out, true); assert.deepEqual(m.to, ['me@example.com']); assert.equal(m.reply_to, 'ann@example.com'); assert.ok(!m.html.includes('<b>Ann') && !m.html.includes('<i>'))
  r = await offline(ok, () => tellReader(env, s, D, { ...bk, email: '' }, 'https://o', 'en'))
  assert.equal(r.calls.length, 0)
  r = await offline(ok, () => tellReader(env, s, D, { ...bk, status: 'ok' }, 'https://o', 'en'))
  assert.match(JSON.parse(r.calls[0].init.body).subject, /Booked/)
  assert.match(bookingIcs(bk, D, s), /DTSTART:20300503T030000Z\r\n/)
})

// ---- msg.mjs ----
test('msg: cut to size, control characters out, an empty one is nothing; spam, three links and markup are held', () => {
  assert.equal(clean({ body: ' ' }), null); assert.equal(clean({ body: 'x'.repeat(3000) }).body.length, 2000); assert.equal(clean({ body: 'a\u0000bc' }).body, 'abc')
  const c = (body) => check({ name: '', reach: '', body })
  assert.equal(c('Are you open on Sunday? https://a.co https://b.co'), 'ok')
  assert.equal(c('U F A B E T'), 'held:spam'); assert.equal(c('https://a https://b https://c'), 'held:links'); assert.equal(c('<script>'), 'held:markup')
})

test('msg: the copy escapes the reader and answers go to their email, not to a phone number', () => {
  const m = copyOf({ name: '<b>', reach: 'ann@example.com', body: '<img>' }, 'spa', 'Spa', 'https://o')
  assert.ok(!m.html.includes('<img>') && !m.html.includes('<b><b>')); assert.equal(m.replyTo, 'ann@example.com')
  assert.equal(copyOf({ name: '', reach: '0812345678', body: 'hi' }, 'spa', 'Spa', 'https://o').replyTo, '')
  assert.ok(confirmOf('https://o/?a=1&b="', 'Spa', 'https://o').html.includes('a=1&amp;b=&quot;'))
})

test('msg: no key sends nothing; a refusal or a dead line is false', async () => {
  const x = { to: 'a@example.com', subject: 's', html: 'h', text: 't' }
  assert.equal((await offline(() => new Response('{}'), () => mail({}, x))).calls.length, 0)
  assert.equal((await offline(() => new Response('', { status: 422 }), () => mail({ RESEND_KEY: 'k' }, x))).out, false)
  assert.equal((await offline(() => { throw new Error('down') }, () => mail({ RESEND_KEY: 'k' }, x))).out, false)
})

test('msg: 25 copies a day for a page, 90 for the service', async () => {
  const env = { DB: d1() }
  const yes = async (id, n) => { let c = 0; for (let i = 0; i < n; i++) c += await mayMail(env, id); return c }
  assert.equal(await yes('page-a', 30), 25); assert.equal(await yes('page-b', 25), 25); assert.equal(await yes('page-c', 25), 25)
  assert.equal(await yes('page-d', 25), 15)
})
