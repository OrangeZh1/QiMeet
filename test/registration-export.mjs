import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { Writable } from 'node:stream'
import test from 'node:test'

test('汇总导出包含各版本报名字段，并保留脱敏、附件和分版本明细', async (t) => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('#shared/')) return {
      url: new URL('../shared/' + specifier.slice(8) + '.ts', import.meta.url).href, shortCircuit: true,
    }
    return next(specifier, context)
  } })
  const [{ exportRegistrants }, { shownAnswers }, { seal, unseal }] = await Promise.all([
    import('../server/utils/admin-data.ts'), import('../server/utils/registrations.ts'), import('../server/utils/security.ts'),
  ]).finally(() => hooks.deregister())
  const previousKey = process.env.QI_DATA_KEY
  process.env.QI_DATA_KEY = randomBytes(32).toString('hex')
  t.after(() => {
    if (previousKey === undefined) delete process.env.QI_DATA_KEY
    else process.env.QI_DATA_KEY = previousKey
  })
  const field = (id, label, type = 'text') => ({ id, label, type, required: false, options: [] })
  const forms = [
    { id: 12, version: 6, fields: [field('note', '报名说明', 'note'), field('region', '地区'),
      field('school', '代表学校/企业'), field('topics', '意向', 'checkbox'), field('identity', '身份证号', 'identity'),
      field('proof', '补充材料')] },
    { id: 11, version: 5, fields: [field('region', '所在地区'), field('school', '代表单位'),
      field('identity', '身份证号', 'identity'), field('proof', '补充材料', 'file'), field('legacy', '原报名渠道')] },
  ]
  const identity = '99999920000229001X'
  const answers = formId => ({ region: '合肥', school: '测试学校', identity:
    seal(Buffer.from(identity), 'identity:' + formId + ':identity').toString('base64') })
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE registrations(id INTEGER PRIMARY KEY, event_id, form_id, name, phone, created_at, edits, answers);
    CREATE TABLE form_versions(id INTEGER PRIMARY KEY, version);
    INSERT INTO form_versions VALUES (11, 5), (12, 6);`)
  const insert = db.prepare('INSERT INTO registrations VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
  const oldAnswers = { ...answers(11), school: '旧校,"企业"', legacy: '原渠道' }
  insert.run(1, 1, 11, '旧版来宾', '13900000001', '2026-12-03T00:00:00Z', JSON.stringify(oldAnswers))
  insert.run(2, 1, 12, '新版来宾', '13900000002', '2026-12-03T01:00:00Z',
    JSON.stringify({ ...answers(12), region: '六安', topics: ['升学', '就业'], proof: '=1+1' }))
  insert.run(3, 2, 12, '其他活动', '13900000003', '2026-12-03T01:00:00Z', JSON.stringify(answers(12)))
  const audit = []
  const adapters = {
    conferenceById: async () => ({ slug: 'fixture-summit' }),
    formsFor: async () => forms, savedForm: async (_eventId, id) => forms.find(form => form.id === id),
    checkpointsFor: async () => [{ id: 7, title: '嘉宾签到' }],
    attendanceFor: async () => new Map([[2, [{ id: 7, checkedAt: '2026-12-03T02:00:00Z', source: 'manual' }]]]),
    first: async (sql, args) => db.prepare(sql).get(...args),
    rows: async (sql, args) => {
      assert.ok(!sql.includes('payload'), '导出只读附件文件名，不加载附件正文')
      if (sql.includes('FROM attachments')) return [{ registrationId: 1, fieldId: 'proof', filename: '证明.pdf' }]
      // SQLite's JSON cast differs from MySQL; keep the same CASE and bound arguments.
      const query = sql.replace('CAST(CASE WHEN r.form_id=? THEN r.answers END AS JSON)', 'CASE WHEN r.form_id=? THEN r.answers END')
      return db.prepare(query).all(...args).map(row => ({ ...row, answers: row.answers == null ? row.answers : JSON.parse(row.answers) }))
    },
    mutate: async (sql, args) => { audit.push({ sql, args }); return { insertId: 1 } },
    shownAnswers, unseal, iso: value => value,
    setResponseHeaders: (event, headers) => { event.headers = headers },
    fail: (statusCode, message) => { throw Object.assign(new Error(message), { statusCode }) },
  }
  Object.assign(globalThis, adapters)
  t.after(() => { for (const key of Object.keys(adapters)) delete globalThis[key] })
  async function download(formId, sensitive = false) {
    const chunks = []
    const event = { node: { res: new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done() } }) } }
    await exportRegistrants(event, 1, formId, sensitive)
    return { csv: Buffer.concat(chunks).toString('utf8'), headers: event.headers }
  }

  await t.test('汇总包含地区、学校企业及旧字段，按原版本脱敏和读取附件', async () => {
    const { csv, headers } = await download()
    assert.equal(headers['content-disposition'], 'attachment; filename="fixture-summit-summary.csv"')
    assert.equal(csv.split('\r\n')[0], '\uFEFF"序号","报名编号","姓名","手机号","报名表版本","报名时间","修改次数","嘉宾签到 · 签到时间","嘉宾签到 · 来源","地区","代表学校/企业","意向","身份证号","补充材料","原报名渠道"')
    assert.ok(csv.includes('"合肥","旧校,""企业""","","999***********001X","证明.pdf","原渠道"'))
    assert.ok(csv.includes('"六安","测试学校","升学；就业","999***********001X","\'=1+1",""'))
    assert.ok(csv.includes('"2026/12/03 10:00","人工补签"'))
    assert.ok(!csv.includes(identity) && !csv.includes('其他活动') && !csv.includes('报名说明'))
    assert.equal(audit.length, 0)
  })
  await t.test('明细只导出所选版本，保留活动报名编号和身份证脱敏', async () => {
    const { csv } = await download(12)
    assert.ok(csv.includes('\r\n"1","2","新版来宾"'))
    assert.ok(!csv.includes('旧版来宾') && !csv.includes('原报名渠道'))
    assert.ok(csv.includes('999***********001X') && !csv.includes(identity))
  })
  await t.test('完整明细仍按版本导出原号并登记记录数', async () => {
    const { csv } = await download(11, true)
    assert.ok(csv.includes(identity) && csv.includes('旧版来宾') && !csv.includes('新版来宾'))
    assert.equal(audit[0].args[1], 11)
    assert.deepEqual(audit.at(-1).args, [1, 1])
  })
})
